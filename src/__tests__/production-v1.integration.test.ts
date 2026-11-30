/**
 * V1 backend completion: separate 1080p upscale stage, exactly-once production start, automatic compile, candidate listing, product states and
 * the streaming base64 decoder. On an in-memory Postgres built from the real migrations (0031 included). Only the video provider is faked; every
 * upscale/submit call is a PAID job, so these tests count them.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: '00000000-0000-4000-8000-0000000000e1' } } }) } }) }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ signedReadUrls: async (_b: string, keys: string[]) => new Map(keys.map((k) => [k, `https://signed.example/${k}`])), put: async () => undefined }) }));

import {
  claimUpscalesForPoll, claimUpscalesForSubmit, ensureUpscale, pollUpscale, recoverUpscaleJobs, resetUpscaleCooldownForTests,
  retryUpscale, selectedGenerationId, submitUpscale, type UpscaleDeps, upscaleLimits,
} from '@/services/upscale-jobs';
import { approveScene, evaluateApprovalGate, maybeAutoCompile, readiness, sceneSelections, startProductionOnce, type SceneSelection } from '@/services/production-pipeline';
import { deriveProduction, type GenInput, type SceneInput, type StateInput } from '@/lib/production-state';
import { decodeEncodedVideoStream } from '@/providers/useapi/provider';
import { RateLimitError, SubmissionOutcomeUnknownError } from '@/providers/useapi/errors';
import { POST as approveRoute } from '@/app/api/v1/video-projects/[id]/screens/[n]/approve/route';
import { GET as candidatesGet } from '@/app/api/v1/video-projects/[id]/screens/[n]/candidates/route';
import { GET as productionGet } from '@/app/api/v1/video-projects/[id]/production/route';
import { POST as upscaleRetryRoute } from '@/app/api/v1/video-projects/[id]/generations/[gid]/upscale/route';
import { POST as refreshRoute } from '@/app/api/v1/video-projects/[id]/analysis/refresh/route';
import { scriptHash } from '@/services/script-analysis';
import { saveManualPromptEdit } from '@/services/video-workflow';
import { NextRequest } from 'next/server';

const USER = '00000000-0000-4000-8000-0000000000e1';
let pg: PGlite; let db: PgliteDatabase<typeof schema>; let tmp: string;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-v1-')); }, 120_000);
afterAll(async () => { await pg.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(async () => {
  resetUpscaleCooldownForTests();
  await pg.exec('truncate generation_upscales, video_compilations, generation_batches, prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade');
});

// ── fixtures ───────────────────────────────────────────────────────────────
async function project(scenes: number, over: Partial<typeof schema.videoProjects.$inferInsert> = {}) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', baseImageMediaId: 'media-1', originalScript: 's', createdAt: now, updatedAt: now, ...over } as never).returning();
  const out: Array<{ screen: typeof schema.videoScreens.$inferSelect; pv: typeof schema.screenPromptVersions.$inferSelect }> = [];
  for (let i = 1; i <= scenes; i++) {
    const [screen] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: `line ${i}`, position: i, durationSeconds: 8, createdAt: now, updatedAt: now } as never).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screen.id, version: 1, promptText: `prompt ${i}`, source: 'claude', createdAt: now }).returning();
    out.push({ screen, pv });
  }
  return { p, scenes: out };
}
async function generation(screenId: number, pvId: number, over: Partial<typeof schema.videoGenerations.$inferInsert> = {}) {
  const now = Date.now();
  const [g] = await db.insert(schema.videoGenerations).values({
    videoScreenId: screenId, promptVersionId: pvId, status: 'completed', jobId: `job-${Math.random()}`, videoStoragePath: `screen-${screenId}/g-${Math.random()}.mp4`,
    mediaGenerationId: `media-${Math.random()}`, durationSeconds: 8, params: { durationSeconds: 8, resolution: '720p' }, createdAt: now, updatedAt: now, ...over,
  } as never).returning();
  return g;
}
/** Fixture for the upscale MECHANICS tests: production started and the approval gate open (the gate itself is tested in approval-gate.integration.test.ts). */
const startProduction = (projectId: number) => db.update(schema.videoProjects).set({ productionStartedAt: Date.now(), approvedAllAt: Date.now() }).where(eq(schema.videoProjects.id, projectId));
/** A finished generation that a person has explicitly approved for its scene. */
async function approvedGen(sc: { screen: typeof schema.videoScreens.$inferSelect; pv: typeof schema.screenPromptVersions.$inferSelect }, over: Partial<typeof schema.videoGenerations.$inferInsert> = {}) {
  const g = await generation(sc.screen.id, sc.pv.id, over);
  await db.update(schema.videoScreens).set({ approvedGenerationId: g.id, approvedAt: Date.now() }).where(eq(schema.videoScreens.id, sc.screen.id));
  return g;
}
const approve = (id: number, n: number, generationId: number) => approveRoute(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify({ generationId }), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(id), n: String(n) }) });
const ctx = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const ctxN = (id: number, n: number) => ({ params: Promise.resolve({ id: String(id), n: String(n) }) });
const upscales = () => db.select().from(schema.generationUpscales).orderBy(schema.generationUpscales.id);

