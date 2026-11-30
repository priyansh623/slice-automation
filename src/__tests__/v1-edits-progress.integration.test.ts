/** Silence-trim workflow, section editing, script changes, progress and old-project safety. In-memory Postgres; model and provider are fakes. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, answers: [] as string[], calls: [] as string[] }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/services/anthropic', () => ({ callClaude: async (_p: number, m: string) => { holder.calls.push(m); return holder.answers.shift() ?? ''; }, encodeImageFromStorage: async () => ({}), loadConversation: async () => [], saveConversation: async () => {} }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ put: async () => undefined, download: async () => Buffer.from('x') }) }));

import { claudeSilenceSkill, planSilenceEdits, setSilenceEditSkill, validTrim } from '@/services/silence-edits';
import { applyChanges, maybeFirstCut, v1Sweep } from '@/services/first-cut';
import { processPendingCompilation, type CompileDeps } from '@/worker/compilation';
import { parseSections, replaceSection } from '@/lib/prompt-sections';
import { applyScriptChange, queueScriptChange } from '@/services/script-change';
import { retrySweep, queueScene1 } from '@/services/scene-production';
import { projectProgress } from '@/services/progress';

const USER = '00000000-0000-4000-8000-0000000000e1';
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => { holder.answers = []; holder.calls = []; setSilenceEditSkill(null); await pg.exec('truncate media_edit_plans, notifications, character_broll_takes, broll_recommendations, prompt_generation_tasks, compilation_scene_selections, video_compilations, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

const SCRIPT = 'One two three. Four five six.';
async function project(workflow: string | null = 'v1', takes = true) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', originalScript: SCRIPT, skillVersion: 'v3', workflow, productionStartedAt: workflow ? now : null, createdAt: now, updatedAt: now } as never).returning();
  const screens = [];
  for (const [i, d] of ['One two three.', 'Four five six.'].entries()) {
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i + 1, dialogue: d, position: i + 1, durationSeconds: 6, createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: `prompt ${i + 1}`, source: 'claude', createdAt: now }).returning();
    if (takes) {
      const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: 'completed', mediaGenerationId: `m${i + 1}`, videoStoragePath: 'v.mp4', durationSeconds: 6, createdAt: now, updatedAt: now } as never).returning();
      await db.update(schema.videoScreens).set({ selectedGenerationId: g.id }).where(eq(schema.videoScreens.id, s.id));
    }
    screens.push(s);
  }
  return { p, screens };
}
const compile = (join: (p: { mediaGenerationIds: string[]; outputPath: string; trims?: unknown }) => Promise<{ bytes: number }>) => processPendingCompilation({ deps: { provider: { concatenateVideos: join }, download: async () => Buffer.from('x'), now: Date.now } as unknown as CompileDeps });
const ok = (seen: unknown[]) => async (p: { mediaGenerationIds: string[]; outputPath: string; trims?: unknown }) => { seen.push(p.trims); fs.writeFileSync(p.outputPath, 'v'); return { bytes: 1 }; };

describe('silence trims', () => {
  it('without a skill, or without timing evidence, nothing is trimmed and Claude is not asked to guess', async () => {
    const { p } = await project();
    expect(await planSilenceEdits(p.id)).toEqual({ planned: 0 });
    setSilenceEditSkill(claudeSilenceSkill('skill text', { timing: async () => null }));
    expect(await planSilenceEdits(p.id)).toEqual({ planned: 0 });
    expect(holder.calls).toEqual([]);
    expect(validTrim({ generationId: 1, trimStartMs: 4000, trimEndMs: 1500 }, 6000)).toBe(false);
  });
  it('a decision is stored apart from the media and sent with the join', async () => {
    const { p } = await project();
    setSilenceEditSkill(claudeSilenceSkill('skill text', { timing: async () => ({ speechFromMs: 300 }) }));
    holder.answers = [JSON.stringify({ trims: [{ generationId: 1, trimStartMs: 300, trimEndMs: 200 }, { generationId: 2, trimStartMs: 9000, trimEndMs: 0 }] })];
    expect((await maybeFirstCut(p.id)).queued).toBe(true);
    const seen: unknown[] = [];
    await compile(ok(seen));
    expect(seen).toEqual([[{ trimStartMs: 300, trimEndMs: 200 }, undefined]]);            // the impossible one was dropped
    expect(await db.select().from(schema.mediaEditPlans)).toHaveLength(1);
    holder.answers = [JSON.stringify({ trims: [] })];
    expect(await applyChanges(p.id)).toMatchObject({ created: false });
  });
  it('if the trimmed join fails, no untrimmed substitute is produced', async () => {
    const { p } = await project();
    await db.insert(schema.mediaEditPlans).values({ videoGenerationId: 1, trimStartMs: 300, trimEndMs: 0, source: 'test', createdAt: Date.now() });
    await maybeFirstCut(p.id);
    await compile(async () => { throw new Error('provider down'); });
    const [c] = await db.select().from(schema.videoCompilations);
    expect(c).toMatchObject({ status: 'failed', outputStoragePath: null });
    expect(c.errorMessage).toMatch(/silence trims/);
  });
});

describe('prompt sections', () => {
  const prompt = '**Scene 1**\n\n**Character**\nA woman.\n\n**Dialogue**\n"Hi."\n\n**Expression**\nSmiles.\n\n**Audio**\nWarm.';
  it('reads and replaces one section, leaving the rest exactly as it was', () => {
    expect(parseSections(prompt)).toEqual({ Character: 'A woman.', Dialogue: '"Hi."', Expression: 'Smiles.', Audio: 'Warm.' });
    const next = replaceSection(prompt, 'Expression', 'Raises an eyebrow.')!;
    expect(next).toBe(prompt.replace('Smiles.', 'Raises an eyebrow.'));
    expect(replaceSection(next, 'Audio', 'Calm.')!.endsWith('**Audio**\nCalm.')).toBe(true);
    expect(replaceSection('free text', 'Audio', 'x')).toBeNull();
  });
});

describe('script change', () => {
  it('rewrites only the changed scenes, keeps takes and selections, and queues nothing paid', async () => {
    const { p } = await project();
    // A script can only change before Scene 1 is approved.
    await db.update(schema.videoProjects).set({ productionStartedAt: null });
    const before = await db.select().from(schema.videoScreens).orderBy(schema.videoScreens.id);
    expect(await queueScriptChange(p.id, 'One two three. Four five seven. Eight.')).toMatchObject({ queued: true });
    expect(await queueScriptChange(p.id, 'Something else.')).toMatchObject({ reason: 'running' });
    holder.answers = [JSON.stringify({ scenes: [['One two three.', 6], ['Four five seven.', 4], ['Eight.', 4]].map(([dialogue, durationSeconds]) => ({ dialogue, durationSeconds, prompt: `new ${dialogue}` })) })];
    expect(await applyScriptChange(p.id)).toEqual({ unchanged: 1, rewritten: 1, added: 1, setAside: 0 });
    const after = await db.select().from(schema.videoScreens).orderBy(schema.videoScreens.id);
    expect(after.map((s) => s.selectedGenerationId)).toEqual([before[0].selectedGenerationId, before[1].selectedGenerationId, null]);
    const versions = await db.select().from(schema.screenPromptVersions);
    expect(versions.filter((v) => v.videoScreenId === before[0].id)).toHaveLength(1);
    expect(versions.filter((v) => v.videoScreenId === before[1].id).map((v) => v.version)).toEqual([1, 2]);
    expect(await db.select().from(schema.videoGenerations)).toHaveLength(2);
  });
});

describe('progress', () => {
  it('reports each task with its stage, attempt and error, and says when nothing is moving', async () => {
    const { p, screens } = await project('v1', false);
    const now = Date.now();
    const [pv] = await db.select().from(schema.screenPromptVersions).where(eq(schema.screenPromptVersions.videoScreenId, screens[0].id));
    await db.insert(schema.videoGenerations).values({ videoScreenId: screens[0].id, promptVersionId: pv.id, status: 'processing', params: { attempt: 2 }, createdAt: now, updatedAt: now } as never);
    let r = await projectProgress(p.id);
    expect(r.active).toBe(true);
    expect(r.tasks).toEqual([expect.objectContaining({ row: 'scenes', state: 'generating', attempt: 2 })]);
    await db.update(schema.videoGenerations).set({ status: 'failed', errorMessage: 'Provider said no' });
    r = await projectProgress(p.id);
    expect(r).toMatchObject({ active: false, tasks: [{ state: 'failed', error: 'Provider said no' }] });
  });
});

describe('the wait for the first cut', () => {
  it('keeps screens asking after the last scene is ready, until the video exists', async () => {
    const { p } = await project();
    await db.update(schema.videoGenerations).set({ status: 'completed' });
    expect((await projectProgress(p.id)).active).toBe(true);
  });
});

describe('existing projects', () => {
  it('are never migrated, swept, retried or planned by the V1 flow', async () => {
    const { p } = await project(null);
    await db.update(schema.videoGenerations).set({ status: 'failed', params: { providerFailed: true } });
    await v1Sweep(); await retrySweep();
    expect(await queueScene1(p.id)).toBe(false);
    expect(await queueScriptChange(p.id, 'new script')).toMatchObject({ reason: 'wrong_workflow' });
    expect(await projectProgress(p.id)).toEqual({ active: false, tasks: [] });
    expect((await db.select().from(schema.videoProjects))[0]).toMatchObject({ workflow: null, originalScript: SCRIPT, approvedScript: null });
    expect(await db.select().from(schema.videoCompilations)).toEqual([]);
    expect(await db.select().from(schema.videoGenerations)).toHaveLength(2);
  });
});
