/**
 * The approval-gated production workflow, end to end on an in-memory Postgres built from the real migrations (0032 included):
 *   Scene 1 approval -> remaining scenes generate (720p) -> a person approves EVERY scene -> only then 1080p upscales -> only then ONE compilation.
 * Only the video provider is faked (every upscale submit is a PAID job and is counted).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, user: '00000000-0000-4000-8000-0000000000e1' }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: holder.user } } }) } }) }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ signedReadUrls: async (_b: string, keys: string[]) => new Map(keys.map((k) => [k, `https://signed.example/${k}`])), put: async () => undefined }) }));

import { claimUpscalesForPoll, claimUpscalesForSubmit, pollUpscale, resetUpscaleCooldownForTests, retryUpscale, submitUpscale, type UpscaleDeps } from '@/services/upscale-jobs';
import { markCompleted, processPendingCompilation, STALE_NOT_RUN_MESSAGE } from '@/worker/compilation';
import { compilationView } from '@/lib/compilation-versions';
import { selectionKeyOf } from '@/services/compilation-snapshot';
import { approveScene, evaluateApprovalGate, maybeAutoCompile, onUpscaleCompleted, productionSweep } from '@/services/production-pipeline';
import { POST as approveRoute } from '@/app/api/v1/video-projects/[id]/screens/[n]/approve/route';
import { POST as unapproveRoute } from '@/app/api/v1/video-projects/[id]/screens/[n]/unapprove/route';
import { POST as generateRoute } from '@/app/api/v1/video-projects/[id]/screens/[n]/generate/route';
import { GET as productionGet } from '@/app/api/v1/video-projects/[id]/production/route';
import { POST as compileRoute } from '@/app/api/v1/video-projects/[id]/compilations/route';
import { NextRequest } from 'next/server';

const USER = holder.user;
let pg: PGlite; let db: PgliteDatabase<typeof schema>; let tmp: string;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-gate-')); }, 120_000);
afterAll(async () => { await pg.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(async () => {
  resetUpscaleCooldownForTests();
  await pg.exec('truncate generation_upscales, compilation_scene_selections, video_compilations, generation_batches, prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade');
});

// ── fixtures ───────────────────────────────────────────────────────────────
type Scene = { screen: typeof schema.videoScreens.$inferSelect; pv: typeof schema.screenPromptVersions.$inferSelect };
async function project(n: number) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', baseImageMediaId: 'media-1', originalScript: 's', createdAt: now, updatedAt: now } as never).returning();
  const scenes: Scene[] = [];
  for (let i = 1; i <= n; i++) {
    const [screen] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: `line ${i}`, position: i, durationSeconds: 8, createdAt: now, updatedAt: now } as never).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screen.id, version: 1, promptText: `prompt ${i}`, source: 'claude', createdAt: now }).returning();
    scenes.push({ screen, pv });
  }
  return { p, scenes };
}
async function clip(sc: Scene, over: Partial<typeof schema.videoGenerations.$inferInsert> = {}) {
  const now = Date.now();
  const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: sc.screen.id, promptVersionId: sc.pv.id, status: 'completed', jobId: `job-${Math.random()}`, videoStoragePath: `screen-${sc.screen.id}/g-${Math.random()}.mp4`, mediaGenerationId: `media-${Math.random()}`, durationSeconds: 8, params: { durationSeconds: 8 }, createdAt: now, updatedAt: now, ...over } as never).returning();
  return g;
}
const req = (body?: unknown) => new NextRequest('http://x/api', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const nctx = (id: number, n: number) => ({ params: Promise.resolve({ id: String(id), n: String(n) }) });
const approve = (pid: number, n: number, generationId: number) => approveRoute(req({ generationId }), nctx(pid, n));
const upscales = () => db.select().from(schema.generationUpscales).orderBy(schema.generationUpscales.id);
const projectRow = async (id: number) => (await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, id)))[0];
const screenRow = async (id: number) => (await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, id)))[0];
const production = async (id: number) => (await productionGet(new NextRequest('http://x/api'), { params: Promise.resolve({ id: String(id) }) })).json();

/** A project in the state right after Scene 1 was approved: production started, every scene has one FINISHED (unapproved except Scene 1) clip. */
async function started(n = 3) {
  const { p, scenes } = await project(n);
  const clips = [] as Awaited<ReturnType<typeof clip>>[];
  for (const sc of scenes) clips.push(await clip(sc));
  expect((await (await approve(p.id, 1, clips[0].id)).json()).productionStarted).toBe(true);
  return { p, scenes, clips };
}

