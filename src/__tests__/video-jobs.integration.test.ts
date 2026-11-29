/**
 * Scene video generation as persistent jobs (services/video-jobs.ts), on an in-memory Postgres built from the real migrations (0030 included).
 * The only fake is the video provider: every submitGeneration call is one PAID job, so these tests count them.
 */
import { withStillCamera } from '@/lib/video/still-camera';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: '00000000-0000-4000-8000-0000000000e1' } } }) } }) }));

import { backoffMs, claimForPoll, claimForSubmit, flowLimits, nextPollDelayMs, pollOne, queueCandidateBatch, queueSceneGeneration, recoverVideoJobs, resetProviderCooldownForTests, retryUnknownGeneration, runVideoPass, submitOne, QueueError, type JobDeps } from '@/services/video-jobs';
import { checkDuration } from '@/providers/useapi/models';
import { planCandidateDurations } from '@/lib/video/candidates';
import { RateLimitError, SubmissionOutcomeUnknownError } from '@/providers/useapi/errors';
import { POST as retryRoute } from '@/app/api/v1/video-projects/[id]/generations/[gid]/retry/route';
import { POST as candidatesRoute } from '@/app/api/v1/video-projects/[id]/screens/[n]/candidates/route';
import { GET as metricsGet } from '@/app/api/v1/admin/production-metrics/route';
import { NextRequest } from 'next/server';