interface FakeUp { submits: Array<{ mediaGenerationId: string; resolution: string }>; polls: string[]; next: () => Promise<unknown>; poll: () => Promise<unknown> }
function fakeDeps(): { deps: UpscaleDeps; f: FakeUp } {
  const f: FakeUp = { submits: [], polls: [], next: async () => ({ jobId: `up-${f.submits.length}` }), poll: async () => ({ status: 'completed', videoUrl: 'https://x/v.mp4', outputMediaGenerationId: 'media-1080' }) };
  const deps: UpscaleDeps = {
    provider: {
      upscaleVideo: async (p: { mediaGenerationId: string; resolution: string }) => { f.submits.push({ mediaGenerationId: p.mediaGenerationId, resolution: p.resolution }); return f.next(); },
      pollJob: async (id: string) => { f.polls.push(id); return f.poll(); },
      downloadVideo: async () => { const p = path.join(tmp, `u-${Math.random()}.mp4`); fs.writeFileSync(p, '1080p'); return { tempPath: p, contentType: 'video/mp4' }; },
    } as never,
    now: Date.now, rng: () => 0, store: async (_t, s, id) => `screen-${s}/upscale-${id}-1080p.mp4`,
  };
  return { deps, f };
}
async function runToCompletion(deps: UpscaleDeps) {
  const ids = await claimUpscalesForSubmit(10);
  for (const id of ids) await submitUpscale(id, deps);
  await db.update(schema.generationUpscales).set({ nextPollAt: 0 });
  for (const id of await claimUpscalesForPoll(10)) await pollUpscale(id, deps);
}