function fakeDeps() {
  const f = { submits: [] as string[], poll: async (): Promise<unknown> => ({ status: 'completed', videoUrl: 'https://x/v.mp4', outputMediaGenerationId: `hd-${Math.random()}` }), next: async (): Promise<unknown> => ({ jobId: `up-${Math.random()}` }) };
  const deps: UpscaleDeps = {
    provider: { upscaleVideo: async (p: { mediaGenerationId: string }) => { f.submits.push(p.mediaGenerationId); return f.next(); }, pollJob: async () => f.poll(),
      downloadVideo: async () => { const p = path.join(tmp, `u-${Math.random()}.mp4`); fs.writeFileSync(p, '1080p'); return { tempPath: p, contentType: 'video/mp4' }; } } as never,
    now: Date.now, rng: () => 0, store: async (_t, s, id) => `screen-${s}/upscale-${id}-1080p.mp4`,
  };
  return { deps, f };
}
async function runUpscales(deps: UpscaleDeps) {
  for (const id of await claimUpscalesForSubmit(20)) await submitUpscale(id, deps);
  await db.update(schema.generationUpscales).set({ nextPollAt: 0 });
  for (const id of await claimUpscalesForPoll(20)) await pollUpscale(id, deps);
  for (const u of await upscales()) if (u.status === 'completed') await onUpscaleCompleted(u.videoGenerationId);
}

// ── Scene approval ────────────────────────────────────────────────────────
describe('Scene 1 approval starts generation of the remaining scenes and nothing else', () => {
  it('queues the remaining scenes\' work, queues NO upscale and NO compilation', async () => {
    const { p, scenes } = await project(3);
    const g = await clip(scenes[0]);
    const r = await (await approve(p.id, 1, g.id)).json();
    expect(r).toMatchObject({ approvedGenerationId: g.id, productionStarted: true });
    expect(r.tasksQueued).toBe(2);                                                             // the other two scenes' 720p videos are queued...
    const gens = await db.select().from(schema.videoGenerations);
    expect(gens.filter((g) => g.status === 'queued').map((g) => g.videoScreenId).sort()).toEqual([scenes[1].screen.id, scenes[2].screen.id].sort());   // ...at once, together
    expect(await upscales()).toHaveLength(0);
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(0);
    expect((await projectRow(p.id)).approvedAllAt).toBeNull();
    expect((await screenRow(scenes[0].screen.id)).approvedAt).toBeTruthy();                    // approval timestamp
  });

  it('only a FINISHED clip of THAT scene can be approved', async () => {
    const { p, scenes } = await project(2);
    const running = await clip(scenes[0], { status: 'processing', videoStoragePath: null, mediaGenerationId: null });
    const other = await clip(scenes[1]);
    expect((await approve(p.id, 1, running.id)).status).toBe(409);
    expect((await approve(p.id, 1, other.id)).status).toBe(404);
    expect((await projectRow(p.id)).productionStartedAt).toBeNull();                           // a refused approval starts nothing
  });
});