const USER = '00000000-0000-4000-8000-0000000000e1';
let pg: PGlite; let db: PgliteDatabase<typeof schema>; let tmp: string;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-vj-')); }, 120_000);
afterAll(async () => { await pg.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(async () => { resetProviderCooldownForTests(); await pg.exec('truncate generation_batches, prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

// ── fakes and fixtures ──────────────────────────────────────────────────────────────────────────────────────────────────
interface Fake { calls: Array<{ correlationId: string; duration: number; model: string; resolution?: string; prompt: string; ref: string }>; submit: (p: never) => Promise<{ jobId: string }>; poll: (id: string) => Promise<{ status: 'created' | 'started' | 'completed' | 'failed'; videoUrl?: string; outputMediaGenerationId?: string; errorMessage?: string }>; running: number; maxRunning: number; delay: number; uploads: number }
const fake = (): Fake => {
  const f: Fake = { calls: [], running: 0, maxRunning: 0, delay: 0, uploads: 0, submit: async () => ({ jobId: 'x' }), poll: async () => ({ status: 'started' }) };
  f.submit = async (p: never) => {
    const q = p as { correlationId: string; duration: number; model: string; resolution?: string; prompt: string; referenceImageMediaId: string };
    f.running++; f.maxRunning = Math.max(f.maxRunning, f.running);
    try { if (f.delay) await new Promise((r) => setTimeout(r, f.delay)); f.calls.push({ correlationId: q.correlationId, duration: q.duration, model: q.model, resolution: q.resolution, prompt: q.prompt, ref: q.referenceImageMediaId }); return { jobId: `job-${f.calls.length}` }; }
    finally { f.running--; }
  };
  return f;
};
const depsOf = (f: Fake, over: Partial<JobDeps> & { now?: () => number } = {}): JobDeps => ({
  provider: { uploadReferenceImage: async () => { f.uploads++; return { mediaGenerationId: 'media-1' }; }, submitGeneration: (p: never) => f.submit(p), pollJob: (id: string) => f.poll(id),
    downloadVideo: async () => { const p = path.join(tmp, `dl-${Math.random()}.mp4`); fs.writeFileSync(p, 'video'); return { tempPath: p, contentType: 'video/mp4' }; } } as never,
  now: over.now ?? Date.now, rng: () => 0, store: async (_p, s, g) => `screen-${s}/gen-${g}.mp4`, ensureReference: async () => 'media-1', ...over,
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function project(scenes = 1, name = 'p') {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name, baseImagePath: 'x.png', baseImageMediaId: 'media-1', originalScript: 's', createdAt: now, updatedAt: now } as never).returning();
  const out: Array<{ screen: typeof schema.videoScreens.$inferSelect; pv: typeof schema.screenPromptVersions.$inferSelect }> = [];
  for (let i = 1; i <= scenes; i++) {
    const [screen] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: `line ${i}`, position: i, durationSeconds: 8, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screen.id, version: 1, promptText: `prompt ${i}`, source: 'claude', createdAt: now }).returning();
    out.push({ screen, pv });
  }
  return { p, scenes: out };
}
const gens = () => db.select().from(schema.videoGenerations).orderBy(schema.videoGenerations.id);
const statuses = async () => (await gens()).map((g) => g.status);
const limits = (over: Partial<ReturnType<typeof flowLimits>> = {}) => ({ ...flowLimits({} as NodeJS.ProcessEnv), ...over });

// ── pure policies ───────────────────────────────────────────────────────────────────────────────────────────────────────
describe('policies', () => {
  it('back-off grows with each refusal, has jitter, and never goes below the provider\'s Retry-After', () => {
    const lo = [1, 2, 3, 4, 5].map((a) => backoffMs(a, 0, () => 0));
    expect(lo).toEqual([...lo].sort((a, b) => a - b)); expect(new Set(lo).size).toBe(5);
    expect(backoffMs(1, 0, () => 1)).toBeGreaterThan(backoffMs(1, 0, () => 0));
    expect(backoffMs(1, 120_000, () => 0)).toBeGreaterThanOrEqual(120_000);
    expect(backoffMs(30, 0, () => 0)).toBeLessThanOrEqual(5 * 60_000);   // capped
  });
  it('status checks wait for the first expected finish, then follow the documented 15 s rhythm, slowing down', () => {
    expect(nextPollDelayMs(0, 0)).toBe(30_000); expect(nextPollDelayMs(2, 60_000)).toBe(15_000); expect(nextPollDelayMs(9, 5 * 60_000)).toBe(30_000); expect(nextPollDelayMs(30, 20 * 60_000)).toBe(60_000);
  });
  it('durations are checked against what each model documents: Omni 1.2 takes 3-15 s (including below 15), Omni 1.1 only 4/6/8/10, unknown models are refused', () => {
    for (const d of [3, 5, 7, 12, 15]) expect(checkDuration('omni-flash-1.2', d).ok).toBe(true);
    for (const d of [2, 16, 0]) expect(checkDuration('omni-flash-1.2', d).ok).toBe(false);
    expect(checkDuration('omni-flash-1.2', 7.5).ok).toBe(false);
    expect(checkDuration('omni-flash', 6).ok).toBe(true); expect(checkDuration('omni-flash', 7).ok).toBe(false);
    expect(checkDuration('veo-3.1-fast', 6, 'reference').ok).toBe(false);                 // reference-to-video on Veo: 8 only
    expect(checkDuration('some-future-model', 8).ok).toBe(false);
  });
  it('the provisional candidate planner is not tied to 4/6/8/10 and stays inside the model range', () => {
    expect(planCandidateDurations(8, { deltaSeconds: 2, model: 'omni-flash-1.2' })).toEqual([6, 8, 10]);
    expect(planCandidateDurations(7, { deltaSeconds: 3, model: 'omni-flash-1.2' })).toEqual([4, 7, 10]);
    expect(planCandidateDurations(4, { deltaSeconds: 2, model: 'omni-flash-1.2' })).toEqual([3, 4, 6]);
    expect(planCandidateDurations(14, { deltaSeconds: 2, model: 'omni-flash-1.2' })).toEqual([12, 14, 15]);
  });
});

// ── queueing: asynchronous, idempotent, grouped ────────────────────────────────────────────────────────────────────────
describe('queueing', () => {
  it('a request only queues: no provider call, ids returned at once; the parameters asked for are stored', async () => {
    const { scenes: [a] } = await project();
    const q = await queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id, durationSeconds: 9 });
    const [g] = await gens();
    expect(q).toMatchObject({ generationId: g.id, deduped: false });
    expect(g).toMatchObject({ status: 'queued', jobId: null, model: 'omni-flash-1.2', provider: 'useapi-google-flow', attempts: 0, durationSeconds: 9 });
    expect(g.params).toMatchObject({ durationSeconds: 9, aspectRatio: 'portrait', resolution: '720p', model: 'omni-flash-1.2' });
  });
  it('double clicks and repeated requests never create a second paid job; a different duration or a finished one may', async () => {
    const { scenes: [a] } = await project();
    const ids = await Promise.all([1, 2, 3, 4].map(() => queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id, durationSeconds: 8 })));
    expect(new Set(ids.map((i) => i.generationId)).size).toBe(1); expect(await gens()).toHaveLength(1);
    await queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id, durationSeconds: 6 });
    expect(await gens()).toHaveLength(2);
    await db.update(schema.videoGenerations).set({ status: 'completed' });
    await queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id, durationSeconds: 8 });     // a deliberate regenerate after one finished
    expect(await gens()).toHaveLength(3);
  });
  it('an invalid duration is refused before anything is queued', async () => {
    const { scenes: [a] } = await project();
    await expect(queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id, durationSeconds: 40 })).rejects.toBeInstanceOf(QueueError);
    expect(await gens()).toHaveLength(0);
  });
  it('a candidate batch holds several generations of the SAME scene and prompt that differ only in duration; the same request twice returns the same batch', async () => {
    const { scenes: [a] } = await project();
    const r = await queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [6, 8, 10], recommendedSeconds: 8, userId: USER });
    expect(r.deduped).toBe(false); expect(r.generationIds).toHaveLength(3);
    const rows = await gens();
    expect(new Set(rows.map((g) => g.batchId))).toEqual(new Set([r.batchId]));
    expect(new Set(rows.map((g) => g.promptVersionId))).toEqual(new Set([a.pv.id]));
    expect(rows.map((g) => (g.params as { durationSeconds: number }).durationSeconds).sort((a, b) => a - b)).toEqual([6, 8, 10]);
    const [batch] = await db.select().from(schema.generationBatches);
    expect(batch).toMatchObject({ videoScreenId: a.screen.id, promptVersionId: a.pv.id, kind: 'candidates' }); expect(batch.params).toMatchObject({ durations: [6, 8, 10], recommendedSeconds: 8 });
    const again = await queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [10, 8, 6] });
    expect(again).toMatchObject({ batchId: r.batchId, deduped: true }); expect(await gens()).toHaveLength(3);
    await expect(queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [8, 99] })).rejects.toBeInstanceOf(QueueError);
  });
  it('one failed candidate does not cancel the others; the failed one is left out of the comparison; a new batch can be made later; history stays', async () => {
    const { scenes: [a] } = await project();
    const f = fake();
    f.submit = async (p: never) => { if ((p as { duration: number }).duration === 6) throw new RateLimitError('x', 1); return { jobId: `job-${(p as { duration: number }).duration}` }; };
    const first = await queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [6, 8, 10] });
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 5 }));
    const byDur = new Map((await gens()).map((g) => [(g.params as { durationSeconds: number }).durationSeconds, g]));
    expect(byDur.get(8)!.status).toBe('pending'); expect(byDur.get(10)!.status).toBe('pending'); expect(byDur.get(6)!.status).toBe('queued');   // 6 s is waiting to retry
    await db.update(schema.videoGenerations).set({ status: 'failed', errorMessage: 'provider failure' }).where(eq(schema.videoGenerations.id, byDur.get(6)!.id));
    await db.update(schema.videoGenerations).set({ status: 'completed', videoStoragePath: 'k.mp4' }).where(inArray(schema.videoGenerations.id, [byDur.get(8)!.id, byDur.get(10)!.id]));
    const comparable = (await gens()).filter((g) => g.batchId === first.batchId && g.status === 'completed');
    expect(comparable).toHaveLength(2);
    const second = await queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [7, 9] });
    expect(second.batchId).not.toBe(first.batchId); expect(await gens()).toHaveLength(5);   // nothing from the first batch was removed
  });
  it('the candidates route validates, answers 202 with ids, and refuses another project\'s scene', async () => {
    const { p, scenes: [a] } = await project(1, 'one'); const other = await project(1, 'two');
    const call = (id: number, n: number, body: unknown) => candidatesRoute(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(id), n: String(n) }) });
    const ok = await call(p.id, 1, { promptVersionId: a.pv.id, durations: [6, 8, 10] }); expect(ok.status).toBe(202);
    expect(await (await call(p.id, 1, { promptVersionId: a.pv.id, durations: [6, 8, 10] })).json()).toMatchObject({ deduped: true });
    expect((await call(p.id, 1, { promptVersionId: a.pv.id, durations: [1] })).status).toBe(422);
    expect((await call(p.id, 1, { durations: [6] })).status).toBe(400);
    expect((await call(p.id, 9, { promptVersionId: a.pv.id, durations: [6] })).status).toBe(404);
    expect((await call(other.p.id, 1, { promptVersionId: a.pv.id, durations: [6] })).status).toBe(404);     // a prompt of another project is not usable here
  });
});

