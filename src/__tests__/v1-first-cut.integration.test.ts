/**
 * The V1 flow end to end at the data level: first cut without per-scene approval, selection, revision, final approval, export, retry, notices.
 * In-memory Postgres from the real migrations; the provider, storage and FFmpeg are fakes. Nothing here proves real provider behaviour.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ put: async () => undefined, download: async () => Buffer.from('x') }) }));

import { applyChanges, applySweep, approveCut, maybeFirstCut, onTakeCompleted, selectTake, settleExports, v1Sweep } from '@/services/first-cut';
import { approveScene, evaluateApprovalGate, maybeAutoCompile } from '@/services/production-pipeline';
import { removeAllBroll } from '@/lib/overlays/service';
import { claimUpscalesForSubmit } from '@/services/upscale-jobs';
import { processPendingCompilation, type CompileDeps } from '@/worker/compilation';

const USER = '00000000-0000-4000-8000-0000000000e1';
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => { await pg.exec('truncate notifications, generation_upscales, compilation_scene_selections, video_compilations, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

const joins: string[][] = [];
const compile = () => processPendingCompilation({ deps: { provider: { concatenateVideos: async (p: { mediaGenerationIds: string[]; outputPath: string }) => { joins.push(p.mediaGenerationIds); (await import('node:fs')).writeFileSync(p.outputPath, 'v'); return { bytes: 1 }; } }, download: async () => Buffer.from('x'), now: Date.now } as unknown as CompileDeps });

async function project(scenes = 3) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', originalScript: 's', workflow: 'v1', productionStartedAt: now, createdAt: now, updatedAt: now } as never).returning();
  const out: Array<{ id: number; pv: number }> = [];
  for (let i = 1; i <= scenes; i++) {
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: 'l', position: i, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'p', source: 'claude', createdAt: now }).returning();
    out.push({ id: s.id, pv: pv.id });
  }
  return { id: p.id, scenes: out };
}
async function take(scene: { id: number; pv: number }, tag: string, status = 'completed') {
  const now = Date.now();
  const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: scene.id, promptVersionId: scene.pv, status, mediaGenerationId: tag, videoStoragePath: `${tag}.mp4`, durationSeconds: 8, createdAt: now, updatedAt: now } as never).returning();
  if (status === 'completed') await onTakeCompleted(g.id);
  return g.id;
}
const cuts = () => db.select().from(schema.videoCompilations).orderBy(schema.videoCompilations.id);
const screens = () => db.select().from(schema.videoScreens).orderBy(schema.videoScreens.position);
const notices = async () => (await db.select().from(schema.notifications).orderBy(schema.notifications.id)).map((n) => n.type);

/** Scene 1 approved by a person, scenes 2 and 3 finished by the machine, first cut compiled. */
async function firstCut() {
  const p = await project();
  const a = await take(p.scenes[0], 'a1');
  expect((await screens())[0].selectedGenerationId).toBeNull();            // Scene 1 is never chosen for the person
  await approveScene(p.id, p.scenes[0].id, a);
  await take(p.scenes[1], 'b1'); await take(p.scenes[2], 'c1');
  await maybeFirstCut(p.id);
  await compile();
  return { ...p, a };
}

describe('first cut', () => {
  it('is made once from finished takes, without approving the other scenes, and announced', async () => {
    joins.length = 0;
    const p = await firstCut();
    await Promise.all([maybeFirstCut(p.id), maybeFirstCut(p.id), v1Sweep()]);
    expect((await cuts()).map((c) => [c.kind, c.status])).toEqual([['first_cut', 'completed']]);
    expect(joins).toEqual([['a1', 'b1', 'c1']]);
    expect((await screens()).slice(1).every((s) => s.approvedGenerationId === null && s.selectedGenerationId !== null)).toBe(true);
    expect(await db.select().from(schema.generationUpscales)).toEqual([]);                      // nothing is upscaled before approval
    expect(await notices()).toEqual(['first_cut_ready']);
    expect(await evaluateApprovalGate(p.id)).toMatchObject({ open: false, upscalesQueued: 0 });  // the earlier gate does not apply
    expect(await maybeAutoCompile(p.id)).toMatchObject({ queued: false, reason: 'v1_flow' });
  });
  it('waits while any scene has no finished take', async () => {
    const p = await project();
    await take(p.scenes[1], 'b1'); await take(p.scenes[2], 'c', 'failed');
    expect(await maybeFirstCut(p.id)).toMatchObject({ queued: false, reason: 'scene_videos' });
    expect(await cuts()).toEqual([]);
  });
});