describe('every scene needs an explicit approval; a finished clip is not one', () => {
  it('a scene whose only generation is finished is awaiting approval, not approved, and nothing is upscaled', async () => {
    const { p } = await started(3);
    const body = await production(p.id);
    expect(body.scenes.map((s: { approvalStatus: string }) => s.approvalStatus)).toEqual(['approved', 'awaiting_approval', 'awaiting_approval']);
    expect(body.scenes[1]).toMatchObject({ state: 'review', selectedGenerationId: null, approvedGenerationId: null, generationStatus: 'ready' });
    expect(body.stage).toBe('waiting_for_approvals');
    expect(body.approvals).toMatchObject({ total: 3, approved: 1, allApproved: false, waitingForSceneNumbers: [2, 3] });
    await evaluateApprovalGate(p.id);
    expect(await upscales()).toHaveLength(0);
  });

  it('no upscale until the LAST scene is approved; then exactly one upscale per approved clip, and the project enters the upscale stage', async () => {
    const { p, clips } = await started(3);
    const r2 = await (await approve(p.id, 2, clips[1].id)).json();
    expect(r2.gate).toMatchObject({ open: false, waitingForSceneNumbers: [3], upscalesQueued: 0 });
    expect(await upscales()).toHaveLength(0);
    const r3 = await (await approve(p.id, 3, clips[2].id)).json();
    expect(r3.gate).toMatchObject({ open: true, waitingForSceneNumbers: [], upscalesQueued: 3 });
    expect((await upscales()).map((u) => u.videoGenerationId).sort()).toEqual(clips.map((c) => c.id).sort());
    expect((await projectRow(p.id)).approvedAllAt).toBeTruthy();
    expect((await production(p.id)).stage).toBe('upscaling');
  });

  it('rejected candidates and earlier versions are never upscaled', async () => {
    const { p, scenes, clips } = await started(2);
    const rejected = await clip(scenes[1]); const older = await clip(scenes[0]);
    await approve(p.id, 2, clips[1].id);
    expect((await upscales()).map((u) => u.videoGenerationId).sort()).toEqual([clips[0].id, clips[1].id].sort());
    expect((await upscales()).some((u) => u.videoGenerationId === rejected.id || u.videoGenerationId === older.id)).toBe(false);
  });

  it('simultaneous approvals by different people open the gate once: exactly one upscale per clip, one marker', async () => {
    const { p, clips } = await started(4);
    await Promise.all([2, 3, 4].map((n) => approve(p.id, n, clips[n - 1].id)));
    expect(await upscales()).toHaveLength(4);
    expect(new Set((await upscales()).map((u) => u.videoGenerationId)).size).toBe(4);
    expect((await projectRow(p.id)).approvedAllAt).toBeTruthy();
  });

  it('repeating the final approval, or evaluating the gate many times at once, creates no duplicate job', async () => {
    const { p, clips } = await started(3);
    await approve(p.id, 2, clips[1].id);
    await Promise.all([1, 2, 3, 4, 5].map(() => approve(p.id, 3, clips[2].id)));
    await Promise.all([1, 2, 3].map(() => evaluateApprovalGate(p.id)));
    expect(await upscales()).toHaveLength(3);
    expect((await db.select().from(schema.videoCompilations))).toHaveLength(0);
  });

  it('a restart between the last approval and the gate evaluation loses nothing: the worker sweep opens the gate', async () => {
    const { p, scenes, clips } = await started(2);
    await db.update(schema.videoScreens).set({ approvedGenerationId: clips[1].id, approvedAt: Date.now() }).where(eq(schema.videoScreens.id, scenes[1].screen.id));   // approved, gate never evaluated
    expect(await upscales()).toHaveLength(0);
    await productionSweep();
    expect(await upscales()).toHaveLength(2);
  });
});

