/** Scene production and B-roll on an in-memory Postgres. The model, provider, storage and identity replacement are fakes: nothing proves real behaviour. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, answers: [] as string[], calls: [] as string[] }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/services/anthropic', () => ({ callClaude: async (_p: number, message: string) => { holder.calls.push(message); return holder.answers.shift() ?? 'A prompt.'; }, encodeImageFromStorage: async () => ({}), loadConversation: async () => [], saveConversation: async () => {} }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ put: async () => undefined, download: async () => Buffer.from('x'), signedReadUrl: async () => 'u' }) }));

import { parsePlan, planRemaining, prepareRemaining, queueScene1, runScene1Candidates, scene1Durations, onTakeFailed, MAX_TAKE_ATTEMPTS } from '@/services/scene-production';
import { approveScene, startProductionOnce } from '@/services/production-pipeline';
import { setBrollRecommender } from '@/lib/broll-v1/skill';
import { setIdentityReplacer } from '@/lib/broll-v1/identity';
import { maybeFirstCut } from '@/services/first-cut';
import { applyRecommendation, moreTakes, recommendBroll, runCharacterTakePass, selectCharacterTake, type BrollDeps } from '@/services/broll-v1';

const USER = '00000000-0000-4000-8000-0000000000e1';
const SCRIPT = 'One two three. Four five six. Seven eight nine.';
let pg: PGlite; let db: PgliteDatabase<typeof schema>; let tmp: string;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v1sb-')); }, 120_000);
afterAll(async () => { await pg.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(async () => { holder.answers = []; holder.calls = []; await pg.exec('truncate notifications, character_broll_takes, broll_recommendations, video_overlays, character_broll_items, studio_assets, studio_packs, broll_clips, generation_batches, prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

async function project() {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', baseImageMediaId: 'm', originalScript: SCRIPT, skillVersion: 'v3', workflow: 'v1', breakdownApprovedAt: now, createdAt: now, updatedAt: now } as never).returning();
  const screens = [];
  for (const [i, d] of ['One two three.', 'Four five six.', 'Seven eight nine.'].entries()) screens.push((await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i + 1, dialogue: d, position: i + 1, durationSeconds: 6, createdAt: now, updatedAt: now }).returning())[0]);
  return { p, screens };
}
const gens = () => db.select().from(schema.videoGenerations).orderBy(schema.videoGenerations.id);
const plan = (scenes: Array<[string, number]>) => JSON.stringify({ scenes: scenes.map(([dialogue, durationSeconds]) => ({ dialogue, durationSeconds, prompt: `prompt for ${dialogue}` })) });
async function approveScene1(p: { id: number }, screenId: number) {
  await runScene1Candidates(p.id);
  const [g] = await gens();
  await db.update(schema.videoGenerations).set({ status: 'completed', videoStoragePath: 'a.mp4' }).where(eq(schema.videoGenerations.id, g.id));
  await approveScene(p.id, screenId, g.id);
  await startProductionOnce(p.id, USER);
}

describe('scene production', () => {
  it('three Scene 1 durations come from the skill lengths around its recommendation', () => {
    expect([scene1Durations(6), scene1Durations(4), scene1Durations(10), scene1Durations(null)]).toEqual([[4, 6, 8], [4, 6, 8], [6, 8, 10], [6, 8, 10]]);
  });
  it('queues three independent Scene 1 takes once, selects none, and does not repeat them', async () => {
    const { p } = await project();
    expect([await queueScene1(p.id), await queueScene1(p.id)]).toEqual([true, false]);
    await runScene1Candidates(p.id); await runScene1Candidates(p.id);
    expect((await gens()).map((g) => [g.status, g.durationSeconds])).toEqual([['queued', 4], ['queued', 6], ['queued', 8]]);
    expect(holder.calls).toHaveLength(1);
    expect((await db.select().from(schema.videoScreens)).every((s) => !s.selectedGenerationId && !s.approvedGenerationId)).toBe(true);
  });
  it('after approval, one model call plans and queues every remaining scene, keeping Scene 1', async () => {
    const { p, screens } = await project();
    await approveScene1(p, screens[0].id);
    expect((await db.select().from(schema.promptGenerationTasks)).map((t) => t.taskType)).toContain('plan_remaining');
    holder.calls = []; holder.answers = [plan([['Four five six.', 4], ['Seven eight', 4], ['nine.', 4]])];
    expect(await planRemaining(p.id)).toEqual({ scenes: 3, queued: 3 });
    expect(await planRemaining(p.id)).toEqual({ scenes: 3, queued: 0 });
    expect(holder.calls).toHaveLength(1);
    const all = (await db.select().from(schema.videoScreens).orderBy(schema.videoScreens.position));
    expect(all.map((s) => s.dialogue)).toEqual(['One two three.', 'Four five six.', 'Seven eight', 'nine.']);
  });
  const analysed = (id: number) => db.update(schema.videoProjects).set({ analysis: { version: 1, scenes: ['One two three.', 'Four five six.', 'Seven eight nine.'].map((dialogue, i) => ({ screenNumber: i + 1, dialogue, durationSeconds: 6 })), possibleTypos: [] } }).where(eq(schema.videoProjects.id, id));
  const sceneRows = async (id: number) => (await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, id)).orderBy(schema.videoScreens.position)).filter((s) => s.screenNumber > 0).map((s) => [s.dialogue, s.durationSeconds]);

  it('plans and chooses B-roll while Scene 1 is reviewed, changing nothing, and uses both at approval without asking again', async () => {
    const { p, screens } = await project();
    await analysed(p.id);
    let asked = 0;
    setBrollRecommender({ recommend: async () => { asked++; return []; } });
    try {
      await runScene1Candidates(p.id);
      const before = await sceneRows(p.id);
      holder.calls = []; holder.answers = [plan([['Four five six. Seven', 4], ['eight nine.', 8]])];
      expect(await prepareRemaining(p.id)).toEqual({ prepared: true });
      expect([await sceneRows(p.id), (await gens()).length, asked, holder.calls.length]).toEqual([before, 3, 1, 1]);
      await approveScene1(p, screens[0].id);
      expect(await planRemaining(p.id)).toEqual({ scenes: 2, queued: 2 });
      await recommendBroll(p.id, USER);
      expect([holder.calls.length, asked]).toEqual([1, 1]);
      expect(await sceneRows(p.id)).toEqual([['One two three.', 6], ['Four five six. Seven', 4], ['eight nine.', 8]]);
    } finally { setBrollRecommender(null); }
  });
  it('a script with labels nobody says (Hook -, Sub -) can be planned', async () => {
    const { p, screens } = await project();
    await analysed(p.id);
    await db.update(schema.videoProjects).set({ originalScript: 'Hook - One two three.\nSub - Four five six.\nSeven eight nine.' }).where(eq(schema.videoProjects.id, p.id));
    await approveScene1(p, screens[0].id);
    holder.calls = []; holder.answers = [plan([['Four five six.', 4], ['Seven eight nine.', 4]])];
    expect(await planRemaining(p.id)).toEqual({ scenes: 2, queued: 2 });
    expect(holder.calls[0]).not.toContain('Hook -');
  });
  it('an approval while the plan is still being written waits for it instead of paying twice', async () => {
    const { p, screens } = await project();
    await runScene1Candidates(p.id);
    holder.calls = []; holder.answers = [plan([['Four five six.', 4], ['Seven eight nine.', 4]])];
    const ahead = prepareRemaining(p.id);
    while (!holder.calls.length) await new Promise((r) => setTimeout(r, 1));
    await approveScene1(p, screens[0].id);
    expect(await planRemaining(p.id)).toEqual({ scenes: 2, queued: 2 });
    await ahead;
    expect(holder.calls).toHaveLength(1);
  });
  it('an edited breakdown is planned again and kept: words, split and chosen length, Scene 1 included', async () => {
    const { p, screens } = await project();
    await analysed(p.id);
    await runScene1Candidates(p.id);
    holder.calls = []; holder.answers = [plan([['Four five six.', 4], ['Seven eight nine.', 4]])];
    await prepareRemaining(p.id);
    await db.update(schema.videoScreens).set({ dialogue: 'One two.' }).where(eq(schema.videoScreens.id, screens[0].id));
    await db.update(schema.videoScreens).set({ dialogue: 'Four five ten.' }).where(eq(schema.videoScreens.id, screens[1].id));
    await db.update(schema.videoScreens).set({ durationSeconds: 9 }).where(eq(schema.videoScreens.id, screens[2].id));
    await approveScene1(p, screens[0].id);
    holder.answers = [plan([['Four five ten.', 4], ['Seven eight nine.', 4]])];
    await planRemaining(p.id);
    expect(holder.calls).toHaveLength(2);
    expect(await sceneRows(p.id)).toEqual([['One two.', 6], ['Four five ten.', 4], ['Seven eight nine.', 9]]);
  });
  it('refuses a plan that drops words or uses a length the skill does not have, changing nothing', async () => {
    expect(() => parsePlan(plan([['Four five six.', 6]]), SCRIPT, 'One two three.')).toThrow('word for word');
    expect(() => parsePlan(plan([['Four five six.', 7], ['Seven eight nine.', 6]]), SCRIPT, 'One two three.')).toThrow('does not use');
  });
  it('retries a provider failure up to three attempts, never an input refusal', async () => {
    const { p, screens } = await project();
    await runScene1Candidates(p.id);
    await db.delete(schema.videoGenerations);
    const [pv] = await db.select().from(schema.screenPromptVersions);
    const now = Date.now();
    const fail = (id: number, message: string) => db.update(schema.videoGenerations).set({ status: 'failed', errorMessage: message }).where(eq(schema.videoGenerations.id, id));
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: screens[0].id, promptVersionId: pv.id, status: 'failed', errorMessage: 'internal error', durationSeconds: 6, params: { durationSeconds: 6 }, createdAt: now, updatedAt: now } as never).returning();
    let id = g.id;
    for (let attempt = 2; attempt <= MAX_TAKE_ATTEMPTS; attempt++) {
      const [a, b] = await Promise.all([onTakeFailed(id), onTakeFailed(id)]);
      expect([a.retried, b.retried].filter(Boolean)).toHaveLength(1);
      id = (a.generationId ?? b.generationId)!;
      await fail(id, 'internal error');
    }
    expect(await onTakeFailed(id)).toMatchObject({ retried: false, reason: 'attempts_used' });
    expect(await gens()).toHaveLength(3);
    const [bad] = await db.insert(schema.videoGenerations).values({ videoScreenId: screens[1].id, promptVersionId: pv.id, status: 'failed', errorMessage: 'blocked by safety policy', createdAt: now, updatedAt: now } as never).returning();
    expect(await onTakeFailed(bad.id)).toMatchObject({ retried: false, reason: 'input' });
    expect(p.id).toBeGreaterThan(0);
  });
});

describe('B-roll', () => {
  async function reference() {
    const now = Date.now();
    const [pack] = await db.insert(schema.studioPacks).values({ name: `pack-${now}-${Math.random()}`, createdBy: USER, createdAt: now, updatedAt: now } as never).returning();
    const [asset] = await db.insert(schema.studioAssets).values({ packId: pack.id, storageKey: `k-${pack.id}`, thumbKey: `t-${pack.id}`, originalFilename: 'f', mime: 'image/png', sizeBytes: 1, width: 1, height: 1, sha256: `s-${pack.id}`, createdBy: USER, createdAt: now, updatedAt: now } as never).returning();
    return asset.id;
  }
  const jobs: string[] = [];
  const deps = (over: Partial<BrollDeps> = {}): BrollDeps => ({
    replacer: { name: 'fake', replace: async () => ({ image: Buffer.from('i'), contentType: 'image/png' }) }, now: () => Date.now(), store: async (_p, id) => `take-${id}.mp4`,
    provider: { uploadReferenceImage: async () => ({ mediaGenerationId: 'ref' }), submitGeneration: async (x: { model: string; aspectRatio: string }) => { jobs.push(`${x.model} ${x.aspectRatio}`); return { jobId: `j${jobs.length}` }; }, pollJob: async () => ({ status: 'completed' as const, videoUrl: 'https://x/v' }), downloadVideo: async () => ({ tempPath: path.join(tmp, 'v'), contentType: 'video/mp4' }) } as never, ...over,
  });

  it('the skill places library clips, only suggests character B-roll, and is asked once', async () => {
    const { p } = await project();
    const assetId = await reference();
    let calls = 0;
    setBrollRecommender({ recommend: async () => { calls++; return [{ sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 3000, details: { source: 'skill' } }]; } });
    try {
      expect(await recommendBroll(p.id, USER)).toEqual({ applied: 1, skill: true });
      expect(await recommendBroll(p.id, USER)).toEqual({ applied: 0, skill: true });
      expect(calls).toBe(1);
      const rows = () => db.select().from(schema.brollRecommendations).where(eq(schema.brollRecommendations.videoProjectId, p.id));
      const [suggested] = await rows();
      expect([suggested.status, suggested.identityStatus, suggested.characterItemId]).toEqual(['suggested', null, null]);
      expect(await db.select().from(schema.characterBrollTakes).where(eq(schema.characterBrollTakes.recommendationId, suggested.id))).toHaveLength(0);
      // The person asks for it: the suggestion becomes a real request.
      expect((await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 3000 }, 1)).status).toBe('generating');
      expect((await rows()).map((r) => r.status)).toEqual(['generating']);
    } finally { setBrollRecommender(null); }
  });

  it('a library clip is placed playing from the point the skill chose', async () => {
    const { p } = await project();
    const now = Date.now();
    const [clip] = await db.insert(schema.brollClips).values({ userId: USER, title: 'c', storagePath: `c-${now}.mp4`, durationSeconds: 4, createdAt: now, updatedAt: now } as never).returning();
    const [category] = await db.insert(schema.brollCategories).values({ name: `n${now}`, slug: `n${now}`, createdAt: now, updatedAt: now } as never).returning();
    await db.insert(schema.brollClipCategories).values({ clipId: clip.id, categoryId: category.id, createdAt: now } as never);
    const r = await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'generic', assetId: clip.id, startMs: 0, durationMs: 2000, details: { sourceStartMs: 2000 } });
    expect(r.status).toBe('placed');
    const [overlay] = await db.select().from(schema.videoOverlays).where(eq(schema.videoOverlays.videoProjectId, p.id));
    expect([overlay.sourceStartMs, overlay.durationMs, overlay.placementSource]).toEqual([2000, 2000, 'manual']);
    await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'generic', assetId: clip.id, startMs: 3000, durationMs: 1000, details: { source: 'skill' } });
    expect((await db.select().from(schema.videoOverlays).where(eq(schema.videoOverlays.videoProjectId, p.id))).map((o) => o.placementSource).sort()).toEqual(['auto', 'manual']);
  });

  it('with a generator connected, character B-roll is made by itself, one video, and the first cut waits for it', async () => {
    const { p } = await project();
    const assetId = await reference();
    setBrollRecommender({ recommend: async () => [{ sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 3000, details: { source: 'skill' } }] });
    setIdentityReplacer(deps().replacer);
    try {
      await recommendBroll(p.id, USER);
      const [rec] = await db.select().from(schema.brollRecommendations).where(eq(schema.brollRecommendations.videoProjectId, p.id));
      expect([rec.status, rec.identityStatus]).toEqual(['generating', 'queued']);
      expect(await db.select().from(schema.characterBrollTakes).where(eq(schema.characterBrollTakes.recommendationId, rec.id))).toHaveLength(1);
      // Every scene has a finished take, and the cut still waits.
      await db.update(schema.videoProjects).set({ productionStartedAt: Date.now() }).where(eq(schema.videoProjects.id, p.id));
      await db.delete(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.videoProjectId, p.id));
      for (const s of await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, p.id))) {
        const [v] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 99, promptText: 'x', source: 'manual', createdAt: Date.now() } as never).returning();
        const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: v.id, status: 'completed', createdAt: Date.now(), updatedAt: Date.now() } as never).returning();
        await db.update(schema.videoScreens).set({ selectedGenerationId: g.id }).where(eq(schema.videoScreens.id, s.id));
      }
      expect(await maybeFirstCut(p.id)).toMatchObject({ queued: false, reason: 'broll' });
      // A video that definitively failed unblocks the cut: status must settle to 'failed', not just age out.
      await db.update(schema.brollRecommendations).set({ status: 'failed' }).where(eq(schema.brollRecommendations.id, rec.id));
      expect((await maybeFirstCut(p.id)).reason).not.toBe('broll');
      // An image request lost to a restart is given up, not sent again.
      await db.update(schema.brollRecommendations).set({ identityStatus: 'working', updatedAt: Date.now() - 11 * 60_000 }).where(eq(schema.brollRecommendations.id, rec.id));
      await runCharacterTakePass(deps());
      const [after] = await db.select().from(schema.brollRecommendations).where(eq(schema.brollRecommendations.id, rec.id));
      expect([after.status, after.identityStatus]).toEqual(['failed', 'failed']);
    } finally { setBrollRecommender(null); setIdentityReplacer(null); }
  });

  it('a character video finished after the first cut FAILED goes on the timeline; after a real cut it stays an option', async () => {
    for (const [cutStatus, expected] of [['failed', 'placed'], ['completed', 'ready']] as const) {
      const { p } = await project();
      const assetId = await reference();
      setBrollRecommender({ recommend: async () => [{ sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 3000, details: { source: 'skill' } }] });
      setIdentityReplacer(deps().replacer);
      try {
        await recommendBroll(p.id, USER);
        await db.update(schema.videoProjects).set({ autoCompileQueuedAt: Date.now() }).where(eq(schema.videoProjects.id, p.id));
        await db.insert(schema.videoCompilations).values({ videoProjectId: p.id, status: cutStatus, kind: 'first_cut', createdAt: Date.now(), updatedAt: Date.now() } as never);
        fs.writeFileSync(path.join(tmp, 'v'), 'v');
        for (let i = 0; i < 3; i++) { await db.update(schema.characterBrollTakes).set({ nextPollAt: 0 }); await runCharacterTakePass(deps()); fs.writeFileSync(path.join(tmp, 'v'), 'v'); }
        const [rec] = await db.select().from(schema.brollRecommendations).where(eq(schema.brollRecommendations.videoProjectId, p.id));
        expect([cutStatus, rec.status]).toEqual([cutStatus, expected]);
      } finally { setBrollRecommender(null); setIdentityReplacer(null); }
    }
  });

  it('the finished character video is part of the first cut', async () => {
    const { p } = await project();
    const assetId = await reference();
    setBrollRecommender({ recommend: async () => [{ sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 3000, details: { source: 'skill' } }] });
    setIdentityReplacer(deps().replacer);
    try {
      await recommendBroll(p.id, USER);
      fs.writeFileSync(path.join(tmp, 'v'), 'v');
      for (let i = 0; i < 3; i++) { await db.update(schema.characterBrollTakes).set({ nextPollAt: 0 }); await runCharacterTakePass(deps()); }
      await db.update(schema.videoProjects).set({ productionStartedAt: Date.now() }).where(eq(schema.videoProjects.id, p.id));
      await db.delete(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.videoProjectId, p.id));
      for (const s of await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, p.id))) {
        const [v] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 99, promptText: 'x', source: 'manual', createdAt: Date.now() } as never).returning();
        const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: v.id, status: 'completed', storagePath: `g-${s.id}.mp4`, durationSeconds: 8, createdAt: Date.now(), updatedAt: Date.now() } as never).returning();
        await db.update(schema.videoScreens).set({ selectedGenerationId: g.id }).where(eq(schema.videoScreens.id, s.id));
      }
      vi.stubEnv('BROLL_OVERLAYS_ENABLED', 'true');
      const cut = await maybeFirstCut(p.id);
      expect(cut).toMatchObject({ queued: true });
      expect(await db.select().from(schema.videoCompilationOverlays).where(eq(schema.videoCompilationOverlays.compilationId, cut.compilationId!))).toHaveLength(1);
    } finally { setBrollRecommender(null); setIdentityReplacer(null); vi.unstubAllEnvs(); }
  });

  it('with no skill registered nothing is recommended; a missing asset is left empty', async () => {
    const { p } = await project();
    expect(await recommendBroll(p.id, USER)).toEqual({ applied: 0, skill: false });
    expect((await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'generic', assetId: 999, startMs: 0, durationMs: 3000 })).status).toBe('missing');
    expect((await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'character', assetId: 999, startMs: 0, durationMs: 3000 })).status).toBe('missing');
    expect(await db.select().from(schema.videoOverlays)).toEqual([]);
  });
  it('makes only as many videos as the person asked for, and shows nothing until one exists', async () => {
    const { p } = await project();
    const asset = await reference();
    const before = (await db.select().from(schema.characterBrollTakes)).length;
    const a = await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'character', assetId: asset, startMs: 0, durationMs: 4000 }, 1);
    const made = (await db.select().from(schema.characterBrollTakes)).filter((t) => t.recommendationId === a.recommendationId);
    expect(made).toHaveLength(1);
    expect((await db.select().from(schema.characterBrollTakes)).length - before).toBe(1);
    expect((await db.select().from(schema.videoOverlays)).filter((o) => o.videoProjectId === p.id)).toEqual([]);
    await db.delete(schema.characterBrollTakes);
  });
  it('keeps options from several scene images for one spot, and any of them can be swapped in', async () => {
    const { p } = await project();
    const first = await reference(); const second = await reference();
    for (const assetId of [first, second]) await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'character', assetId, startMs: 0, durationMs: 4000 }, 1);
    await runCharacterTakePass(deps()); await runCharacterTakePass({ ...deps(), now: () => Date.now() + 120_000 }); await runCharacterTakePass({ ...deps(), now: () => Date.now() + 240_000 });
    const shown = async () => (await db.select().from(schema.videoOverlays)).filter((o) => o.videoProjectId === p.id);
    expect(await shown()).toHaveLength(1);
    const recs = (await db.select().from(schema.brollRecommendations)).filter((r) => r.videoProjectId === p.id);
    const other = recs.find((r) => !r.overlayId)!;
    const [take] = (await db.select().from(schema.characterBrollTakes)).filter((x) => x.recommendationId === other.id);
    expect(await selectCharacterTake(p.id, USER, take.id, { replaceSameSpot: true })).toMatchObject({ changed: true });
    expect(await shown()).toMatchObject([{ assetStoragePath: take.storagePath ?? `take-${take.id}.mp4`, characterItemId: other.characterItemId }]);
    expect((await db.select().from(schema.brollRecommendations)).filter((r) => r.videoProjectId === p.id && r.overlayId)).toHaveLength(1);
    await db.delete(schema.characterBrollTakes);
  });
  it('makes the takes asked for once; places the first; another choice replaces it only when selected; more can be asked for', async () => {
    jobs.length = 0;
    const { p } = await project();
    const asset = await reference();
    const rec = { sceneNumber: 2, kind: 'character' as const, assetId: asset, startMs: 0, durationMs: 4000 };
    const a = await applyRecommendation(p.id, USER, rec, 3);
    expect((await applyRecommendation(p.id, USER, rec)).status).toBe('duplicate');
    await runCharacterTakePass(deps()); await runCharacterTakePass({ ...deps(), now: () => Date.now() + 120_000 });
    const takes = await db.select().from(schema.characterBrollTakes).orderBy(schema.characterBrollTakes.takeNumber);
    expect(takes.map((t) => t.status)).toEqual(['completed', 'completed', 'completed']);
    expect(jobs).toEqual(['omni-flash-1.2 portrait', 'omni-flash-1.2 portrait', 'omni-flash-1.2 portrait']);
    const overlays = () => db.select().from(schema.videoOverlays);
    expect(await overlays()).toHaveLength(1);
    const first = (await db.select().from(schema.brollRecommendations))[0].selectedTakeId;
    expect(first).toBe(takes[0].id);
    expect(await selectCharacterTake(p.id, USER, takes[2].id)).toMatchObject({ changed: true });
    expect(await overlays()).toHaveLength(1);
    expect(await moreTakes(p.id, a.recommendationId!)).toEqual({ added: 1 });
    expect(await moreTakes(p.id, a.recommendationId!)).toEqual({ added: 0 });
    expect(await db.select().from(schema.characterBrollTakes)).toHaveLength(4);
  });
  it('with no identity provider nothing is sent; a failing one gives up after three tries and reports it', async () => {
    jobs.length = 0;
    const { p } = await project();
    await applyRecommendation(p.id, USER, { sceneNumber: 2, kind: 'character', assetId: await reference(), startMs: 0, durationMs: 4000 });
    await runCharacterTakePass(deps({ replacer: null }));
    expect(jobs).toEqual([]);
    const broken = deps({ replacer: { name: 'broken', replace: async () => { throw new Error('no face found'); } } });
    for (let i = 0; i < 4; i++) await runCharacterTakePass(broken);
    expect((await db.select().from(schema.brollRecommendations))[0]).toMatchObject({ status: 'failed', identityAttempts: 3 });
    expect(jobs).toEqual([]);
    expect((await db.select().from(schema.notifications)).map((n) => n.type)).toEqual(['take_failed']);
  });
});