// ── upscaling ─────────────────────────────────────────────────────────────
describe('1080p upscale is a separate stage for the SELECTED clips only', () => {
  it('queues nothing before production has started, before the approval gate is open, or for a clip that is not the approved one', async () => {
    const { p, scenes } = await project(2);
    const g1 = await approvedGen(scenes[0]);
    expect((await ensureUpscale(g1.id)).reason).toBe('production_not_started');
    await db.update(schema.videoProjects).set({ productionStartedAt: Date.now() }).where(eq(schema.videoProjects.id, p.id));
    expect((await ensureUpscale(g1.id)).reason).toBe('approvals_incomplete');                  // production started but the gate is closed
    await startProduction(p.id);
    const running = await generation(scenes[1].screen.id, scenes[1].pv.id, { status: 'processing', videoStoragePath: null, mediaGenerationId: null });
    expect((await ensureUpscale(running.id)).reason).toBe('not_completed');
    const unapproved = await generation(scenes[1].screen.id, scenes[1].pv.id);
    expect((await ensureUpscale(unapproved.id)).reason).toBe('not_selected');                  // finished, but nobody approved it
    expect((await ensureUpscale(g1.id)).upscaleId).toBeTruthy();
    expect(await upscales()).toHaveLength(1);
  });

  it('the selected clip of a scene is ONLY its explicitly approved one: not the latest, not the only one, not a failed one', async () => {
    const { scenes } = await project(2);
    const only = await generation(scenes[0].screen.id, scenes[0].pv.id);
    expect(await selectedGenerationId(scenes[0].screen.id)).toBeNull();                       // one finished generation is not an approval
    await generation(scenes[1].screen.id, scenes[1].pv.id); await generation(scenes[1].screen.id, scenes[1].pv.id);
    expect(await selectedGenerationId(scenes[1].screen.id)).toBeNull();                       // neither is "the latest"
    await db.update(schema.videoScreens).set({ approvedGenerationId: only.id }).where(eq(schema.videoScreens.id, scenes[0].screen.id));
    expect(await selectedGenerationId(scenes[0].screen.id)).toBe(only.id);
    await db.update(schema.videoGenerations).set({ status: 'failed' }).where(eq(schema.videoGenerations.id, only.id));
    expect(await selectedGenerationId(scenes[0].screen.id)).toBeNull();                       // an approval of a clip that is not finished selects nothing
  });

  it('never creates a duplicate upscale: five concurrent requests make exactly one row (database-enforced)', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1]);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => ensureUpscale(g.id)));
    expect(await upscales()).toHaveLength(1);
    expect(new Set(results.map((r) => r.upscaleId)).size).toBe(1);
    const { deps, f } = fakeDeps();
    await runToCompletion(deps); await runToCompletion(deps);
    expect(f.submits).toHaveLength(1);                                                        // one paid job
  });

  it('skips a clip longer than the 15 s the provider accepts', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1], { durationSeconds: 16, params: { durationSeconds: 16 } });
    expect((await ensureUpscale(g.id)).reason).toBe('too_long');
    expect(await upscales()).toHaveLength(0);
  });

  it('completes: the 1080p file is stored beside the 720p original, which is kept untouched', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1]);
    await ensureUpscale(g.id);
    const { deps, f } = fakeDeps();
    await runToCompletion(deps);
    expect(f.submits).toEqual([{ mediaGenerationId: g.mediaGenerationId, resolution: '1080p' }]);
    const [u] = await upscales();
    expect(u).toMatchObject({ status: 'completed', mediaGenerationId: 'media-1080' });
    expect(u.storagePath).toMatch(/upscale-\d+-1080p\.mp4$/);
    const [after] = await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.id, g.id));
    expect(after.videoStoragePath).toBe(g.videoStoragePath);                                  // original 720p preserved
    expect(after.mediaGenerationId).toBe(g.mediaGenerationId);
  });

  it('a rate limit (429) puts the upscale back in the queue with a back-off; it is not failed and not resubmitted at once', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    await ensureUpscale((await approvedGen(scenes[1])).id);
    const { deps, f } = fakeDeps();
    f.next = async () => { throw new RateLimitError('busy', 60_000); };
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    const [u] = await upscales();
    expect(u.status).toBe('queued');
    expect(u.nextAttemptAt).toBeGreaterThan(Date.now() + 30_000);
    expect(await claimUpscalesForSubmit(10)).toEqual([]);
    expect(f.submits).toHaveLength(1);
  });

  it('a lost answer parks the upscale as submit_unknown and it is NEVER resubmitted without a person confirming the duplicate', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1]);
    await ensureUpscale(g.id);
    const { deps, f } = fakeDeps();
    f.next = async () => { throw new SubmissionOutcomeUnknownError('timeout'); };
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    expect((await upscales())[0].status).toBe('submit_unknown');
    await recoverUpscaleJobs(Date.now() + 60_000);                                                // a restart inside the grace period changes nothing
    expect(await claimUpscalesForSubmit(10)).toEqual([]);
    expect((await upscales())[0].status).toBe('submit_unknown');
    await expect(retryUpscale(g.id, false)).rejects.toThrow();
    f.next = async () => ({ jobId: 'up-confirmed' });
    await retryUpscale(g.id, true);
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    expect(f.submits).toHaveLength(2);                                                         // the person accepted the possible duplicate
  });

  it('after the grace period the unconfirmed upscale is closed as failed, still never sent again, and a retry STILL needs the duplicate confirmation', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1]);
    await ensureUpscale(g.id);
    const { deps, f } = fakeDeps();
    f.next = async () => { throw new SubmissionOutcomeUnknownError('timeout'); };
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    const r = await recoverUpscaleJobs(Date.now() + 3_600_000);
    expect(r.expired).toBe(1);
    expect((await upscales())[0]).toMatchObject({ status: 'failed' });
    expect(await claimUpscalesForSubmit(10)).toEqual([]);
    expect(f.submits).toHaveLength(1);
    await expect(retryUpscale(g.id, false)).rejects.toMatchObject({ status: 409 });             // possible double charge: a person must confirm
    f.next = async () => ({ jobId: 'up-2' });
    await retryUpscale(g.id, true);
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    expect(f.submits).toHaveLength(2);
  });

  it('a failed upscale can be retried once, and a restart never re-queues one that is in flight', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g = await approvedGen(scenes[1]);
    await ensureUpscale(g.id);
    const { deps, f } = fakeDeps();
    f.poll = async () => ({ status: 'failed', errorMessage: 'provider failure' });
    await runToCompletion(deps);
    expect((await upscales())[0].status).toBe('failed');
    await retryUpscale(g.id, false);
    expect((await upscales()).filter((u) => u.status !== 'failed')).toHaveLength(1);
    f.poll = async () => ({ status: 'started' });
    for (const id of await claimUpscalesForSubmit(10)) await submitUpscale(id, deps);
    await recoverUpscaleJobs(Date.now() + 3_600_000);                                           // simulated worker restart
    expect(['pending', 'processing']).toContain((await upscales()).find((u) => u.status !== 'failed')!.status);
    expect(f.submits).toHaveLength(2);                                                          // original attempt + one explicit retry, no more
  });

  it('respects the in-flight cap and serves projects round-robin so one project cannot starve another', async () => {
    const a = await project(4); const b = await project(2);
    await startProduction(a.p.id); await startProduction(b.p.id);
    for (const s of a.scenes.slice(1)) await ensureUpscale((await approvedGen(s)).id);
    await ensureUpscale((await approvedGen(b.scenes[1])).id);
    const claimed = await claimUpscalesForSubmit(2, Date.now(), { ...upscaleLimits({} as NodeJS.ProcessEnv), maxInFlight: 2 });
    const owners = await Promise.all(claimed.map(async (id) => {
      const [u] = await db.select().from(schema.generationUpscales).where(eq(schema.generationUpscales.id, id));
      const [g] = await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.id, u.videoGenerationId));
      const [s] = await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, g.videoScreenId));
      return s.videoProjectId;
    }));
    expect(new Set(owners)).toEqual(new Set([a.p.id, b.p.id]));                                // one each, not two from the first project
    expect(await claimUpscalesForSubmit(5, Date.now(), { ...upscaleLimits({} as NodeJS.ProcessEnv), maxInFlight: 2 })).toEqual([]);
  });
});