// ── Regeneration and replacing an approval ────────────────────────────────
describe('regeneration and replacing an approved generation', () => {
  it('regenerating an approved scene keeps its approval: the approved clip stays selected and upscaled, the new candidate is just another candidate', async () => {
    const { p, scenes, clips } = await started(3);
    await approve(p.id, 2, clips[1].id); await approve(p.id, 3, clips[2].id);
    const before = await upscales();
    expect(before).toHaveLength(3);
    const res = await generateRoute(req({ promptVersionId: scenes[1].pv.id }), nctx(p.id, 2));
    expect(res.status).toBe(202);
    const gens = await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.videoScreenId, scenes[1].screen.id));
    expect(gens).toHaveLength(2);                                                              // the old clip is still there
    const fresh = gens.find((g) => g.id !== clips[1].id)!;
    expect((await screenRow(scenes[1].screen.id)).approvedGenerationId).toBe(clips[1].id);     // still approved, still selected
    expect((await projectRow(p.id)).approvedAllAt).toBeTruthy();                               // the gate stays open: nothing is recalculated
    expect(await upscales()).toEqual(before);                                                   // no new, no cancelled upscale
    const body = await production(p.id);
    expect(body.stage).toBe('upscaling');
    expect(body.scenes[1]).toMatchObject({ approvalStatus: 'approved', approvedGenerationId: clips[1].id, generationStatus: 'queued' });
    expect(body.scenes[1].generations.find((g: { generationId: number }) => g.generationId === fresh.id)).toMatchObject({ approved: false });
  });

  it('a regeneration that fails leaves the existing approval valid and the project untouched', async () => {
    const { p, scenes, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    await generateRoute(req({ promptVersionId: scenes[1].pv.id }), nctx(p.id, 2));
    await db.update(schema.videoGenerations).set({ status: 'failed', errorMessage: 'boom' }).where(eq(schema.videoGenerations.status, 'queued'));
    expect((await screenRow(scenes[1].screen.id)).approvedGenerationId).toBe(clips[1].id);
    expect((await projectRow(p.id)).approvedAllAt).toBeTruthy();
    const { deps } = fakeDeps();
    await runUpscales(deps); await productionSweep();
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(1);                   // the project carries on with the approved clips
  });

  it('prompt edits and the retry route never change an approval either', async () => {
    const { p, scenes, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    const [pv2] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: scenes[1].screen.id, version: 2, promptText: 'edited', source: 'manual', createdAt: Date.now() }).returning();
    await generateRoute(req({ promptVersionId: pv2.id }), nctx(p.id, 2));
    expect((await screenRow(scenes[1].screen.id)).approvedGenerationId).toBe(clips[1].id);
  });

  it('approving a different clip replaces the selection: the queued, unsent upscale of the old clip is cancelled and the new clip is upscaled once the gate re-opens', async () => {
    const { p, scenes, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    expect(await upscales()).toHaveLength(2);
    const better = await clip(scenes[1]);
    const r = await (await approve(p.id, 2, better.id)).json();
    expect(r.replacedGenerationId).toBe(clips[1].id);
    expect((await screenRow(scenes[1].screen.id)).approvedGenerationId).toBe(better.id);        // the selection switched to the replacement
    const ups = await upscales();
    expect(ups.find((u) => u.videoGenerationId === clips[1].id)!.status).toBe('cancelled');
    expect(ups.filter((u) => u.videoGenerationId === better.id && u.status === 'queued')).toHaveLength(1);
    expect(ups.filter((u) => u.videoGenerationId === clips[0].id)).toHaveLength(1);            // Scene 1's upscale untouched
    const { deps, f } = fakeDeps();
    await runUpscales(deps);
    expect(f.submits).toHaveLength(2);                                                         // the cancelled one was never sent (never paid)
    expect(f.submits).not.toContain(clips[1].mediaGenerationId);
  });

  it('changing the selection while an upscale of the old clip is already running: the stale result is never used for the final video', async () => {
    const { p, scenes, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    const { deps, f } = fakeDeps();
    f.poll = async () => ({ status: 'started' });                                              // in flight at the provider
    for (const id of await claimUpscalesForSubmit(20)) await submitUpscale(id, deps);
    const better = await clip(scenes[1]);
    await approve(p.id, 2, better.id);
    expect((await upscales()).find((u) => u.videoGenerationId === clips[1].id)!.status).toBe('pending');   // sent: cannot be taken back, but...
    const scene2 = (await production(p.id)).scenes[1];
    expect(scene2).toMatchObject({ approvedGenerationId: better.id, upscaleStatus: 'in_progress' });   // ...it does not count: the NEW clip has its own upscale, still to do
    expect((await upscales()).filter((u) => u.videoGenerationId === better.id && u.status === 'queued')).toHaveLength(1);
    expect((await maybeAutoCompile(p.id)).queued).toBe(false);                                   // nothing compiles until the new clip's upscale is done
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(0);
  });

  it('withdrawing an approval (unapprove) affects only that scene and returns the project to review', async () => {
    const { p, scenes, clips } = await started(3);
    await approve(p.id, 2, clips[1].id); await approve(p.id, 3, clips[2].id);
    expect((await unapproveRoute(req(), nctx(p.id, 3))).status).toBe(200);
    expect((await screenRow(scenes[2].screen.id)).approvedGenerationId).toBeNull();
    expect((await screenRow(scenes[1].screen.id)).approvedGenerationId).toBe(clips[1].id);
    expect((await projectRow(p.id)).approvedAllAt).toBeNull();
    expect(await claimUpscalesForSubmit(20)).toEqual([]);                                      // the project is in review: nothing is sent to the provider
    expect((await production(p.id)).stage).toBe('waiting_for_approvals');
    const r = await (await approve(p.id, 3, clips[2].id)).json();                              // approving the same clip again works and reuses/revives its upscale
    expect(r.gate.open).toBe(true);
    expect((await upscales()).filter((u) => u.videoGenerationId === clips[2].id && u.status !== 'cancelled')).toHaveLength(1);
  });

  it('approval history: every generation and prompt version is still there after any number of replacements', async () => {
    const { p, scenes, clips } = await started(2);
    const g2 = await clip(scenes[0]); const g3 = await clip(scenes[0]);
    await approve(p.id, 1, g2.id); await approve(p.id, 1, g3.id);
    expect((await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.videoScreenId, scenes[0].screen.id))).map((g) => g.id).sort()).toEqual([clips[0].id, g2.id, g3.id].sort());
    expect((await screenRow(scenes[0].screen.id)).approvedGenerationId).toBe(g3.id);
  });
});

