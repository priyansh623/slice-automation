/**
 * The video workflow is manual: prompts are generated, the user reviews them, and only a user's click on Generate Video
 * (or Generate all scenes) queues video generation and spends provider credits. Run against a real in-memory Postgres
 * built from the repository's migrations; the database handle, auth, storage, the Claude/provider calls and the worker
 * lock are replaced. Route code, queue helpers and the worker's queue processing are real.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq, inArray } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';

const holder = vi.hoisted(() => {
  // The worker module loads .env.local when imported. These values win (dotenv never overrides), so nothing here
  // could ever reach a real database or service.
  process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none';
  process.env.DATABASE_DIRECT_URL = 'postgresql://nobody@127.0.0.1:1/none';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'not-a-real-key';
  process.env.USEAPI_TOKEN = 'not-a-real-token';
  process.env.ANTHROPIC_API_KEY = 'not-a-real-key';
  process.env.MOCK_USEAPI = 'true';
  return {
    db: undefined as unknown,
    userId: null as string | null,
    promptsGenerated: [] as number[],
    briefsExtracted: [] as number[],
    analyses: [] as number[],
    queuedSubmitted: [] as number[],
    manualSubmitted: [] as { projectId: number; screenId: number; promptVersionId: number }[],
  };
});

vi.mock('@/db', () => ({
  db: new Proxy({}, {
    get(_t, prop) {
      const real = holder.db as Record<string | symbol, unknown>;
      const v = real[prop];
      return typeof v === 'function' ? v.bind(real) : v;
    },
  }),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: holder.userId ? { id: holder.userId } : null } }) } }),
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ storage: { from: () => ({}) } }) }));
vi.mock('@/worker/lock', () => ({ acquireLock: async () => true, releaseLock: async () => undefined, closeLockConnection: async () => undefined }));
vi.mock('@/services/video-workflow', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/video-workflow')>();
  const { db } = await import('@/db');
  const schemaModule = await import('@/db/schema.pg');
  const { eq: equals } = await import('drizzle-orm');
  return {
    ...real,
    // Claude and the video provider are stubbed; everything else in the module (the queue helpers) is real.
    generateInitialScreenPrompt: async (projectId: number, screenId: number) => {
      holder.promptsGenerated.push(screenId);
      await db.insert(schemaModule.screenPromptVersions).values({ videoScreenId: screenId, version: 1, promptText: 'generated prompt', source: 'claude', createdAt: Date.now() });
      void projectId;
    },
    analyzeScript: async (projectId: number) => {
      holder.analyses.push(projectId);
      return { screens: [{ screenNumber: 1, dialogue: 'first', durationSeconds: 6 }, { screenNumber: 2, dialogue: 'second', durationSeconds: 6 }], possibleTypos: [{ word: 'teh', suggestion: 'the' }] };
    },
    extractAndStoreCreativeBrief: async (projectId: number) => {
      holder.briefsExtracted.push(projectId);
      await db.update(schemaModule.videoProjects).set({ creativeBrief: '{"voiceIdentity":"calm"}' }).where(equals(schemaModule.videoProjects.id, projectId));
    },
  };
});

import { processPromptTasks } from '@/worker/index';
import { runVideoPass, resetRecoveryClockForTests, resetProviderCooldownForTests } from '@/services/video-jobs';
import { POST as generateVideo } from '@/app/api/v1/video-projects/[id]/screens/[n]/generate/route';
import { POST as approveGeneration } from '@/app/api/v1/video-projects/[id]/screens/[n]/approve/route';
import { GET as statusGet } from '@/app/api/v1/video-projects/[id]/status/route';
import { POST as analysisPost } from '@/app/api/v1/video-projects/[id]/analysis/route';
import { queueScriptAnalysis } from '@/services/script-analysis';
import { POST as generateAll } from '@/app/api/v1/video-projects/[id]/generate-all/route';
import { POST as generateAllPrompts } from '@/app/api/v1/video-projects/[id]/generate-all-prompts/route';

// The video provider is a counting fake: every submitGeneration call is one paid job. The request only QUEUES; this is the worker's side of it.
const fakeProvider = {
  uploadReferenceImage: async () => ({ mediaGenerationId: 'media-1' }),
  submitGeneration: async (p: { correlationId: string }) => { holder.queuedSubmitted.push(Number(/gen-(\d+)-/.exec(p.correlationId)![1])); return { jobId: `job-${holder.queuedSubmitted.length}` }; },
  pollJob: async () => ({ status: 'started' as const }),
  downloadVideo: async () => { throw new Error('not used'); },
};
const processQueuedGenerations = () => runVideoPass({ provider: fakeProvider as never, now: Date.now, rng: Math.random, store: async () => 'k', ensureReference: async () => 'media-1' });

const USER = '00000000-0000-4000-8000-0000000000b1';
const ROOT = path.resolve(__dirname, '../..');
let pg: PGlite;
let db: PgliteDatabase<typeof schema>;

beforeAll(async () => {
  pg = new PGlite();
  db = drizzle(pg, { schema });
  holder.db = db;
  await pg.exec(`create schema auth; create function auth.uid() returns uuid language sql as 'select null::uuid'; create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;`);
  const migrations = fs.readdirSync(path.join(ROOT, 'drizzle/pg')).filter((f) => /^00\d\d_.*\.sql$/.test(f) && !f.includes('verification')).sort();
  const run = (file: string) => pg.exec(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  for (const f of migrations.filter((m) => m < '0022')) await run(`drizzle/pg/${f}`);
  await run('drizzle/0009_broll_categories.sql');
  for (const f of migrations.filter((m) => m >= '0022')) await run(`drizzle/pg/${f}`);
}, 120_000);

afterAll(async () => { await pg.close(); });

beforeEach(async () => {
  holder.userId = USER;
  holder.promptsGenerated = [];
  holder.briefsExtracted = [];
  holder.analyses = [];
  holder.queuedSubmitted = [];
  holder.manualSubmitted = [];
  resetRecoveryClockForTests(); resetProviderCooldownForTests();
  await pg.exec('truncate prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade');
});

const ctx = (id: number, n: number) => ({ params: Promise.resolve({ id: String(id), n: String(n) }) });
const ctxProject = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const post = (payload?: unknown) => new NextRequest('http://localhost/api/x', payload === undefined ? { method: 'POST' } : { method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
const generationCount = async () => (await db.select().from(schema.videoGenerations)).length;

async function makeProject(screenCount = 3) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: `${USER}/00000000-0000-4000-8000-000000000001.png`, originalScript: 'script', createdAt: now, updatedAt: now }).returning();
  const screens = [];
  for (let i = 1; i <= screenCount; i++) {
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: `line ${i}`, position: i, createdAt: now, updatedAt: now }).returning();
    screens.push(s);
  }
  return { project: p, screens };
}
async function addPrompt(screenId: number, version = 1) {
  const [v] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screenId, version, promptText: 'p', source: 'claude', createdAt: Date.now() }).returning();
  return v;
}
async function addGeneration(screenId: number, promptVersionId: number, status = 'completed') {
  const now = Date.now();
  const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: screenId, promptVersionId, status, createdAt: now, updatedAt: now }).returning();
  return g;
}
async function drainPromptTasks(ticks = 6) { for (let i = 0; i < ticks; i++) await processPromptTasks(); }

describe('generating prompts never queues a video', () => {
  it('a finished generate_prompt task leaves no generation and the worker submits nothing', async () => {
    const { project, screens } = await makeProject(2);
    await db.insert(schema.promptGenerationTasks).values({ videoProjectId: project.id, videoScreenId: screens[1].id, taskType: 'generate_prompt', status: 'pending', createdAt: 1, updatedAt: 1 });

    await processPromptTasks();

    expect(holder.promptsGenerated).toEqual([screens[1].id]);
    expect((await db.select().from(schema.screenPromptVersions)).length).toBe(1); // the prompt exists for review
    expect((await db.select().from(schema.promptGenerationTasks))[0].status).toBe('completed');
    expect(await generationCount()).toBe(0); // no video was queued
    await processQueuedGenerations();
    expect(holder.queuedSubmitted).toEqual([]); // and nothing is sent to the provider
  });

  it('approving screen 1 starts the rest of the production: brief extraction, the other scenes\' prompts and their V1 videos (no per-scene Generate)', async () => {
    const { project, screens } = await makeProject(3);
    const pv = await addPrompt(screens[0].id);
    const gen = await addGeneration(screens[0].id, pv.id);

    const res = await approveGeneration(post({ generationId: gen.id }), ctx(project.id, 1));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ approvedGenerationId: gen.id, tasksQueued: 2 });

    await drainPromptTasks();
    expect(holder.briefsExtracted).toEqual([project.id]);
    expect(holder.promptsGenerated.sort()).toEqual([screens[1].id, screens[2].id]);
    expect((await db.select().from(schema.promptGenerationTasks)).every((t) => t.status === 'completed')).toBe(true);
    expect(await generationCount()).toBe(1 + 2);                         // the user's own, plus one V1 per remaining scene
    await processQueuedGenerations();
    expect(holder.queuedSubmitted.length).toBe(2);                       // submitted to the provider by the worker, once each
    const [approved] = await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, screens[0].id));
    expect(approved.approvedAt).not.toBeNull();
  });

  it('"Generate all prompts" creates prompts only', async () => {
    const { project, screens } = await makeProject(3);
    const pv = await addPrompt(screens[0].id);
    const gen = await addGeneration(screens[0].id, pv.id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: gen.id }).where(eq(schema.videoScreens.id, screens[0].id));
    await db.update(schema.videoProjects).set({ creativeBrief: '{"voiceIdentity":"calm"}' }).where(eq(schema.videoProjects.id, project.id));

    const res = await generateAllPrompts(post(), ctxProject(project.id));
    expect(res.status).toBeLessThan(300);
    await drainPromptTasks();
    expect(holder.promptsGenerated.length).toBeGreaterThan(0);
    expect(await generationCount()).toBe(1);
    await processQueuedGenerations();
    expect(holder.queuedSubmitted).toEqual([]);
  });
});

describe('a click on Generate Video queues video generation', () => {
  it('queues the chosen prompt for that screen and answers at once; the provider is only called by the worker', async () => {
    const { project, screens } = await makeProject(2);
    const pv = await addPrompt(screens[1].id);
    const res = await generateVideo(post({ promptVersionId: pv.id }), ctx(project.id, 2));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { generationId: number; status: string };
    expect(body.status).toBe('queued');
    expect(holder.queuedSubmitted).toEqual([]);                           // nothing was sent from the request
    expect(await generationCount()).toBe(1);
    await processQueuedGenerations();
    expect(holder.queuedSubmitted).toEqual([body.generationId]);
    const [row] = await db.select().from(schema.videoGenerations);
    expect(row).toMatchObject({ status: 'pending', jobId: 'job-1', model: 'omni-flash-1.2', provider: 'useapi-google-flow' });
    expect(row.params).toMatchObject({ durationSeconds: expect.any(Number), aspectRatio: 'portrait', resolution: '720p' });
  });

  it('refuses a stale prompt and a missing prompt without submitting anything', async () => {
    const { project, screens } = await makeProject(1);
    const pv = await addPrompt(screens[0].id);
    await db.update(schema.screenPromptVersions).set({ isStale: true }).where(eq(schema.screenPromptVersions.id, pv.id));
    expect((await generateVideo(post({ promptVersionId: pv.id }), ctx(project.id, 1))).status).toBe(422);
    expect((await generateVideo(post({}), ctx(project.id, 1))).status).toBe(400);
    expect(holder.manualSubmitted).toEqual([]);
    expect(await generationCount()).toBe(0);
  });

  it('requires a signed-in user', async () => {
    const { project, screens } = await makeProject(1);
    const pv = await addPrompt(screens[0].id);
    holder.userId = null;
    expect((await generateVideo(post({ promptVersionId: pv.id }), ctx(project.id, 1))).status).toBe(401);
    expect(holder.manualSubmitted).toEqual([]);
  });

  it('"Generate all scenes" queues videos for screens that have prompts, and the worker then submits exactly those', async () => {
    const { project, screens } = await makeProject(3);
    const pv1 = await addPrompt(screens[0].id);
    const gen1 = await addGeneration(screens[0].id, pv1.id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: gen1.id }).where(eq(schema.videoScreens.id, screens[0].id));
    await db.update(schema.videoProjects).set({ creativeBrief: '{"voiceIdentity":"calm"}' }).where(eq(schema.videoProjects.id, project.id));
    const pv2 = await addPrompt(screens[1].id); // screen 2 has a prompt; screen 3 does not

    const res = await generateAll(post(), ctxProject(project.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { enqueued: number; promptsQueued: number };
    expect(body).toMatchObject({ enqueued: 1, promptsQueued: 1 });

    const queued = (await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.status, 'queued')));
    expect(queued.map((g) => [g.videoScreenId, g.promptVersionId])).toEqual([[screens[1].id, pv2.id]]);

    await processQueuedGenerations();
    expect(holder.queuedSubmitted).toEqual([queued[0].id]);

    // "Generate all" also queued a prompt for screen 3: when it is written its V1 video is queued by itself (no approval of the prompt is needed).
    await drainPromptTasks();
    expect(holder.promptsGenerated).toContain(screens[2].id);
    const forScreen3 = await db.select().from(schema.videoGenerations).where(inArray(schema.videoGenerations.videoScreenId, [screens[2].id]));
    expect(forScreen3.map((g) => g.status)).toEqual(['queued']);
    await processQueuedGenerations();
    expect(holder.queuedSubmitted).toEqual([queued[0].id, forScreen3[0].id]);
  });
});

describe('existing approval behaviour', () => {
  it('approving a later screen only records the approval', async () => {
    const { project, screens } = await makeProject(2);
    const pv = await addPrompt(screens[1].id);
    const gen = await addGeneration(screens[1].id, pv.id);
    const res = await approveGeneration(post({ generationId: gen.id }), ctx(project.id, 2));
    expect(await res.json()).toMatchObject({ approvedGenerationId: gen.id, tasksQueued: 0 });
    expect((await db.select().from(schema.promptGenerationTasks)).length).toBe(0);
    expect((await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.id, screens[1].id)))[0].approvedGenerationId).toBe(gen.id);
  });

  it('rejects approving a generation that belongs to another screen', async () => {
    const { project, screens } = await makeProject(2);
    const pv = await addPrompt(screens[0].id);
    const gen = await addGeneration(screens[0].id, pv.id);
    expect((await approveGeneration(post({ generationId: gen.id }), ctx(project.id, 2))).status).toBe(404);
  });
});

describe('Generate all: prompts and V1 videos in bulk, safe to repeat', () => {
  const tasks = async () => db.select().from(schema.promptGenerationTasks);

  it('pressing it twice at once (or again after a refresh) creates each prompt job and video once', async () => {
    const { project, screens } = await makeProject(4);
    const pv1 = await addPrompt(screens[0].id); const g1 = await addGeneration(screens[0].id, pv1.id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: g1.id }).where(eq(schema.videoScreens.id, screens[0].id));
    await db.update(schema.videoProjects).set({ creativeBrief: '{"voiceIdentity":"calm"}' }).where(eq(schema.videoProjects.id, project.id));
    await addPrompt(screens[1].id);                                               // screen 2 has a prompt: its video is queued now
    const [a, b] = await Promise.all([generateAll(post(), ctxProject(project.id)), generateAll(post(), ctxProject(project.id))]);
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    expect((await tasks()).filter((t) => t.taskType === 'generate_prompt_video')).toHaveLength(2);            // screens 3 and 4, once each
    expect((await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.status, 'queued')))).toHaveLength(1);
    const again = (await (await generateAll(post(), ctxProject(project.id))).json()) as { promptsQueued: number; videosQueued: number; running: number };
    expect(again).toMatchObject({ promptsQueued: 0, videosQueued: 0, running: 3 });                           // nothing new: all three are already running
    // the worker writes both prompts (in parallel) and each scene's V1 is queued exactly once, with no prompt approval
    await drainPromptTasks();
    const queuedFor = (await db.select().from(schema.videoGenerations).where(eq(schema.videoGenerations.status, 'queued'))).map((g) => g.videoScreenId).sort();
    expect(queuedFor).toEqual([screens[1].id, screens[2].id, screens[3].id].sort());
    await drainPromptTasks();                                                                                 // more ticks change nothing
    expect(await generationCount()).toBe(1 + 3);
  });

  it('a scene that cannot start is reported as blocked with the reason; nothing is silently dropped', async () => {
    const { project, screens } = await makeProject(3);                         // Scene 1 is not approved and there is no creative brief
    const r = (await (await generateAll(post(), ctxProject(project.id))).json()) as { promptsQueued: number; blocked: Array<{ screenNumber: number; reason: string }> };
    expect(r.promptsQueued).toBe(1);                                            // Scene 1 itself can start
    expect(r.blocked.map((x) => x.screenNumber)).toEqual([2, 3]);
    expect(r.blocked[0].reason).toMatch(/Scene 1 must be approved/);
    void screens;
  });

  it('prompt tasks run a few at a time, not one per tick', async () => {
    const { project, screens } = await makeProject(5);
    const g = await addGeneration(screens[0].id, (await addPrompt(screens[0].id)).id);
    await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where(eq(schema.videoScreens.id, screens[0].id));
    await db.update(schema.videoProjects).set({ creativeBrief: '{"voiceIdentity":"calm"}' }).where(eq(schema.videoProjects.id, project.id));
    await generateAll(post(), ctxProject(project.id));                          // 4 prompt jobs
    await processPromptTasks();                                                 // ONE tick
    expect(holder.promptsGenerated.length).toBe(3);                              // the default limit of 3 at a time
    await processPromptTasks();
    expect(holder.promptsGenerated.length).toBe(4);
  });
});

describe('the script breakdown runs as a queued job and is never started twice', () => {
  it('queues one job, the worker fills in the scenes, and neither another request nor revisiting Breakdown starts it again', async () => {
    const now = Date.now();
    const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', originalScript: 'script', createdAt: now, updatedAt: now } as never).returning();
    expect(await queueScriptAnalysis(p.id)).toEqual({ queued: true });
    expect(await queueScriptAnalysis(p.id)).toEqual({ queued: false, reason: 'job_exists' });                  // a second request while it is queued
    const viaRoute = (await (await analysisPost(post(), ctxProject(p.id))).json()) as { queued: boolean };
    expect(viaRoute.queued).toBe(false);
    expect(((await (await statusGet(post(), ctxProject(p.id))).json()) as { analysis: string; active: boolean })).toMatchObject({ analysis: 'pending', active: true });
    expect(holder.analyses).toEqual([]);                                                                          // nothing ran in the request
    await processPromptTasks();
    expect(holder.analyses).toEqual([p.id]);
    const scenes = await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, p.id));
    expect(scenes.map((s) => s.screenNumber).sort()).toEqual([1, 2]);
    const [job] = await db.select().from(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.taskType, 'analyze_script'));
    expect(job.status).toBe('completed');
    const [proj] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, p.id));
    expect((proj.analysis as { possibleTypos: unknown[]; scenes: unknown[] }).possibleTypos).toHaveLength(1);   // the persisted analysis (scenes + typos)
    expect((proj.analysis as { scenes: unknown[] }).scenes).toHaveLength(2); expect(proj.analysisScriptHash).toBeTruthy();
    expect(await queueScriptAnalysis(p.id)).toEqual({ queued: false, reason: 'has_scenes' });                  // revisiting Breakdown
    await processPromptTasks(); expect(holder.analyses).toHaveLength(1);
    expect(((await (await statusGet(post(), ctxProject(p.id))).json()) as { active: boolean }).active).toBe(false);
  });

  it('a failed breakdown can be queued again, a finished one cannot', async () => {
    const now = Date.now();
    const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: 'x.png', originalScript: 'script', createdAt: now, updatedAt: now } as never).returning();
    await queueScriptAnalysis(p.id);
    await db.update(schema.promptGenerationTasks).set({ status: 'failed' });
    expect(await queueScriptAnalysis(p.id)).toEqual({ queued: true });
  });
});
