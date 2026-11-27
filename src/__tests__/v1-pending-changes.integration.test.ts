/** Held regenerations: nothing paid until approved, approval is exact and happens once; the script is fixed after Scene 1. In-memory Postgres. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));

import { approvePending, listPending, removePending, stageRegeneration } from '@/services/pending-changes';
import { startScene1AfterAnalysis } from '@/services/scene-production';
import { queueScriptChange } from '@/services/script-change';

let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });

async function project(workflow: string | null = 'v1', started = true) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: '00000000-0000-0000-0000-000000000001', name: 'p', originalScript: 'One. Two.', baseImagePath: 'u/a.png', workflow, productionStartedAt: started ? now : null, createdAt: now, updatedAt: now } as never).returning();
  const screens = await db.insert(schema.videoScreens).values([1, 2].map((n) => ({ videoProjectId: p.id, screenNumber: n, position: n, dialogue: `${n}`, durationSeconds: 6, createdAt: now, updatedAt: now }))).returning();
  for (const s of screens) await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'x', source: 'initial', createdAt: now });
  return { p, screens };
}
const generations = async () => (await db.select().from(schema.videoGenerations)).length;

describe('pending regenerations', () => {
  it('holds changes without queueing, then queues exactly what was approved, once', async () => {
    const { p, screens } = await project();
    await stageRegeneration(p.id, screens[0].id, 6);
    await stageRegeneration(p.id, screens[0].id, 8);                       // replaces
    await stageRegeneration(p.id, screens[1].id, 5);
    await removePending(p.id, screens[1].id);
    const before = await generations();
    const shown = await listPending(p.id);
    expect(shown).toMatchObject([{ sceneNumber: 1, durationSeconds: 8, promptVersion: 1 }]);
    expect(await generations()).toBe(before);

    // The prompt changed after the list was read: nothing is queued.
    await db.insert(schema.screenPromptVersions).values({ videoScreenId: screens[0].id, version: 2, promptText: 'y', source: 'manual', createdAt: Date.now() });
    await expect(approvePending(p.id, shown)).rejects.toMatchObject({ code: 'pending_changed' });
    expect(await generations()).toBe(before);

    const fresh = await listPending(p.id);
    expect((await approvePending(p.id, fresh)).queued).toHaveLength(1);
    await expect(approvePending(p.id, fresh)).rejects.toMatchObject({ code: 'pending_changed' });
    expect(await generations()).toBe(before + 1);
    expect(await listPending(p.id)).toEqual([]);
  });
  it('refuses other projects, earlier-workflow projects and impossible lengths', async () => {
    const a = await project(); const b = await project(); const old = await project(null);
    await expect(stageRegeneration(a.p.id, b.screens[0].id, 6)).rejects.toMatchObject({ status: 404 });
    await expect(stageRegeneration(old.p.id, old.screens[0].id, 6)).rejects.toMatchObject({ code: 'wrong_workflow' });
    await expect(stageRegeneration(a.p.id, a.screens[0].id, 16)).rejects.toMatchObject({ code: 'invalid_duration' });
  });
});

describe('V1 journey rules', () => {
  it('starts Scene 1 once after analysis, only for V1', async () => {
    const { p } = await project('v1', false); const old = await project(null, false);
    expect(await startScene1AfterAnalysis(p.id)).toBe(true);
    expect(await startScene1AfterAnalysis(p.id)).toBe(false);
    expect(await startScene1AfterAnalysis(old.p.id)).toBe(false);
    const tasks = await db.select().from(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.videoProjectId, p.id));
    expect(tasks.map((t) => t.taskType)).toEqual(['scene1_candidates']);
  });
  it('does not change the script after Scene 1 is approved', async () => {
    const { p } = await project();
    expect(await queueScriptChange(p.id, 'Different.')).toEqual({ queued: false, reason: 'locked' });
    expect((await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, p.id)))[0].approvedScript).toBeNull();
  });
});