// ── Upscale failures and recovery ─────────────────────────────────────────
describe('upscale failure blocks compilation and a retry resumes the project', () => {
  it('a failed upscale keeps the 720p original, blocks the compilation, shows upscale_failed; the retry completes it and the compilation is queued by itself', async () => {
    const { p, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    const { deps, f } = fakeDeps();
    let n = 0;
    f.poll = async () => (n++ === 0 ? { status: 'failed', errorMessage: 'provider failure' } : { status: 'completed', videoUrl: 'https://x/v.mp4', outputMediaGenerationId: `hd-${n}` });
    await runUpscales(deps);
    const states = (await upscales()).map((u) => u.status).sort();
    expect(states).toEqual(['completed', 'failed']);
    expect((await maybeAutoCompile(p.id)).queued).toBe(false);
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(0);
    const body = await production(p.id);
    expect(body.stage).toBe('upscale_failed');
    expect(body.scenes.filter((s: { state: string }) => s.state === 'upscale_failed')).toHaveLength(1);
    const failedGen = (await upscales()).find((u) => u.status === 'failed')!.videoGenerationId;
    expect((await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.id, failedGen)))[0]).toMatchObject({ status: 'completed' });   // original kept, not regenerated
    expect(await db.select().from(schema.videoGenerations)).toHaveLength(2);

    await retryUpscale(failedGen, false);
    await runUpscales(deps);
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(1);                   // resumed by itself
  });
});