describe('changes', () => {
  it('a newer take never replaces the selection; choosing it makes the cut stale and one revision, however often apply is pressed', async () => {
    const p = await firstCut();
    const b2 = await take(p.scenes[1], 'b2');
    expect((await screens())[1].selectedGenerationId).not.toBe(b2);
    expect(await notices()).toContain('take_ready');
    expect(await applyChanges(p.id)).toMatchObject({ created: false });                          // nothing changed yet
    await selectTake(p.id, p.scenes[1].id, b2);
    expect((await cuts())[0].staleAt).not.toBeNull();
    const rs = await Promise.all([applyChanges(p.id), applyChanges(p.id)]);
    expect(new Set(rs.map((r) => r.compilationId)).size).toBe(1);
    joins.length = 0; await compile();
    expect(joins).toEqual([['a1', 'b2', 'c1']]);
    expect(await applyChanges(p.id)).toMatchObject({ created: false });
    expect((await cuts()).map((c) => [c.kind, c.status])).toEqual([['first_cut', 'completed'], ['revision', 'completed']]);   // the earlier video is kept
  });
});

describe('apply changes while work is still running', () => {
  it('is remembered and done once the needed scene finishes, one video however often pressed', async () => {
    const p = await firstCut();
    const now = Date.now();
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: 4, dialogue: 'new', position: 4, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'p', source: 'claude', createdAt: now }).returning();
    await expect(applyChanges(p.id)).rejects.toMatchObject({ code: 'scene_videos' });          // nothing is being made for it
    const running = await take({ id: s.id, pv: pv.id }, 'd1', 'processing');
    expect(await applyChanges(p.id)).toMatchObject({ waiting: true, waitingForScenes: [4], compilationId: null });
    await applyChanges(p.id); await applySweep();
    expect(await cuts()).toHaveLength(1);
    await db.update(schema.videoGenerations).set({ status: 'completed' }).where(eq(schema.videoGenerations.id, running));
    await onTakeCompleted(running);
    await applySweep(); await applySweep();
    expect((await cuts()).map((c) => c.kind)).toEqual(['first_cut', 'revision']);
    expect((await db.select().from(schema.videoProjects))[0].applyRequestedAt).toBeNull();
  });
  it('waits for a video still being assembled, and gives up with a notice when a needed scene fails', async () => {
    const p = await firstCut();
    await selectTake(p.id, p.scenes[1].id, await take(p.scenes[1], 'b2'));
    expect(await applyChanges(p.id)).toMatchObject({ created: true });
    await selectTake(p.id, p.scenes[2].id, await take(p.scenes[2], 'c2'));
    expect(await applyChanges(p.id)).toMatchObject({ waiting: true });
    await compile(); await applySweep();
    expect((await cuts()).filter((c) => c.kind === 'revision')).toHaveLength(2);
    const now = Date.now();
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: 4, dialogue: 'new', position: 4, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'p', source: 'claude', createdAt: now }).returning();
    const g = await take({ id: s.id, pv: pv.id }, 'd', 'processing');
    await applyChanges(p.id);
    await db.update(schema.videoGenerations).set({ status: 'failed' }).where(eq(schema.videoGenerations.id, g));
    await applySweep();
    expect((await db.select().from(schema.videoProjects))[0].applyRequestedAt).toBeNull();
    expect(await notices()).toContain('cut_failed');
  });
});

describe('final approval and export (the approved file itself)', () => {
  it('records the approval and offers that exact file, with no upscale, no second video and nothing recompiled, however often it is asked', async () => {
    delete process.env.EXPORT_STRATEGY;
    const p = await firstCut();
    const [cut] = await cuts();
    joins.length = 0;
    const rs = await Promise.all([approveCut(p.id, cut.id, USER), approveCut(p.id, cut.id, USER)]);
    expect(rs).toEqual([{ exportId: cut.id, status: 'ready' }, { exportId: cut.id, status: 'ready' }]);
    const after = await cuts();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ approvedBy: USER, outputStoragePath: cut.outputStoragePath, status: 'completed' });
    expect(await db.select().from(schema.generationUpscales)).toEqual([]);
    await compile();
    expect(joins).toEqual([]);
    expect((await notices()).filter((n) => n === 'export_ready')).toHaveLength(1);
  });
  it('an approved video stays exportable and unchanged after later edits; an unapproved outdated one cannot be approved', async () => {
    const p = await firstCut();
    const [cut] = await cuts();
    await approveCut(p.id, cut.id, USER);
    const approvedAt = (await cuts())[0].approvedAt;
    await selectTake(p.id, p.scenes[2].id, await take(p.scenes[2], 'c2'));
    const r = await applyChanges(p.id);
    expect(await approveCut(p.id, cut.id, USER)).toEqual({ exportId: cut.id, status: 'ready' });
    expect((await cuts())[0]).toMatchObject({ approvedAt, outputStoragePath: cut.outputStoragePath });
    await expect(approveCut(p.id, r.compilationId!, USER)).rejects.toMatchObject({ code: 'not_finished' });
  });
});