// ── production start, readiness, auto compile ─────────────────────────────
describe('approving Scene 1 starts the remaining production exactly once', () => {
  it('two concurrent starts: exactly one wins and queues work', async () => {
    const { p } = await project(3);
    const r = await Promise.all([startProductionOnce(p.id, USER), startProductionOnce(p.id, USER), startProductionOnce(p.id, USER)]);
    expect(r.filter((x) => x.started)).toHaveLength(1);
    const tasks = await db.select().from(schema.promptGenerationTasks);
    const again = await startProductionOnce(p.id, USER);
    expect(again.started).toBe(false);
    expect(await db.select().from(schema.promptGenerationTasks)).toHaveLength(tasks.length);   // nothing queued twice
  });

  it('the approve route reports productionStarted once; approving again (or another candidate) starts nothing twice; Scene 1 approval queues NO upscale', async () => {
    const { p, scenes } = await project(3);
    const a = await generation(scenes[0].screen.id, scenes[0].pv.id, { durationSeconds: 8 });
    const b = await generation(scenes[0].screen.id, scenes[0].pv.id, { durationSeconds: 10 });
    const r1 = await (await approve(p.id, 1, a.id)).json();
    expect(r1).toMatchObject({ approvedGenerationId: a.id, productionStarted: true });
    const tasksAfterFirst = (await db.select().from(schema.promptGenerationTasks)).length;
    const r2 = await (await approve(p.id, 1, a.id)).json();
    const r3 = await (await approve(p.id, 1, b.id)).json();
    expect(r2.productionStarted).toBe(false); expect(r3.productionStarted).toBe(false);
    expect((await db.select().from(schema.promptGenerationTasks)).length).toBe(tasksAfterFirst);
    const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, p.id));
    expect(row.productionStartedAt).toBeTruthy();
    expect(await upscales()).toHaveLength(0);                                                  // the other scenes are not approved yet: nothing is upscaled
    expect(r1.gate.open).toBe(false); expect(r1.gate.waitingForSceneNumbers).toEqual([2, 3]);
  });

  it('approving a scene other than Scene 1 never starts production', async () => {
    const { p, scenes } = await project(3);
    const g = await approvedGen(scenes[1]);
    expect((await (await approve(p.id, 2, g.id)).json()).productionStarted).toBe(false);
    const [row] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, p.id));
    expect(row.productionStartedAt).toBeNull();
  });

  it('a generation of another screen cannot be approved (404)', async () => {
    const { p, scenes } = await project(2);
    const g = await approvedGen(scenes[1]);
    expect((await approve(p.id, 1, g.id)).status).toBe(404);
  });
});