// ── Compilation gate ──────────────────────────────────────────────────────
describe('compilation only from approved, upscaled clips, in script order, once', () => {
  it('no compilation before approvals or before every upscale; then exactly one, with the approved clips in script order', async () => {
    const { p, scenes, clips } = await started(3);
    const spare = await clip(scenes[1]);                                                       // a later, unapproved clip must never be used
    expect((await maybeAutoCompile(p.id)).reason).toBe('approvals');
    await approve(p.id, 2, clips[1].id);
    expect((await maybeAutoCompile(p.id)).reason).toBe('approvals');
    await approve(p.id, 3, clips[2].id);
    expect((await maybeAutoCompile(p.id)).reason).toBe('upscaling');
    const { deps } = fakeDeps();
    await runUpscales(deps);
    await Promise.all([1, 2, 3].map(() => productionSweep()));
    const compiles = await db.select().from(schema.videoCompilations);
    expect(compiles).toHaveLength(1);                                                           // however often it is asked
    const sels = await db.select().from(schema.compilationSceneSelections).where(eq(schema.compilationSceneSelections.compilationId, compiles[0].id));
    const bySceneOrder = sels.sort((a, b) => scenes.findIndex((s) => s.screen.id === a.videoScreenId) - scenes.findIndex((s) => s.screen.id === b.videoScreenId));
    expect(bySceneOrder.map((s) => s.videoGenerationId)).toEqual(clips.map((c) => c.id));
    expect(sels.some((s) => s.videoGenerationId === spare.id)).toBe(false);
  });

  it('after a final video exists, replacing one scene\'s approval withdraws "final ready" and a new automatic compilation follows the new approval and upscale', async () => {
    const { p, scenes, clips } = await started(2);
    await approve(p.id, 2, clips[1].id);
    const { deps } = fakeDeps();
    await runUpscales(deps); await productionSweep();
    expect(await db.select().from(schema.videoCompilations)).toHaveLength(1);
    await db.update(schema.videoCompilations).set({ status: 'completed', version: 1 });
    const better = await clip(scenes[1]);
    await approve(p.id, 2, better.id);
    expect((await production(p.id)).stage).toBe('upscaling');
    expect((await maybeAutoCompile(p.id)).queued).toBe(false);
    await runUpscales(deps); await productionSweep();
    const compiles = await db.select().from(schema.videoCompilations);
    expect(compiles).toHaveLength(2);
    const last = await db.select().from(schema.compilationSceneSelections).where(eq(schema.compilationSceneSelections.compilationId, Math.max(...compiles.map((c) => c.id))));
    expect(last.map((s) => s.videoGenerationId).sort()).toEqual([clips[0].id, better.id].sort());
  });

  it('a person cannot compile around the gate: the compile route refuses unapproved scenes, unapproved clips and missing 1080p upscales', async () => {
    const { p, scenes, clips } = await started(2);
    const call = (pairs: Array<[number, number]>) => compileRoute(req({ scenes: pairs.map(([s, g]) => ({ videoScreenId: s, videoGenerationId: g })) }), { params: Promise.resolve({ id: String(p.id) }) });
    const all = (gens: number[]): Array<[number, number]> => scenes.map((s, i) => [s.screen.id, gens[i]]);
    const r1 = await call(all([clips[0].id, clips[1].id]));
    expect(r1.status).toBe(409); expect((await r1.json()).code).toBe('approvals_required');
    await approve(p.id, 2, clips[1].id);
    const other = await clip(scenes[1]);
    const r2 = await call(all([clips[0].id, other.id]));                                       // not the approved clip of Scene 2
    expect(r2.status).toBe(409); expect((await r2.json()).code).toBe('selection_not_approved');
    const r3 = await call(all([clips[0].id, clips[1].id]));                                    // approved, but not upscaled yet
    expect(r3.status).toBe(409); expect((await r3.json()).code).toBe('upscale_required');
    const { deps } = fakeDeps();
    await runUpscales(deps);
    await db.update(schema.videoProjects).set({ autoCompileQueuedAt: null }).where(eq(schema.videoProjects.id, p.id));
    await db.delete(schema.compilationSceneSelections); await db.delete(schema.videoCompilations);
    expect((await call(all([clips[0].id, clips[1].id]))).status).toBe(201);
  });
});

// ── Multiple projects ─────────────────────────────────────────────────────
describe('approval gates are per project', () => {
  it('one project waiting for approvals does not hold back another; their states and upscales are independent', async () => {
    const a = await started(2); const b = await started(2);
    await approve(a.p.id, 2, a.clips[1].id);                                                    // A complete
    expect((await upscales()).map((u) => u.videoGenerationId).sort()).toEqual(a.clips.map((c) => c.id).sort());
    expect((await projectRow(b.p.id)).approvedAllAt).toBeNull();
    expect((await production(a.p.id)).stage).toBe('upscaling');
    expect((await production(b.p.id)).stage).toBe('waiting_for_approvals');
    const { deps, f } = fakeDeps();
    await runUpscales(deps);                                                                    // A's upscales run while B still waits
    expect(f.submits).toHaveLength(2);
    expect((await db.select().from(schema.videoCompilations)).map((c) => c.videoProjectId)).toEqual([a.p.id]);
    await approve(b.p.id, 2, b.clips[1].id);                                                    // B catches up independently
    await runUpscales(deps); await productionSweep();
    expect((await db.select().from(schema.videoCompilations)).map((c) => c.videoProjectId).sort()).toEqual([a.p.id, b.p.id].sort());
  });

  it('approveScene refuses a generation of another project\'s scene', async () => {
    const a = await started(2); const b = await started(2);
    const r = await approveScene(a.p.id, a.scenes[1].screen.id, b.clips[1].id);
    expect(r).toMatchObject({ ok: false, status: 404 });
  });
});