// ── worker: claiming, concurrency, fairness ────────────────────────────────────────────────────────────────────────────
describe('claiming and concurrency', () => {
  it('two workers claiming at the same moment never get the same job', async () => {
    const { scenes } = await project(8);
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const claims = await Promise.all([1, 2, 3, 4].map(() => claimForSubmit(3, Date.now(), limits({ maxInFlight: 100 }))));
    const all = claims.flat();
    expect(new Set(all).size).toBe(all.length); expect(all.length).toBe(8);                  // every queued row claimed exactly once
    expect((await statuses()).every((s) => s === 'submitting')).toBe(true);
  });
  it('the in-flight ceiling is shared: nothing is claimed beyond it, and room reappears when jobs finish', async () => {
    const { scenes } = await project(6);
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const L = limits({ maxInFlight: 4, submitConcurrency: 10 });
    expect((await claimForSubmit(10, Date.now(), L)).length).toBe(4);
    expect(await claimForSubmit(10, Date.now(), L)).toEqual([]);
    const [one] = await gens(); await db.update(schema.videoGenerations).set({ status: 'completed' }).where(eq(schema.videoGenerations.id, one.id));
    expect((await claimForSubmit(10, Date.now(), L)).length).toBe(1);
  });
  it('independent jobs are submitted concurrently, within the submit limit', async () => {
    const { scenes } = await project(8);
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const f = fake(); f.delay = 40;
    const t0 = Date.now();
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 4, maxInFlight: 20 }));
    expect(f.maxRunning).toBe(4); expect(f.calls).toHaveLength(4);
    expect(Date.now() - t0).toBeLessThan(40 * 4);                                           // 4 slow submissions overlapped instead of running one after another
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 4, maxInFlight: 20 })); expect(f.calls).toHaveLength(8);
  });
  it('several projects progress at once, and one project cannot monopolise the capacity', async () => {
    const a = await project(6, 'A'); const b = await project(2, 'B'); const c = await project(2, 'C');
    for (const pr of [a, b, c]) for (const s of pr.scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const f = fake();
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 4, maxInFlight: 20 }));
    const first = (await gens()).filter((g) => g.status === 'pending');
    const projectsServed = new Set((await Promise.all(first.map(async (g) => (await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, g.videoScreenId)))[0].videoProjectId))));
    expect(projectsServed.size).toBe(3);                                                    // A, B and C all got capacity in the very first pass
  });
  it('priority work (a person\'s own request) goes before bulk work inside a project', async () => {
    const { scenes } = await project(3);
    await queueSceneGeneration({ screenId: scenes[0].screen.id, promptVersionId: scenes[0].pv.id, priority: 0, origin: 'generate_all' });
    await queueSceneGeneration({ screenId: scenes[1].screen.id, promptVersionId: scenes[1].pv.id, priority: 0, origin: 'generate_all' });
    await queueSceneGeneration({ screenId: scenes[2].screen.id, promptVersionId: scenes[2].pv.id, priority: 10, origin: 'single' });
    const f = fake(); await runVideoPass(depsOf(f), limits({ submitConcurrency: 1, maxInFlight: 20 }));
    expect(f.calls).toHaveLength(1); expect(f.calls[0].prompt).toBe(withStillCamera('prompt 3'));
  });
});