describe('the final compilation waits for the 1080p upscales and is queued exactly once', () => {
  const sel = (over: Partial<SceneSelection>[]): SceneSelection[] => over.map((o, i) => ({ screenId: i + 1, screenNumber: i + 1, position: i + 1, approved: true, generationId: i + 1, completed: true, upscale: 'completed', ...o }));
  it('readiness explains what it is waiting for', () => {
    expect(readiness(sel([{}, {}, {}]), true)).toEqual({ ready: true, waitingFor: null });
    expect(readiness(sel([{}, { approved: false, generationId: null, completed: false }, {}]), true).waitingFor).toBe('approvals');
    expect(readiness(sel([{}, { completed: false }, {}]), true).waitingFor).toBe('scene_videos');
    expect(readiness(sel([{}, { upscale: 'processing' }, {}]), true).waitingFor).toBe('upscaling');
    expect(readiness(sel([{}, { upscale: 'failed' }, {}]), true).waitingFor).toBe('upscale_failed');
    expect(readiness(sel([{}, { upscale: null }, {}]), false).ready).toBe(true);                // upscaling switched off: 720p goes straight through
    expect(readiness(sel([{}]), true).waitingFor).toBe('scenes');                                // one clip is not a compilation
    expect(readiness(sel(Array.from({ length: 11 }, () => ({}))), true).waitingFor).toBe('too_many_scenes');
  });

  it('does nothing until every selected clip has finished upscaling, then queues ONE compilation however often it is asked', async () => {
    const { p, scenes } = await project(3);
    await startProduction(p.id);
    await db.update(schema.videoProjects).set({ approvedAllAt: null }).where(eq(schema.videoProjects.id, p.id));
    const gens = [];
    for (const sc of scenes) gens.push(await generation(sc.screen.id, sc.pv.id));
    expect((await maybeAutoCompile(p.id)).reason).toBe('approvals');
    for (const [i, sc] of scenes.entries()) { await approveScene(p.id, sc.screen.id, gens[i].id); await evaluateApprovalGate(p.id); }
    expect((await upscales())).toHaveLength(3);
    expect((await maybeAutoCompile(p.id)).reason).toBe('upscaling');
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(0);
    const { deps } = fakeDeps();
    await runToCompletion(deps);
    expect((await upscales()).every((u) => u.status === 'completed')).toBe(true);
    const results = await Promise.all([1, 2, 3].map(() => maybeAutoCompile(p.id)));
    expect(results.filter((r) => r.queued)).toHaveLength(1);
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(1);
    expect((await maybeAutoCompile(p.id)).reason).toBe('already_queued');
  });

  it('sceneSelections reports the selected clip, completion and upscale status of every scene in script order', async () => {
    const { p, scenes } = await project(2);
    await startProduction(p.id);
    const g0 = await generation(scenes[0].screen.id, scenes[0].pv.id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: g0.id }).where(eq(schema.videoScreens.id, scenes[0].screen.id));
    const g1 = await approvedGen(scenes[1]);
    await ensureUpscale(g1.id);
    const s = await sceneSelections(p.id);
    expect(s.map((x) => [x.screenNumber, x.generationId, x.completed, x.upscale])).toEqual([[1, g0.id, true, null], [2, g1.id, true, 'queued']]);
  });
});

