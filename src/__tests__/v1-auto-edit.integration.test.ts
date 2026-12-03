/**
 * The automatic editor on an in-memory Postgres. The first two tests use a fake listener. The last one (EDIT_REAL=1) uses real generated videos kept on
 * this machine, real speech-to-text and real FFmpeg, from the dialogue check to the finished file.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { asc, eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, files: new Map<string, Buffer>() }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ put: async (_b: string, k: string, v: Buffer) => { holder.files.set(k, v); }, download: async (_b: string, k: string) => holder.files.get(k) ?? fs.readFileSync(`local/data/storage/videos/${k}`) }) }));

import { adoptNewTakes, checkScene1Takes, checkProject, MAX_EDIT_RETRIES, type EditDeps } from '@/services/auto-edit';
import { applyChanges, maybeFirstCut } from '@/services/first-cut';
import { approvePending, listPending, stageRegeneration } from '@/services/pending-changes';
import { processPendingCompilation } from '@/worker/compilation';

const USER = '00000000-0000-4000-8000-0000000000e2';
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });
beforeEach(async () => { vi.stubEnv('V1_AUTO_EDIT', 'true'); await pg.exec('truncate notifications, compilation_scene_selections, video_compilation_overlays, video_overlays, video_compilations, video_generations, generation_batches, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

const LINES = ['I started using this card last month and honestly it changed how I pay.', 'Now I just tap, and I can see every rupee I spend.'];
async function project(takes: Array<[string, number]>) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', originalScript: LINES.join(' '), workflow: 'v1', productionStartedAt: now, createdAt: now, updatedAt: now } as never).returning();
  const scenes = [] as Array<{ id: number; take: number }>;
  for (const [i, [file, seconds]] of takes.entries()) {
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i + 1, dialogue: LINES[i], position: i + 1, durationSeconds: seconds, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'p', source: 'claude', createdAt: now }).returning();
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: 'completed', videoStoragePath: file, durationSeconds: seconds, params: { durationSeconds: seconds }, createdAt: now, updatedAt: now } as never).returning();
    await db.update(schema.videoScreens).set({ selectedGenerationId: g.id }).where(eq(schema.videoScreens.id, s.id));
    scenes.push({ id: s.id, take: g.id });
  }
  return { id: p.id, scenes };
}
const gens = () => db.select().from(schema.videoGenerations).orderBy(asc(schema.videoGenerations.id));
/** The fake listener hears whatever is written in the "video". */
const fake: EditDeps = {
  download: async (p) => Buffer.from(p),
  levels: async (file) => ({ pcm: new Float32Array([...fs.readFileSync(file)]), levels: Array.from({ length: 300 }, (_, i) => (i > 10 && i < 200 ? 0.2 : 0.001)) }),
  transcribe: async (pcm) => { const name = Buffer.from([...pcm]).toString(); const text = name.startsWith('good1') ? LINES[0] : name.startsWith('good2') ? LINES[1] : 'Now I just'; return text.split(' ').map((t, i) => ({ text: t, startMs: 200 + i * 200, endMs: 380 + i * 200 })); },
  judge: async () => 'failed',
};

describe('dialogue gate and regeneration', () => {
  it('holds the cut, regenerates a failed scene longer, at most three more times, then stops and says why', async () => {
    const p = await project([['good1.mp4', 6], ['bad.mp4', 4]]);
    expect((await maybeFirstCut(p.id)).reason).toBe('dialogue');
    for (let i = 0; i < MAX_EDIT_RETRIES; i++) {
      await checkProject(p.id, fake);
      await checkProject(p.id, fake);                                       // while one is being made, no second one is asked for
      const all = await gens();
      expect(all).toHaveLength(3 + i);
      expect((all.at(-1)!.params as { durationSeconds: number }).durationSeconds).toBe(6 + 2 * i);
      await db.update(schema.videoGenerations).set({ status: 'completed', videoStoragePath: `bad${i}.mp4` }).where(eq(schema.videoGenerations.id, all.at(-1)!.id));
    }
    await checkProject(p.id, fake);
    expect(await gens()).toHaveLength(2 + MAX_EDIT_RETRIES);
    expect((await maybeFirstCut(p.id)).reason).toBe('dialogue');
    await expect(applyChanges(p.id)).rejects.toThrow(/Scene 2/);
    expect((await db.select().from(schema.notifications)).some((n) => /did not pass/.test(n.message))).toBe(true);
  });

  it('flags a Scene 1 take before it is approved, without generating anything', async () => {
    const p = await project([['bad.mp4', 4], ['good2.mp4', 4]]);
    await db.update(schema.videoProjects).set({ productionStartedAt: null }).where(eq(schema.videoProjects.id, p.id));
    await checkScene1Takes(fake);
    const all = await gens();
    expect(all).toHaveLength(2);
    expect((all[0].params as { edit: { verdict: string } }).edit.verdict).toBe('failed');
    expect((all[1].params as { edit?: unknown }).edit).toBeUndefined();            // only Scene 1 before approval
  });

  it('uses a replacement that passes, and never regenerates Scene 1 by itself', async () => {
    const p = await project([['good1.mp4', 6], ['bad.mp4', 4]]);
    await checkProject(p.id, fake);
    const next = (await gens()).at(-1)!;
    await db.update(schema.videoGenerations).set({ status: 'completed', videoStoragePath: 'good2.mp4' }).where(eq(schema.videoGenerations.id, next.id));
    await checkProject(p.id, fake);
    const [, two] = await db.select().from(schema.videoScreens).orderBy(asc(schema.videoScreens.position));
    expect(two.selectedGenerationId).toBe(next.id);
    expect((await maybeFirstCut(p.id)).queued).toBe(true);

    await db.update(schema.videoGenerations).set({ videoStoragePath: 'bad-one.mp4', params: {} }).where(eq(schema.videoGenerations.id, p.scenes[0].take));
    const before = (await gens()).length;
    await checkProject(p.id, fake);
    expect(await gens()).toHaveLength(before);
  });
});

