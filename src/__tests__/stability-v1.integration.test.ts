/**
 * The live release's safety guarantees, checked against V1's own job system and routes (in-memory Postgres from the real migrations).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: '00000000-0000-4000-8000-0000000000e1' } } }) } }), createServiceClient: () => ({}) }));

import { claimForSubmit, queueCandidateBatch, queueSceneGeneration, pollOne, type JobDeps } from '@/services/video-jobs';
import { approveScene, maybeAutoCompile, startProductionOnce } from '@/services/production-pipeline';
import { processPendingCompilation } from '@/worker/compilation';
import { drainPasses, processPromptTasks, reportStuckWork, resumePassesForTests } from '@/worker/index';
import { softDeleteProject, PROJECT_DELETED_MESSAGE } from '@/lib/project-deletion';
import { UseapiGoogleFlowProvider } from '@/providers/useapi/provider';

const USER = '00000000-0000-4000-8000-0000000000e1';
const API = path.resolve(__dirname, '../app/api/v1/video-projects/[id]');
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => { resumePassesForTests(); await pg.exec('truncate generation_upscales, generation_batches, prompt_generation_tasks, compilation_scene_selections, video_compilations, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade'); });

async function project() {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', baseImageMediaId: 'm', originalScript: 's', createdAt: now, updatedAt: now } as never).returning();
  const [screen] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: 1, dialogue: 'line', position: 1, durationSeconds: 8, createdAt: now, updatedAt: now }).returning();
  const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screen.id, version: 1, promptText: 'prompt', source: 'claude', createdAt: now }).returning();
  return { p, screen, pv };
}
const gens = () => db.select().from(schema.videoGenerations);
const snapshot = async () => JSON.stringify([await gens(), await db.select().from(schema.promptGenerationTasks), await db.select().from(schema.videoCompilations), await db.select().from(schema.videoScreens), await db.select().from(schema.screenPromptVersions)]);

describe('a deleted project', () => {
  it('cancels unsent work and refuses every new job at the queueing and claiming choke points', async () => {
    const { p, screen, pv } = await project();
    await queueSceneGeneration({ screenId: screen.id, promptVersionId: pv.id });
    await softDeleteProject(p.id);
    expect((await gens()).map((g) => [g.status, g.errorMessage])).toEqual([['failed', PROJECT_DELETED_MESSAGE]]);
    await expect(queueSceneGeneration({ screenId: screen.id, promptVersionId: pv.id })).rejects.toThrow(PROJECT_DELETED_MESSAGE);
    await expect(queueCandidateBatch({ screenId: screen.id, promptVersionId: pv.id, durations: [6, 8, 10] })).rejects.toThrow(PROJECT_DELETED_MESSAGE);
    expect(await startProductionOnce(p.id, USER)).toEqual({ started: false });
    expect(await maybeAutoCompile(p.id)).toMatchObject({ queued: false, reason: 'project_deleted' });
    expect(await approveScene(p.id, screen.id, 1)).toMatchObject({ ok: false, status: 404 });
    expect(await gens()).toHaveLength(1);
  });

  it('work that slipped in beside the delete is never sent, written or compiled', async () => {
    const { p, screen, pv } = await project();
    await softDeleteProject(p.id);
    const now = Date.now();
    await db.insert(schema.videoGenerations).values({ videoScreenId: screen.id, promptVersionId: pv.id, status: 'queued', createdAt: now, updatedAt: now } as never);
    await db.insert(schema.promptGenerationTasks).values({ videoProjectId: p.id, videoScreenId: screen.id, taskType: 'generate_prompt', status: 'pending', createdAt: now, updatedAt: now });
    await db.insert(schema.videoCompilations).values({ videoProjectId: p.id, status: 'pending', createdAt: now, updatedAt: now } as never);
    expect(await claimForSubmit(5)).toEqual([]);
    await processPromptTasks();
    await processPendingCompilation();
    expect((await db.select().from(schema.promptGenerationTasks))[0]).toMatchObject({ status: 'failed', errorMessage: PROJECT_DELETED_MESSAGE });
    expect((await db.select().from(schema.videoCompilations))[0]).toMatchObject({ status: 'failed', errorMessage: PROJECT_DELETED_MESSAGE });
  });

  it('every mutating project route answers 404 and changes nothing', async () => {
    process.env.BROLL_OVERLAYS_ENABLED = 'true';
    const { p } = await project();
    await softDeleteProject(p.id);
    const files = (fs.readdirSync(API, { recursive: true }) as string[]).filter((f) => f.endsWith('route.ts'));
    const before = await snapshot();
    const wrong: string[] = [];
    let checked = 0;
    for (const file of files) {
      const mod = await import(path.join(API, file)) as Record<string, (req: NextRequest, ctx: unknown) => Promise<Response>>;
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        if (!mod[method]) continue;
        checked++;
        const req = new NextRequest('http://localhost/x?screenId=1', { method, body: method === 'DELETE' ? undefined : JSON.stringify({ promptVersionId: 1, generationId: 1, action: 'approve' }), headers: { 'content-type': 'application/json' } });
        const res = await mod[method](req, { params: Promise.resolve({ id: String(p.id), n: '1', gid: '1', oid: '1', cid: '1', action: 'approve' }) });
        if (res.status !== 404) wrong.push(`${method} ${file} -> ${res.status}`);
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(wrong).toEqual([]);
    expect(await snapshot()).toBe(before);
  }, 60_000);
});

describe('worker shutdown, stuck work and late answers', () => {
  it('names work that has waited too long', async () => {
    const { screen, pv } = await project();
    const old = Date.now() - 60 * 60_000;
    await db.insert(schema.videoGenerations).values([{ videoScreenId: screen.id, promptVersionId: pv.id, status: 'queued', createdAt: old, updatedAt: old }, { videoScreenId: screen.id, promptVersionId: pv.id, status: 'processing', createdAt: old, updatedAt: old }] as never);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await reportStuckWork();
    expect([r.queued.length, r.unfinished.length]).toEqual([1, 1]);
  });
  it('shutdown with nothing running returns at once', async () => { expect(await drainPasses(1_000)).toBe(0); });
  it('a status check arriving after the video was stored changes nothing', async () => {
    const { screen, pv } = await project();
    const now = Date.now();
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: screen.id, promptVersionId: pv.id, status: 'completed', jobId: 'j', videoStoragePath: 'v.mp4', createdAt: now, updatedAt: now } as never).returning();
    const provider = { pollJob: vi.fn(async () => ({ status: 'failed' as const })) };
    await pollOne(g.id, { provider: provider as never, now: Date.now, rng: () => 0, store: async () => 'x', ensureReference: async () => 'm' } as JobDeps);
    expect((await gens())[0]).toMatchObject({ status: 'completed', videoStoragePath: 'v.mp4' });
  });
});

describe('a completed job without a link', () => {
  it('is waited for, then fetched when the link appears, never failed', async () => {
    const { screen, pv } = await project();
    const now = Date.now();
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: screen.id, promptVersionId: pv.id, status: 'pending', jobId: 'j', submittedAt: now, createdAt: now, updatedAt: now } as never).returning();
    let url: string | undefined;
    const deps = { provider: { pollJob: async () => ({ status: 'completed' as const, videoUrl: url, outputMediaGenerationId: 'o' }), downloadVideo: async () => ({ tempPath: '/nonexistent-ok', contentType: 'video/mp4' }) } as never, now: Date.now, rng: () => 0, store: async () => 'stored.mp4', ensureReference: async () => 'm' } as JobDeps;
    await pollOne(g.id, deps);
    expect((await gens())[0]).toMatchObject({ status: 'processing', errorMessage: null });
    url = 'https://x/v.mp4';
    await pollOne(g.id, deps);
    expect((await gens())[0]).toMatchObject({ status: 'completed', videoStoragePath: 'stored.mp4' });
  });
});

describe('documented provider answers', () => {
  const answer = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status }));
  it('reads the job id from the async 201 (`jobid`) and the clip from `response.media`', async () => {
    const provider = new UseapiGoogleFlowProvider();
    answer(201, { jobid: 'async-1', status: 'created' });
    expect(await provider.submitGeneration({ prompt: 'p', model: 'omni-flash-1.2', referenceImageMediaId: 'm', duration: 8, aspectRatio: 'portrait', correlationId: 'c' })).toMatchObject({ jobId: 'async-1' });
    answer(200, { status: 'completed', response: { media: [{ videoUrl: 'https://x/v.mp4', mediaGenerationId: 'out-1' }] } });
    expect(await provider.pollJob('async-1')).toMatchObject({ status: 'completed', videoUrl: 'https://x/v.mp4', outputMediaGenerationId: 'out-1' });
    vi.restoreAllMocks();
  });
});