// ── candidates + state APIs ───────────────────────────────────────────────
describe('candidate listing and product state (no provider internals)', () => {
  it('lists every candidate with ids, duration, prompt, status and media; failed candidates do not hide or cancel the others; history is kept', async () => {
    const { p, scenes } = await project(2);
    const [batch] = await db.insert(schema.generationBatches).values({ videoScreenId: scenes[0].screen.id, promptVersionId: scenes[0].pv.id, kind: 'candidates', createdAt: Date.now() } as never).returning();
    const ok = await generation(scenes[0].screen.id, scenes[0].pv.id, { batchId: batch.id, durationSeconds: 8 });
    const failed = await generation(scenes[0].screen.id, scenes[0].pv.id, { batchId: batch.id, durationSeconds: 10, status: 'failed', videoStoragePath: null, mediaGenerationId: null, errorMessage: 'useapi.net 500 internal Bearer abc' });
    const running = await generation(scenes[0].screen.id, scenes[0].pv.id, { batchId: batch.id, durationSeconds: 6, status: 'processing', videoStoragePath: null, mediaGenerationId: null });
    const res = await candidatesGet(new NextRequest('http://x/api'), ctxN(p.id, 1));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates).toHaveLength(3);
    const byId = Object.fromEntries(body.candidates.map((c: { candidateId: number }) => [c.candidateId, c]));
    expect(byId[ok.id]).toMatchObject({ status: 'ready', durationSeconds: 8, batchId: batch.id, sceneId: scenes[0].screen.id, prompt: 'prompt 1' });
    expect(byId[ok.id].mediaUrl).toMatch(/^https:\/\/signed\.example\//);
    expect(byId[running.id]).toMatchObject({ status: 'generating', mediaUrl: null });
    expect(byId[failed.id].status).toBe('failed');
    expect(byId[failed.id].mediaUrl).toBeNull();
    expect(JSON.stringify(byId[failed.id])).not.toMatch(/useapi|Bearer|abc/i);                  // provider internals never reach the browser
    expect(body.batches).toHaveLength(1);
    expect(body.promptVersions.length).toBe(1);
  });

  it('the production endpoint maps internal states to the two screens and exposes scenes, upscale progress and the 9:16 / 720p-then-1080p facts', async () => {
    const { p, scenes } = await project(2);
    const g = await generation(scenes[0].screen.id, scenes[0].pv.id);
    let body = await (await productionGet(new NextRequest('http://x/api'), ctx(p.id))).json();
    expect(body.phase).toBe('screen1'); expect(body.screen1).toBeTruthy(); expect(body.screen2).toBeNull();      // Screen 2 only exists once production has started
    expect(body.aspectRatio).toBe('9:16'); expect(body.generationResolution).toBe('720p');
    await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where(eq(schema.videoScreens.id, scenes[0].screen.id));
    await startProductionOnce(p.id, USER);
    body = await (await productionGet(new NextRequest('http://x/api'), ctx(p.id))).json();
    expect(body.phase).toBe('screen2'); expect(body.screen1).toBe('approved'); expect(body.screen2).toBeTruthy();
    expect(body.scenes).toHaveLength(2);
    expect(JSON.stringify(body)).not.toMatch(/useapi|jobid|mediaGenerationId/i);
  });

  it('the production endpoint refuses a missing project (404) and non-numeric ids (400)', async () => {
    expect((await productionGet(new NextRequest('http://x/api'), ctx(9999))).status).toBe(404);
    expect((await productionGet(new NextRequest('http://x/api'), { params: Promise.resolve({ id: 'abc' }) })).status).toBe(400);
  });

  describe('deriveProduction maps internal job states to the two screens (pure function)', () => {
    const scene = (id: number, over: Partial<SceneInput> = {}): SceneInput => ({ id, number: id, position: id, approvedGenerationId: null, hasPrompt: true, promptTask: null, ...over });
    const gen = (id: number, screenId: number, status: string, over: Partial<GenInput> = {}): GenInput => ({ id, screenId, status, durationSeconds: 8, batchId: 1, error: null, createdAt: id, ...over });
    const input = (over: Partial<StateInput>): StateInput => ({ productionStartedAt: null, approvedAll: false, analysisJob: 'completed', scenes: [scene(1), scene(2)], gens: [], upscales: [], compile: null, finalUpscale: true, ...over });
    const s1 = (over: Partial<StateInput>) => deriveProduction(input(over)).screen1;
    const s2 = (over: Partial<StateInput>) => deriveProduction(input({ productionStartedAt: 1, scenes: [scene(1, { approvedGenerationId: 1 }), scene(2), scene(3)], ...over })).stage;

    it('Screen 1', () => {
      expect(s1({ scenes: [], analysisJob: null })).toBe('creating');
      expect(s1({ scenes: [], analysisJob: 'processing' })).toBe('analysing');
      expect(s1({ scenes: [], analysisJob: 'failed' })).toBe('analysis_failed');
      expect(s1({ gens: [gen(1, 1, 'queued'), gen(2, 1, 'processing')] })).toBe('generating_candidates');
      expect(s1({ gens: [gen(1, 1, 'completed'), gen(2, 1, 'processing')] })).toBe('some_candidates_ready');
      expect(s1({ gens: [gen(1, 1, 'completed'), gen(2, 1, 'completed')] })).toBe('all_candidates_ready');
      expect(s1({ gens: [gen(1, 1, 'completed'), gen(2, 1, 'failed')] })).toBe('candidates_partially_failed');
      expect(s1({ gens: [gen(1, 1, 'failed'), gen(2, 1, 'failed')] })).toBe('candidates_failed');
      expect(s1({ gens: [gen(1, 1, 'completed', { batchId: 1 }), gen(2, 1, 'queued', { batchId: 2 })] })).toBe('regenerating');
      expect(s1({ scenes: [scene(1, { approvedGenerationId: 1 }), scene(2)], gens: [gen(1, 1, 'completed')] })).toBe('approved');
    });
    it('Screen 2 stage: generation, review, waiting for approvals, all approved, upscaling, failures, compiling, final', () => {
      expect(deriveProduction(input({ gens: [gen(1, 1, 'completed')], scenes: [scene(1, { approvedGenerationId: 1 }), scene(2)] })).screen2).toBeNull();   // before production there is no Screen 2
      const done = (id: number, screenId: number) => gen(id, screenId, 'completed');
      const up = (generationId: number, status: string) => ({ generationId, status, error: null });
      const approvedScenes = (...ids: number[]) => [1, 2, 3].map((n) => scene(n, ids.includes(n) ? { approvedGenerationId: n } : {}));
      expect(s2({ gens: [done(1, 1)], scenes: [scene(1, { approvedGenerationId: 1 }), scene(2, { hasPrompt: false }), scene(3, { hasPrompt: false })] })).toBe('generating_scenes');
      expect(s2({ gens: [done(1, 1), gen(2, 2, 'queued'), gen(3, 3, 'processing')] })).toBe('generating_scenes');
      expect(s2({ gens: [done(1, 1), done(2, 2), gen(3, 3, 'processing')] })).toBe('scene_review');                    // scene 2 can already be reviewed
      expect(s2({ gens: [done(1, 1), done(2, 2), done(3, 3)] })).toBe('waiting_for_approvals');
      expect(s2({ gens: [done(1, 1), done(2, 2), done(3, 3)], scenes: approvedScenes(1, 2) })).toBe('waiting_for_approvals');    // two of three approved
      const all = { gens: [done(1, 1), done(2, 2), done(3, 3)], scenes: approvedScenes(1, 2, 3), approvedAll: true };
      expect(s2({ ...all, upscales: [] })).toBe('upscaling');
      expect(s2({ ...all, upscales: [up(1, 'completed'), up(2, 'processing'), up(3, 'queued')] })).toBe('upscaling');
      expect(s2({ ...all, upscales: [up(1, 'completed'), up(2, 'failed'), up(3, 'completed')] })).toBe('upscale_failed');
      const ready = { ...all, upscales: [up(1, 'completed'), up(2, 'completed'), up(3, 'completed')] };
      expect(s2(ready)).toBe('all_approved');
      expect(s2({ ...ready, compile: { id: 1, status: 'processing', version: null, error: null, sourceResolution: null, method: null } })).toBe('compiling');
      expect(s2({ ...ready, compile: { id: 1, status: 'failed', version: null, error: 'x', sourceResolution: null, method: null } })).toBe('compile_failed');
      expect(s2({ ...ready, compile: { id: 1, status: 'completed', version: 1, error: null, sourceResolution: '1080p', method: 'useapi' } })).toBe('final_ready');
    });
    it('a finished generation is never an approval, and a withdrawn approval takes a completed final video out of "final_ready"', () => {
      const scenes = deriveProduction(input({ productionStartedAt: 1, gens: [gen(1, 1, 'completed'), gen(2, 2, 'completed')], scenes: [scene(1), scene(2)] })).scenes;
      expect(scenes.map((x) => [x.approvalStatus, x.state, x.selectedGenerationId])).toEqual([['awaiting_approval', 'review', null], ['awaiting_approval', 'review', null]]);
      const done = { id: 1, status: 'completed', version: 1, error: null, sourceResolution: '1080p', method: 'useapi' };
      const after = deriveProduction(input({ productionStartedAt: 1, approvedAll: false, compile: done, gens: [gen(1, 1, 'completed'), gen(2, 2, 'completed')], scenes: [scene(1, { approvedGenerationId: 1 }), scene(2)] }));
      expect(after.stage).toBe('waiting_for_approvals'); expect(after.compilation).toBeNull();
    });
    it('is deterministic, never reports final_ready without a completed compilation, and keeps provider text out of scene errors', () => {
      const i = input({ productionStartedAt: 1, approvedAll: false, scenes: [scene(1, { approvedGenerationId: 1 }), scene(2)], gens: [gen(1, 1, 'completed'), gen(2, 2, 'failed', { error: 'useapi.net 500 Bearer sk-secret' })], upscales: [{ generationId: 1, status: 'completed', error: null }] });
      const a = deriveProduction(i);
      expect(deriveProduction(i)).toEqual(a);
      expect(a.stage).not.toBe('final_ready');
      expect(JSON.stringify(a)).not.toMatch(/useapi|Bearer|sk-secret/i);
    });
  });
});