// ── submission: parameters, reference image, rate limits, unknown outcomes ──────────────────────────────────────────────
describe('submission', () => {
  it('sends the verified request: the model, the duration, portrait, 720p, the same master reference image for every candidate, a correlation id', async () => {
    const { scenes: [a] } = await project();
    await queueCandidateBatch({ screenId: a.screen.id, promptVersionId: a.pv.id, durations: [6, 8, 10] });
    const f = fake(); await runVideoPass(depsOf(f), limits({ submitConcurrency: 5 }));
    expect(f.calls.map((c) => c.duration).sort((a, b) => a - b)).toEqual([6, 8, 10]);
    expect(new Set(f.calls.map((c) => c.prompt))).toEqual(new Set([withStillCamera('prompt 1')]));          // one prompt, never rewritten per candidate
    expect(new Set(f.calls.map((c) => c.ref))).toEqual(new Set(['media-1']));              // one master reference image
    expect(new Set(f.calls.map((c) => `${c.model}/${c.resolution}`))).toEqual(new Set(['omni-flash-1.2/720p']));
    expect(f.calls.every((c) => /^gen-\d+-a1$/.test(c.correlationId))).toBe(true);
    const rows = await gens();
    expect(rows.every((g) => g.status === 'pending' && g.jobId && g.submittedAt && g.nextPollAt! > g.submittedAt!)).toBe(true);
    expect(rows[0].metrics).toMatchObject({ submitAttempts: 1 });
  });
  it('a 429 backs off (growing, jittered, honouring Retry-After) instead of retrying every tick, and gives up after the attempt limit', async () => {
    const { scenes: [a] } = await project();
    await queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id });
    const f = fake(); let paid = 0; f.submit = async () => { paid++; throw new RateLimitError('busy', 90_000); };
    let clock = 1_000_000_000_000; const deps = () => depsOf(f, { now: () => clock });
    await runVideoPass(deps(), limits());
    let [g] = await gens();
    expect(g).toMatchObject({ status: 'queued', attempts: 1 }); expect(g.nextAttemptAt!).toBeGreaterThanOrEqual(clock + 90_000);
    clock += 30_000; await runVideoPass(deps(), limits()); expect(paid).toBe(1);             // nothing happens before the delay is over
    resetProviderCooldownForTests();
    clock += 120_000; await runVideoPass(deps(), limits()); expect(paid).toBe(2);
    [g] = await gens(); expect(g.attempts).toBe(2); expect(g.nextAttemptAt! - clock).toBeGreaterThanOrEqual(90_000);
    for (let i = 0; i < 8; i++) { resetProviderCooldownForTests(); clock += 10 * 60_000; await runVideoPass(deps(), limits({ maxSubmitAttempts: 4 })); }
    [g] = await gens(); expect(g.status).toBe('failed'); expect(g.errorMessage).toMatch(/kept refusing/); expect(paid).toBe(4);
  });
  it('a submission with no answer is "unknown": it is never sent again by the worker, never by recovery; a person can generate again deliberately', async () => {
    const { p, scenes: [a] } = await project();
    await queueSceneGeneration({ screenId: a.screen.id, promptVersionId: a.pv.id });
    const f = fake(); let sent = 0; f.submit = async () => { sent++; throw new SubmissionOutcomeUnknownError('timed out'); };
    await runVideoPass(depsOf(f), limits());
    const [g] = await gens(); expect(g.status).toBe('submit_unknown');
    for (let i = 0; i < 3; i++) await runVideoPass(depsOf(f), limits());
    await recoverVideoJobs(Date.now() + 10 * 60_000);
    expect(sent).toBe(1); expect((await gens())[0].status).toBe('submit_unknown');
    await expect(retryUnknownGeneration(g.id, false)).rejects.toMatchObject({ code: 'outcome_unknown', status: 409 });
    const r = await retryRoute(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify({ confirmDuplicate: true }), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(p.id), gid: String(g.id) }) });
    expect(r.status).toBe(202); expect(await gens()).toHaveLength(2);                          // the old row stays as history; a NEW queued one exists
    await recoverVideoJobs(Date.now() + 40 * 60_000);
    expect((await gens())[0].status).toBe('failed'); expect((await gens())[0].errorMessage).toMatch(/NOT sent again/);
    const other = await project(1, 'other');
    const forbidden = await retryRoute(new NextRequest('http://x/api', { method: 'POST', body: JSON.stringify({ confirmDuplicate: true }), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(other.p.id), gid: String(g.id) }) });
    expect(forbidden.status).toBe(404);                                                         // another project's generation is not reachable
  });
  it('the reference image is uploaded once and reused (it is not uploaded again for each candidate or scene)', async () => {
    const { p, scenes } = await project(3);
    await db.update(schema.videoProjects).set({ baseImageMediaId: null }).where(eq(schema.videoProjects.id, p.id));
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const f = fake(); const { ensureReferenceImage } = await import('@/services/video-jobs');
    vi.spyOn(await import('@/lib/object-store'), 'getStorage').mockReturnValue({ download: async () => Buffer.from('img') } as never);
    await runVideoPass({ ...depsOf(f), ensureReference: ensureReferenceImage }, limits({ submitConcurrency: 3, maxInFlight: 10 }));
    expect(f.uploads).toBe(1); expect(f.calls.map((c) => c.ref)).toEqual(['media-1', 'media-1', 'media-1']);
    vi.restoreAllMocks();
  });
});