// The later 1080p option, kept behind its setting and not enabled anywhere.
describe('upscale-takes export (not enabled)', () => {
  beforeEach(() => { process.env.EXPORT_STRATEGY = 'upscale-takes'; });
  afterAll(() => { delete process.env.EXPORT_STRATEGY; });
  it('records the approval, upscales only the approved takes, joins them in order, and repeats nothing', async () => {
    const p = await firstCut();
    const [cut] = await cuts();
    const [x, y] = await Promise.all([approveCut(p.id, cut.id, USER), approveCut(p.id, cut.id, USER)]);
    expect(x.exportId).toBe(y.exportId);
    expect((await cuts())[0].approvedBy).toBe(USER);
    expect(await db.select().from(schema.generationUpscales)).toHaveLength(3);
    expect(await claimUpscalesForSubmit(10)).toHaveLength(3);                                   // claimable without the old every-scene gate
    joins.length = 0; await compile();
    expect(joins).toEqual([]);                                                                   // waits for the upscales
    await db.update(schema.generationUpscales).set({ status: 'completed', mediaGenerationId: 'up', storagePath: 'up.mp4' });
    expect((await settleExports()).ready).toEqual([x.exportId]);
    await compile();
    expect(joins).toEqual([['up', 'up', 'up']]);
    expect((await cuts()).find((c) => c.id === x.exportId)).toMatchObject({ status: 'completed', kind: 'export', sourceResolution: '1080p' });
    expect(await notices()).toContain('export_ready');
  });
  it('a failed export is retried without remaking the video or redoing finished upscales', async () => {
    const p = await firstCut();
    const [cut] = await cuts();
    const e = await approveCut(p.id, cut.id, USER);
    const ups = await db.select().from(schema.generationUpscales).orderBy(schema.generationUpscales.id);
    await db.update(schema.generationUpscales).set({ status: 'completed', mediaGenerationId: 'up', storagePath: 'up.mp4' }).where(eq(schema.generationUpscales.id, ups[0].id));
    await db.update(schema.generationUpscales).set({ status: 'failed' }).where(eq(schema.generationUpscales.id, ups[1].id));
    await settleExports();
    expect((await cuts()).find((c) => c.id === e.exportId)?.status).toBe('failed');
    expect(await approveCut(p.id, cut.id, USER)).toMatchObject({ exportId: e.exportId, status: 'pending' });
    const after = await db.select().from(schema.generationUpscales);
    expect(after.filter((u) => u.videoGenerationId === ups[0].videoGenerationId)).toHaveLength(1);
    expect(after.filter((u) => u.videoGenerationId === ups[1].videoGenerationId).map((u) => u.status).sort()).toEqual(['failed', 'queued']);
    expect((await cuts()).filter((c) => c.kind === 'first_cut')).toHaveLength(1);
  });
  it('refuses a stale or unfinished video', async () => {
    const p = await firstCut();
    const [cut] = await cuts();
    await selectTake(p.id, p.scenes[2].id, await take(p.scenes[2], 'c2'));
    await expect(approveCut(p.id, cut.id, USER)).rejects.toMatchObject({ code: 'stale' });
    const r = await applyChanges(p.id);
    await expect(approveCut(p.id, r.compilationId!, USER)).rejects.toMatchObject({ code: 'not_finished' });
  });
  it('approving a different take also puts it in the video', async () => {
    const p = await firstCut();
    const b2 = await take(p.scenes[1], 'b2');
    await approveScene(p.id, p.scenes[1].id, b2);
    expect((await screens())[1]).toMatchObject({ approvedGenerationId: b2, selectedGenerationId: b2 });
    expect((await cuts())[0].staleAt).not.toBeNull();
  });
  it('an export does not block further edits', async () => {
    const p = await firstCut();
    const [cut] = await cuts();
    await approveCut(p.id, cut.id, USER);
    await selectTake(p.id, p.scenes[2].id, await take(p.scenes[2], 'c2'));
    expect(await applyChanges(p.id)).toMatchObject({ created: true });
  });
});