describe('changes run in the background', () => {
  const start = async () => {
    const p = await project([['good1.mp4', 6], ['good2.mp4', 4]]);
    await checkProject(p.id, fake);
    await maybeFirstCut(p.id);
    await db.update(schema.videoCompilations).set({ status: 'completed' });
    await stageRegeneration(p.id, p.scenes[1].id, 5);
    const { queued } = await approvePending(p.id, await listPending(p.id));
    return { p, take: queued[0] };
  };
  const scene2 = async () => (await db.select().from(schema.videoScreens).orderBy(asc(schema.videoScreens.position)))[1].selectedGenerationId;
  const finish = (id: number, file: string) => db.update(schema.videoGenerations).set({ status: 'completed', videoStoragePath: file }).where(eq(schema.videoGenerations.id, id));

  it('waits for the new take, puts it in and makes the video again', async () => {
    const { p, take } = await start();
    expect(await applyChanges(p.id)).toMatchObject({ waiting: true });
    await adoptNewTakes(fake);
    expect(await scene2()).toBe(p.scenes[1].take);
    await finish(take, 'good2-new.mp4');
    await adoptNewTakes(fake);
    expect(await scene2()).toBe(take);
    expect(await applyChanges(p.id)).toMatchObject({ created: true });
  });

  it('keeps the current take, and generates nothing more, when the new one fails its check', async () => {
    const { p, take } = await start();
    await finish(take, 'bad.mp4');
    const before = (await gens()).length;
    await adoptNewTakes(fake);
    expect(await scene2()).toBe(p.scenes[1].take);
    expect(await gens()).toHaveLength(before);
    expect((await applyChanges(p.id)).created).toBe(false);
    expect((await db.select().from(schema.notifications)).some((n) => /earlier take stays/.test(n.message))).toBe(true);
  });
});

describe.runIf(process.env.EDIT_REAL === '1')('real videos, real listening, real editing', () => {
  it('rejects the clipped take and produces a checked final video with B-roll on the spoken phrase', async () => {
    const clipped = await project([['screen-1/1795813947794-gen-1.mp4', 4], ['screen-2/1795814076196-gen-4.mp4', 4]]);
    await checkProject(clipped.id);
    expect((await maybeFirstCut(clipped.id)).reason).toBe('dialogue');

    const p = await project([['screen-1/1795813944919-gen-3.mp4', 8], ['screen-2/1795814076196-gen-4.mp4', 4]]);
    await checkProject(p.id);
    vi.stubEnv('BROLL_OVERLAYS_ENABLED', 'true');
    // A stand-in B-roll clip: another real take, silent in the result by construction.
    holder.files.set('broll.mp4', fs.readFileSync('local/data/storage/videos/screen-1/1795813961782-gen-2.mp4'));
    const now = Date.now();
    const [clip] = await db.insert(schema.brollClips).values({ userId: USER, title: 'c', storagePath: 'broll.mp4', durationSeconds: 6, createdAt: now, updatedAt: now } as never).returning();
    const [o] = await db.insert(schema.videoOverlays).values({ videoProjectId: p.id, kind: 'generic', anchorScreenId: p.scenes[0].id, startOffsetMs: 500, durationMs: 1500, brollClipId: clip.id, status: 'ready', assetStoragePath: 'broll.mp4', assetDurationMs: 6000, placementSource: 'auto', createdBy: USER, createdAt: now, updatedAt: now } as never).returning();
    await db.insert(schema.brollRecommendations).values({ videoProjectId: p.id, videoScreenId: p.scenes[0].id, kind: 'generic', assetRef: String(clip.id), startOffsetMs: 500, durationMs: 1500, details: { dialoguePhrase: 'changed how I pay' }, status: 'placed', overlayId: o.id, createdAt: now, updatedAt: now });
    const cut = await maybeFirstCut(p.id);
    expect(cut.queued).toBe(true);
    await processPendingCompilation();
    const [row] = await db.select().from(schema.videoCompilations).where(eq(schema.videoCompilations.id, cut.compilationId!));
    expect([row.status, row.errorMessage]).toEqual(['completed', null]);
    const report = (row.metrics as { report: Record<string, unknown> }).report;
    fs.mkdirSync('local/data/edit', { recursive: true });
    fs.writeFileSync('local/data/edit/final.mp4', holder.files.get(row.outputStoragePath!)!);
    fs.writeFileSync('local/data/edit/report.json', JSON.stringify(report, null, 2));
    const [placed] = report.broll as Array<{ followsPhrase: boolean; startMs: number; durationMs: number }>;
    expect(placed.followsPhrase).toBe(true);
    expect(placed.startMs + placed.durationMs).toBeLessThanOrEqual((report.scenes as Array<{ editedMs: number }>)[0].editedMs);
  }, 600_000);
});