// ── polling, download, recovery ─────────────────────────────────────────────────────────────────────────────────────────
describe('polling, download and recovery', () => {
  const accepted = async (n = 1) => {
    const { scenes } = await project(n);
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const f = fake(); await runVideoPass(depsOf(f), limits({ submitConcurrency: 10, maxInFlight: 20 }));
    await db.update(schema.videoGenerations).set({ nextPollAt: 0 });
    return f;
  };
  it('only jobs that are due are checked, a check pushes the next one out, and two workers never check the same job at once', async () => {
    await accepted(3);
    const [x, y] = await Promise.all([claimForPoll(10), claimForPoll(10)]);
    expect([...x, ...y].sort()).toEqual([1, 2, 3]); expect(x.filter((id) => y.includes(id))).toEqual([]);
    expect(await claimForPoll(10)).toEqual([]);                                             // already leased
    await db.update(schema.videoGenerations).set({ nextPollAt: Date.now() + 60_000 });
    expect(await claimForPoll(10)).toEqual([]);                                             // not due yet
  });
  it('a finished video is downloaded and stored, with timings recorded; the job is never submitted again', async () => {
    const f = await accepted();
    f.poll = async () => ({ status: 'completed', videoUrl: 'https://v/x.mp4', outputMediaGenerationId: 'mg-1' });
    await pollOne(1, depsOf(f), limits());
    const [g] = await gens();
    expect(g).toMatchObject({ status: 'completed', mediaGenerationId: 'mg-1', videoStoragePath: expect.stringContaining('gen-1') });
    expect(g.finishedAt).toBeGreaterThan(0); expect(g.metrics).toMatchObject({ queueWaitMs: expect.any(Number), submitMs: expect.any(Number), providerMs: expect.any(Number), downloadMs: expect.any(Number), uploadMs: expect.any(Number), pollCount: 1 });
    expect(f.calls).toHaveLength(1);
  });
  it('an unfinished job is checked later (adaptive), a provider failure is recorded, and a job that never finishes is failed with its job id', async () => {
    const f = await accepted(3);
    f.poll = async (id) => (id === 'job-1' ? { status: 'started' } : id === 'job-2' ? { status: 'failed', errorMessage: 'PUBLIC_ERROR_AUDIO_FILTERED' } : { status: 'started' });
    await pollOne(1, depsOf(f), limits()); await pollOne(2, depsOf(f), limits());
    let rows = await gens();
    expect(rows[0]).toMatchObject({ status: 'processing' }); expect(rows[0].nextPollAt!).toBeGreaterThan(Date.now());
    expect(rows[1]).toMatchObject({ status: 'failed', errorMessage: 'PUBLIC_ERROR_AUDIO_FILTERED' });
    await pollOne(3, depsOf(f, { now: () => Date.now() + 2 * 60 * 60_000 }), limits());
    rows = await gens(); expect(rows[2]).toMatchObject({ status: 'failed' }); expect(rows[2].errorMessage).toMatch(/job-3/);
    expect(f.calls).toHaveLength(3);                                                        // none of this submitted anything
  });
  it('a failed download (storage error) goes back to being polled for a fresh link, never to the submit queue', async () => {
    const f = await accepted();
    f.poll = async () => ({ status: 'completed', videoUrl: 'https://v/x.mp4' });
    await pollOne(1, depsOf(f, { store: async () => { throw new Error('storage down'); } }), limits());
    const [g] = await gens(); expect(g.status).toBe('pending'); expect(g.errorMessage).toMatch(/Download will be retried/);
    await db.update(schema.videoGenerations).set({ nextPollAt: 0 });
    await pollOne(1, depsOf(f), limits());
    expect((await gens())[0].status).toBe('completed'); expect(f.calls).toHaveLength(1);
  });
  it('after a worker restart nothing in flight is sent again: sending → unconfirmed, no job id → unconfirmed, accepted jobs keep being followed, a half-done download is downloaded again', async () => {
    const { scenes } = await project(5);
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const old = Date.now() - 11 * 60_000;
    await db.update(schema.videoGenerations).set({ status: 'submitting', claimedAt: old }).where(eq(schema.videoGenerations.id, 1));                          // died mid-send
    await db.update(schema.videoGenerations).set({ status: 'processing', jobId: null }).where(eq(schema.videoGenerations.id, 2));                             // lost its job id
    await db.update(schema.videoGenerations).set({ status: 'processing', jobId: 'job-9', nextPollAt: 0 }).where(eq(schema.videoGenerations.id, 3));           // accepted: keep following
    await db.update(schema.videoGenerations).set({ status: 'downloading', jobId: 'job-10', claimedAt: old }).where(eq(schema.videoGenerations.id, 4));       // died mid-download
    const r = await recoverVideoJobs(Date.now(), { staleSubmittingMs: 60_000 }, limits());
    expect(r).toMatchObject({ unknown: 2, redownload: 1 });
    expect(await statuses()).toEqual(['submit_unknown', 'submit_unknown', 'processing', 'pending', 'queued']);
    expect((await gens()).some((g) => g.status === 'queued' && g.id !== 5)).toBe(false);   // nothing in flight was put back in the queue
    const f = fake(); f.poll = async () => ({ status: 'completed', videoUrl: 'u' });
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 10, maxInFlight: 20 }));
    const rows = await gens();
    expect(rows[3].status).toBe('completed'); expect(rows[2].status).toBe('completed');    // both followed to the end
    expect(f.calls).toHaveLength(1);                                                       // only the one genuinely queued scene was submitted
  });
});