// ── Replacement approval and upscales ─────────────────────────────────────
describe('only the replacement APPROVAL triggers the new upscale; the old upscale is kept', () => {
  it('a new candidate is not upscaled; approving it upscales exactly it; the old completed 1080p asset is retained; unrelated approvals are untouched', async () => {
    const { p, scenes, clips } = await started(3);
    await approve(p.id, 2, clips[1].id); await approve(p.id, 3, clips[2].id);
    const { deps, f } = fakeDeps();
    await runUpscales(deps);
    expect(f.submits).toHaveLength(3);
    const oldUp = (await upscales()).find((u) => u.videoGenerationId === clips[1].id)!;
    expect(oldUp.status).toBe('completed');
    const candidate = await clip(scenes[1]);                                                   // a regeneration finished
    await evaluateApprovalGate(p.id); await productionSweep();
    expect(f.submits).toHaveLength(3);                                                         // nothing new: the candidate is not approved
    expect((await upscales()).some((u) => u.videoGenerationId === candidate.id)).toBe(false);
    await approve(p.id, 2, candidate.id);
    await Promise.all([1, 2, 3].map(() => evaluateApprovalGate(p.id)));
    expect((await upscales()).filter((u) => u.videoGenerationId === candidate.id)).toHaveLength(1);   // one, however often the gate runs
    expect((await upscales()).find((u) => u.id === oldUp.id)).toMatchObject({ status: 'completed', storagePath: oldUp.storagePath });   // retained
    expect((await screenRow(scenes[0].screen.id)).approvedGenerationId).toBe(clips[0].id);
    expect((await screenRow(scenes[2].screen.id)).approvedGenerationId).toBe(clips[2].id);
    await runUpscales(deps);
    expect(f.submits).toHaveLength(4);
  });
});