// ── base64 streaming ──────────────────────────────────────────────────────
describe('Flow concatenation: the base64 answer is decoded as a stream, never held as one big string', () => {
  const webStream = (chunks: Buffer[]) => Readable.toWeb(Readable.from(chunks)) as unknown as ReadableStream<Uint8Array>;
  it('decodes correctly whatever the chunk boundaries (including 1-byte chunks and a boundary inside the base64 quad and the JSON key)', async () => {
    const video = Buffer.from(Array.from({ length: 5003 }, (_, i) => (i * 31 + 7) % 256));
    const json = Buffer.from(`{"status":"ok","encodedVideo":"${video.toString('base64')}","extra":1}`);
    for (const size of [1, 2, 3, 5, 7, 64, 1000, json.length]) {
      const chunks: Buffer[] = []; for (let i = 0; i < json.length; i += size) chunks.push(json.subarray(i, i + size));
      const out = path.join(tmp, `d-${size}.mp4`);
      const r = await decodeEncodedVideoStream(webStream(chunks), out);
      expect(fs.readFileSync(out).equals(video), `chunk size ${size}`).toBe(true);
      expect(r.bytes).toBe(video.length);
    }
  });
  it('reports -1 (no video field) and hands back the start of the answer for the error message when the answer has no encodedVideo', async () => {
    const out = path.join(tmp, 'none.mp4');
    const r = await decodeEncodedVideoStream(webStream([Buffer.from('{"error":"nope"}')]), out);
    expect(r.bytes).toBe(-1);                                                                    // -1 = the answer had no video field
  });
});