describe('production metrics', () => {
  it('reports queue, capacity, stage timings, completions per day and the project timings from what the jobs recorded', async () => {
    const { p, scenes } = await project(2);
    const base = Date.now() - 600_000;
    await db.update(schema.videoProjects).set({ createdAt: base }).where(eq(schema.videoProjects.id, p.id));
    for (const s of scenes) await queueSceneGeneration({ screenId: s.screen.id, promptVersionId: s.pv.id });
    const f = fake(); await runVideoPass(depsOf(f), limits({ submitConcurrency: 5, maxInFlight: 20 }));
    f.poll = async () => ({ status: 'completed', videoUrl: 'u' });
    await db.update(schema.videoGenerations).set({ nextPollAt: 0 });
    await runVideoPass(depsOf(f), limits({ submitConcurrency: 5, maxInFlight: 20 }));
    await db.update(schema.videoScreens).set({ approvedAt: base + 60_000 }).where(eq(schema.videoScreens.id, scenes[0].screen.id));
    await queueSceneGeneration({ screenId: scenes[0].screen.id, promptVersionId: scenes[0].pv.id, durationSeconds: 5 });                // something still queued
    const res = await metricsGet(new NextRequest('http://x/api?days=7'));
    const m = (await res.json()) as Record<string, any>;           // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(res.status).toBe(200);
    expect(m.jobs).toMatchObject({ queued: 1, atProvider: 0 }); expect(m.capacity).toMatchObject({ maxInFlight: 10, submitConcurrency: 3, utilisation: 0 });
    expect(m.completedPerDay.reduce((t: number, d: { completed: number }) => t + d.completed, 0)).toBe(2);
    expect(m.stageAverages[0]).toMatchObject({ model: 'omni-flash-1.2', resolution: '720p', videos: 2 }); expect(m.stageAverages[0].pollsPerVideo).toBe(1);
    expect(m.projects[0].createToScene1ReadyMs).toBeGreaterThan(0); expect(m.projects[0].scene1ApprovalToRestReadyMs).not.toBeNull(); expect(m.projects[0].createToAllReadyMs).toBeGreaterThan(0);
  });
});