// ── Compilation snapshots and stale results ───────────────────────────────
describe('every compilation carries an immutable snapshot, and a compilation that no longer matches the approvals is stale', () => {
  const allReady = async (n = 3) => {
    const x = await started(n);
    for (let i = 1; i < n; i++) await approve(x.p.id, i + 1, x.clips[i].id);
    const { deps } = fakeDeps();
    await runUpscales(deps); await productionSweep();
    const [c] = await db.select().from(schema.videoCompilations);
    return { ...x, deps, c };
  };
  const compRows = (pid: number) => db.select().from(schema.videoCompilations).where(eq(schema.videoCompilations.videoProjectId, pid)).orderBy(schema.videoCompilations.id);

  it('the snapshot records project, scenes, approved generations, upscale ids and a stable key; it matches the compile inputs', async () => {
    const { p, scenes, clips, c } = await allReady(3);
    const snap = c.snapshot as { projectId: number; selectionKey: string; scenes: Array<{ sceneId: number; generationId: number; upscaleId: number | null }> };
    expect(snap.projectId).toBe(p.id);
    expect(snap.scenes.map((x) => [x.sceneId, x.generationId])).toEqual(scenes.map((s, i) => [s.screen.id, clips[i].id]));
    const ups = await upscales();
    expect(snap.scenes.map((x) => x.upscaleId)).toEqual(clips.map((cl) => ups.find((u) => u.videoGenerationId === cl.id)!.id));
    expect(c.selectionKey).toBe(snap.selectionKey);
    expect(c.selectionKey).toBe(selectionKeyOf(scenes.map((s, i) => ({ sceneId: s.screen.id, generationId: clips[i].id }))));
    expect((await production(p.id)).selection.key).toBe(c.selectionKey);
    const sels = await db.select().from(schema.compilationSceneSelections).where(eq(schema.compilationSceneSelections.compilationId, c.id));
    expect(sels.map((x) => x.videoGenerationId).sort()).toEqual(clips.map((x) => x.id).sort());
  });

  it('an approval changed while a compilation is RUNNING marks it stale at once; it may finish but is never the current final video', async () => {
    const { p, scenes, clips, c } = await allReady(3);
    await db.update(schema.videoCompilations).set({ status: 'processing', claimedAt: Date.now() }).where(eq(schema.videoCompilations.id, c.id));
    const better = await clip(scenes[1]);
    await approve(p.id, 2, better.id);
    const running = (await compRows(p.id))[0];
    expect(running).toMatchObject({ status: 'processing' }); expect(running.staleAt).toBeTruthy(); expect(running.staleReason).toMatch(/changed/);
    const v = await markCompleted(p.id, c.id, 'compilations/old.mp4', 'useapi');
    expect(v).toBe(1);                                                                          // kept as a numbered historical version...
    const rows = await compRows(p.id);
    expect(rows[0]).toMatchObject({ status: 'completed', outputStoragePath: 'compilations/old.mp4' });
    const view = compilationView(rows);
    expect(view.current).toBeNull();                                                            // ...but not the current one
    expect(view.versions).toHaveLength(1); expect(view.versions[0].isStale).toBe(true);
    const state = await production(p.id);
    expect(state.stage).toBe('upscaling'); expect(state.compilation).toBeNull(); expect(state.selection.staleCompilations).toBe(1);
  });

  it('a completion that races with an approval change is stale either way (decided under the project lock)', async () => {
    const { p, scenes, clips, c } = await allReady(2);
    await db.update(schema.videoCompilations).set({ status: 'processing', claimedAt: Date.now() }).where(eq(schema.videoCompilations.id, c.id));
    const better = await clip(scenes[1]);
    await db.update(schema.videoScreens).set({ approvedGenerationId: better.id }).where(eq(schema.videoScreens.id, scenes[1].screen.id));   // changed behind the gate's back
    await markCompleted(p.id, c.id, 'compilations/x.mp4', 'useapi');
    expect((await compRows(p.id))[0].staleAt).toBeTruthy();
    expect(clips.length).toBe(2);
  });

  it('a compilation still waiting in the queue when the approvals change is not run: it becomes failed history and frees the slot', async () => {
    const { p, scenes, c } = await allReady(2);
    expect(c.status).toBe('pending');
    await approve(p.id, 2, (await clip(scenes[1])).id);
    expect((await compRows(p.id))[0].staleAt).toBeTruthy();
    await processPendingCompilation();                                                          // nothing is joined, no storage or provider is touched
    expect((await compRows(p.id))[0]).toMatchObject({ status: 'failed', errorMessage: STALE_NOT_RUN_MESSAGE });
  });

  it('after the replacement is approved and upscaled a NEW compilation is queued with the new generations, and only it is current', async () => {
    const { p, scenes, clips, c, deps } = await allReady(3);
    await db.update(schema.videoCompilations).set({ status: 'processing', claimedAt: Date.now() }).where(eq(schema.videoCompilations.id, c.id));
    const better = await clip(scenes[2]);
    await approve(p.id, 3, better.id);
    await runUpscales(deps); await productionSweep();
    expect(await compRows(p.id)).toHaveLength(1);                                               // the stale one still occupies the single active slot
    await markCompleted(p.id, c.id, 'compilations/old.mp4', 'useapi');
    await productionSweep(); await productionSweep();
    const rows = await compRows(p.id);
    expect(rows).toHaveLength(2);                                                               // old one kept as history
    const fresh = rows[1];
    expect(fresh).toMatchObject({ status: 'pending', staleAt: null });
    const sels = await db.select().from(schema.compilationSceneSelections).where(eq(schema.compilationSceneSelections.compilationId, fresh.id));
    expect(sels.map((x) => x.videoGenerationId).sort()).toEqual([clips[0].id, clips[1].id, better.id].sort());
    expect((fresh.snapshot as { scenes: Array<{ generationId: number; upscaleId: number | null }> }).scenes.every((x) => x.upscaleId)).toBe(true);
    await db.update(schema.videoCompilations).set({ status: 'processing' }).where(eq(schema.videoCompilations.id, fresh.id));
    await markCompleted(p.id, fresh.id, 'compilations/new.mp4', 'useapi');
    const view = compilationView(await compRows(p.id));
    expect(view.current?.id).toBe(fresh.id);
    expect(view.versions.map((v) => [v.id, v.isStale])).toEqual([[fresh.id, false], [c.id, true]]);
    expect((await production(p.id)).stage).toBe('final_ready');
  });

  it('concurrent approval changes and concurrent sweeps never produce duplicate compilations', async () => {
    const { p, scenes, deps } = await allReady(4);
    await db.update(schema.videoCompilations).set({ status: 'completed', version: 1 });
    const b2 = await clip(scenes[1]); const b3 = await clip(scenes[2]);
    await Promise.all([approve(p.id, 2, b2.id), approve(p.id, 3, b3.id)]);
    await Promise.all([1, 2, 3].map(() => runUpscales(deps)));
    await Promise.all([1, 2, 3, 4].map(() => productionSweep()));
    const rows = await compRows(p.id);
    expect(rows).toHaveLength(2);                                                               // the old (now stale) one and exactly one new one
    expect(rows.filter((r) => !r.staleAt)).toHaveLength(1);
    expect((await upscales()).filter((u) => u.status !== 'failed' && u.status !== 'cancelled').length).toBe(6);   // 4 original + 2 replacements, none twice
  });
});