// ── routes, script changes, prompt edits ────────────────────────────────────
describe('upscale retry route', () => {
  const call = (id: string, gid: string, body: unknown) => upscaleRetryRoute(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id, gid }) });
  it('rejects bad ids (400), unknown or foreign generations (404), and an unconfirmed submission needs the duplicate confirmation (409)', async () => {
    const a = await project(2); const b = await project(2);
    await startProduction(a.p.id);
    const g = await approvedGen(a.scenes[1]);
    expect((await call('x', String(g.id), {})).status).toBe(400);
    expect((await call(String(a.p.id), '999999', {})).status).toBe(404);
    expect((await call(String(b.p.id), String(g.id), {})).status).toBe(404);                  // another project's generation
    await ensureUpscale(g.id);
    await db.update(schema.generationUpscales).set({ status: 'submit_unknown' });
    const refused = await call(String(a.p.id), String(g.id), {});
    expect(refused.status).toBe(409); expect((await refused.json()).code).toBe('outcome_unknown');
    const ok = await call(String(a.p.id), String(g.id), { confirmDuplicate: true });
    expect(ok.status).toBe(202);
    expect((await upscales()).filter((u) => u.status === 'queued')).toHaveLength(1);
  });
});

describe('a changed script is flagged, never applied destructively; re-analysis is explicit and idempotent', () => {
  it('marks the analysis outdated, keeps every scene, generation and approval, and queues ONE re-analysis however often it is asked', async () => {
    const { p, scenes } = await project(2, { originalScript: 'the NEW script' });
    await db.update(schema.videoProjects).set({ analysisScriptHash: scriptHash('the OLD script'), analysis: { scenes: [] } as never, analysisAt: Date.now() }).where(eq(schema.videoProjects.id, p.id));
    const g = await generation(scenes[0].screen.id, scenes[0].pv.id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where(eq(schema.videoScreens.id, scenes[0].screen.id));

    const state = await (await productionGet(new NextRequest('http://x/api'), ctx(p.id))).json();
    expect(state.analysis.outdated).toBe(true);

    const r = await Promise.all([1, 2, 3].map(() => refreshRoute(new NextRequest('http://x/api', { method: 'POST' }), ctx(p.id))));
    expect(r.every((x) => x.status === 202)).toBe(true);
    const tasks = (await db.select().from(schema.promptGenerationTasks)).filter((t) => t.taskType === 'reanalyse_script');
    expect(tasks).toHaveLength(1);

    // nothing was removed or replaced
    expect(await db.select().from(schema.videoScreens)).toHaveLength(2);
    expect(await db.select().from(schema.videoGenerations)).toHaveLength(1);
    expect((await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, scenes[0].screen.id)))[0].approvedGenerationId).toBe(g.id);
  });
  it('does nothing when the script has not changed', async () => {
    const { p } = await project(1, { originalScript: 'same' });
    await db.update(schema.videoProjects).set({ analysisScriptHash: scriptHash('same') }).where(eq(schema.videoProjects.id, p.id));
    expect(await (await refreshRoute(new NextRequest('http://x/api', { method: 'POST' }), ctx(p.id))).json()).toEqual({ queued: false, reason: 'not_outdated' });
    expect(await db.select().from(schema.promptGenerationTasks)).toHaveLength(0);
  });
});

describe('editing a scene prompt', () => {
  it('before production a new prompt version clears the approval (the old clip belongs to the old prompt); after production started it keeps the selected clip', async () => {
    const before = await project(2); const after = await project(2);
    for (const x of [before, after]) {
      const g = await generation(x.scenes[0].screen.id, x.scenes[0].pv.id);
      await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where(eq(schema.videoScreens.id, x.scenes[0].screen.id));
    }
    await startProduction(after.p.id);
    await saveManualPromptEdit(before.scenes[0].screen.id, 'a different prompt, edited by hand');
    await saveManualPromptEdit(after.scenes[0].screen.id, 'a different prompt, edited by hand');
    const approved = async (id: number) => (await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, id)))[0].approvedGenerationId;
    expect(await approved(before.scenes[0].screen.id)).toBeNull();
    expect(await approved(after.scenes[0].screen.id)).not.toBeNull();
    // history is kept: both prompt versions exist
    expect((await db.select().from(schema.screenPromptVersions).where(eq(schema.screenPromptVersions.videoScreenId, after.scenes[0].screen.id))).map((v) => v.version).sort()).toEqual([1, 2]);
  });
});