describe('B-roll never holds the video back', () => {
  const OLD = 60 * 60_000;
  const overlay = async (p: { id: number; scenes: Array<{ id: number }> }, status: string, age = 0, scene = 0) => {
    const at = Date.now() - age;
    const [clip] = await db.insert(schema.brollClips).values({ userId: USER, title: 'c', storagePath: `k/${Math.random()}`, durationSeconds: 5, processingStatus: 'completed', reviewStatus: 'unreviewed', createdAt: at, updatedAt: at } as never).returning();
    return (await db.insert(schema.videoOverlays).values({ videoProjectId: p.id, kind: 'generic', anchorScreenId: p.scenes[scene].id, startOffsetMs: 0, durationMs: 2000, brollClipId: clip.id, status, assetStoragePath: status === 'ready' ? 'a.mp4' : null, assetWidth: 720, assetHeight: 1280, assetDurationMs: 5000, createdBy: USER, createdAt: at, updatedAt: at } as never).returning())[0];
  };
  const left = async () => (await db.select().from(schema.videoOverlays)).map((o) => o.id);
  const ready = async () => {
    const p = await project();
    await approveScene(p.id, p.scenes[0].id, await take(p.scenes[0], 'a1'));
    await take(p.scenes[1], 'b1'); await take(p.scenes[2], 'c1');
    return p;
  };
  beforeEach(async () => { vi.stubEnv('BROLL_OVERLAYS_ENABLED', 'true'); await pg.exec('truncate broll_recommendations, video_overlays, broll_clips restart identity cascade'); });
  afterAll(() => vi.unstubAllEnvs());

  it('makes the first cut without a clip that failed or never got ready, and says so', async () => {
    const p = await ready();
    const good = await overlay(p, 'ready');
    const bad = await overlay(p, 'failed', 0, 1);
    await db.insert(schema.brollRecommendations).values({ videoProjectId: p.id, videoScreenId: p.scenes[1].id, kind: 'generic', assetRef: 'x', startOffsetMs: 0, durationMs: 2000, status: 'applied', overlayId: bad.id, createdAt: 1, updatedAt: 1 });
    await overlay(p, 'preparing', OLD, 2);
    expect(await maybeFirstCut(p.id)).toMatchObject({ queued: true });
    expect(await left()).toEqual([good.id]);
    expect(await notices()).toContain('broll_failed');
  });
  it('waits for a clip that is being prepared now', async () => {
    const p = await ready();
    await overlay(p, 'preparing');
    expect(await maybeFirstCut(p.id)).toMatchObject({ queued: false, reason: 'broll_blocked' });
    expect(await left()).toHaveLength(1);
  });
  it('does not wait for a character video that stopped moving', async () => {
    const p = await ready();
    const rec = (at: number) => db.insert(schema.brollRecommendations).values({ videoProjectId: p.id, videoScreenId: p.scenes[1].id, kind: 'character', assetRef: 'x', startOffsetMs: 0, durationMs: 2000, status: 'generating', createdAt: at, updatedAt: at });
    await rec(Date.now());
    expect(await maybeFirstCut(p.id)).toMatchObject({ queued: false, reason: 'broll' });
    await db.update(schema.brollRecommendations).set({ updatedAt: Date.now() - OLD });
    expect(await maybeFirstCut(p.id)).toMatchObject({ queued: true });
  });
  it('removes all B-roll, does not pay for character videos not sent yet, and makes a video of the scenes alone', async () => {
    const p = await ready();
    const a = await overlay(p, 'ready'); await overlay(p, 'ready', 0, 1);
    await maybeFirstCut(p.id);
    await db.update(schema.videoCompilations).set({ status: 'completed', outputStoragePath: 'v.mp4' });
    const now = Date.now();
    await db.insert(schema.brollRecommendations).values({ videoProjectId: p.id, videoScreenId: p.scenes[0].id, kind: 'generic', assetRef: 'x', startOffsetMs: 0, durationMs: 2000, status: 'applied', overlayId: a.id, createdAt: now, updatedAt: now });
    const [rec] = await db.insert(schema.brollRecommendations).values({ videoProjectId: p.id, videoScreenId: p.scenes[2].id, kind: 'character', assetRef: 'x', startOffsetMs: 0, durationMs: 2000, status: 'generating', identityStatus: 'queued', createdAt: now, updatedAt: now }).returning();
    await db.insert(schema.characterBrollTakes).values({ recommendationId: rec.id, takeNumber: 1, durationSeconds: 4, status: 'queued', createdAt: now, updatedAt: now });
    expect(await removeAllBroll(p.id)).toEqual({ removed: 2 });
    expect((await db.select().from(schema.characterBrollTakes)).map((t) => t.status)).toEqual(['failed']);
    const applied = await applyChanges(p.id);
    expect(applied).toMatchObject({ created: true });
    expect(await left()).toEqual([]);
    expect((await db.select().from(schema.videoCompilationOverlays)).filter((o) => o.compilationId === applied.compilationId)).toEqual([]);
  });
  it('works before any first cut exists, and the automatic one is not made twice', async () => {
    const p = await ready();
    await overlay(p, 'failed');
    await removeAllBroll(p.id);
    expect(await applyChanges(p.id)).toMatchObject({ created: true });
    await maybeFirstCut(p.id);
    expect(await cuts()).toHaveLength(1);
  });
});
