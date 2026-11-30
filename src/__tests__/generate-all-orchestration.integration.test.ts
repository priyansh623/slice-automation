/**
 * "Generate all" end to end on the REAL worker queue code and the REAL prompt / brief / video-queue services, on an in-memory Postgres built from the
 * migrations. Only the two outside services are replaced: the model call (a controlled fake that can be slowed or made to fail) and the video provider
 * (a counting fake: every submitGeneration call is one PAID job). Nothing here can reach a real model, provider or database.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';

const holder = vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:1/none'; process.env.DATABASE_DIRECT_URL = 'postgresql://nobody@127.0.0.1:1/none';
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.invalid'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'not-a-real-key'; process.env.USEAPI_TOKEN = 'not-a-real-token';
  process.env.ANTHROPIC_API_KEY = 'not-a-real-key'; process.env.MOCK_USEAPI = 'false'; process.env.GOOGLE_FLOW_EMAIL = 'qa@example.test';
  return { db: undefined as unknown, userId: null as string | null, calls: 0, running: 0, maxRunning: 0, failScene: new Set<number>(), failAnalysis: false, analyses: 0, submitted: [] as string[], videoMax: 0 };
});
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: holder.userId ? { id: holder.userId } : null } }) } }) }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ storage: { from: () => ({}) } }) }));
vi.mock('@/worker/lock', () => ({ acquireLock: async () => true, releaseLock: async () => undefined, closeLockConnection: async () => undefined }));
vi.mock('@/services/anthropic', async (orig) => ({
  ...(await orig<typeof import('@/services/anthropic')>()),
  encodeImageFromStorage: async () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }),
  callClaude: async (_projectId: number, message: string, system?: string) => {
    if (process.env.DBG) console.log('CALL', (system ?? '').slice(0, 40), '|', message.slice(0, 120));
    holder.calls++; holder.running++; holder.maxRunning = Math.max(holder.maxRunning, holder.running);
    try {
      await new Promise((r) => setTimeout(r, 25));
      if (message.startsWith('Script:')) {
        holder.analyses++;
        if (holder.failAnalysis) throw new Error('model unavailable for the breakdown');
        return JSON.stringify({ screens: [1, 2, 3].map((n) => ({ screenNumber: n, dialogue: `scene ${n} words`, durationSeconds: 6 })), possibleTypos: [{ word: 'teh', suggestion: 'the', context: 'teh card' }] });
      }
      if (system?.includes('extracting the established creative direction')) return '{"voiceIdentity":"calm","gestureIntensity":"low"}';
      const n = Number(/Scene (\d+) dialogue/.exec(message)?.[1] ?? /Scene (\d+) only/.exec(message)?.[1] ?? 0);
      if (holder.failScene.has(n)) throw new Error(`model unavailable for scene ${n}`);
      return `Scene ${n} prompt. Dialogue: line ${n}`;
    } finally { holder.running--; }
  },
}));
vi.mock('@/lib/project-thumbnail', () => ({ ensureThumbnail: async () => ({ status: 'skipped' }), thumbnailKeyFor: () => null }));
vi.mock('@/providers/useapi/provider', () => ({
  useapiProvider: {
    uploadReferenceImage: async () => ({ mediaGenerationId: 'media-1' }),
    submitGeneration: async (p: { correlationId: string }) => { holder.submitted.push(p.correlationId); return { jobId: `job-${holder.submitted.length}` }; },
    pollJob: async () => ({ status: 'started' }), downloadVideo: async () => { throw new Error('not used'); },
  },
}));

import { processPromptTasks } from '@/worker/index';
import { runVideoPass, resetRecoveryClockForTests, resetProviderCooldownForTests } from '@/services/video-jobs';
import { POST as generateAll } from '@/app/api/v1/video-projects/[id]/generate-all/route';
import { POST as createProject } from '@/app/api/v1/video-projects/route';
import { POST as analysisPost } from '@/app/api/v1/video-projects/[id]/analysis/route';
import { GET as statusGet } from '@/app/api/v1/video-projects/[id]/status/route';
import { GET as projectGet } from '@/app/api/v1/video-projects/[id]/route';
import { analysisOutdated } from '@/services/script-analysis';
import { POST as approve } from '@/app/api/v1/video-projects/[id]/screens/[n]/approve/route';

const processQueuedGenerations = () => runVideoPass();   // the real worker pass with the (mocked) provider module
const USER = '00000000-0000-4000-8000-0000000000c1';
const ROOT = path.resolve(__dirname, '../..');
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => {
  pg = new PGlite(); db = drizzle(pg, { schema }); holder.db = db;
  await pg.exec(`create schema auth; create function auth.uid() returns uuid language sql as 'select null::uuid'; create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;`);
  const migrations = fs.readdirSync(path.join(ROOT, 'drizzle/pg')).filter((f) => /^00\d\d_.*\.sql$/.test(f) && !f.includes('verification')).sort();
  const run = (file: string) => pg.exec(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  for (const f of migrations.filter((m) => m < '0022')) await run(`drizzle/pg/${f}`);
  await run('drizzle/0009_broll_categories.sql');
  for (const f of migrations.filter((m) => m >= '0022')) await run(`drizzle/pg/${f}`);
}, 120_000);
afterAll(async () => { await pg.close(); });
beforeEach(async () => {
  holder.userId = USER; holder.calls = 0; holder.running = 0; holder.maxRunning = 0; holder.failScene = new Set(); holder.submitted = []; holder.failAnalysis = false; holder.analyses = 0; resetRecoveryClockForTests(); resetProviderCooldownForTests();
  await pg.exec('truncate analytics_events, prompt_generation_tasks, video_generations, screen_prompt_versions, video_screens, video_projects restart identity cascade');
});

const ctxP = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const post = () => new NextRequest('http://localhost/api/x', { method: 'POST' });
const press = async (id: number) => (await (await generateAll(post(), ctxP(id))).json()) as { promptsQueued: number; videosQueued: number; running: number; alreadyHaveVideo: number; blocked: Array<{ screenNumber: number; reason: string }> };
const tick = async (n = 8) => { for (let i = 0; i < n; i++) { await processPromptTasks(); await processQueuedGenerations(); } };
const videosOf = async (projectId: number) => (await db.select({ screen: schema.videoGenerations.videoScreenId, status: schema.videoGenerations.status }).from(schema.videoGenerations)
  .innerJoin(schema.videoScreens, eq(schema.videoScreens.id, schema.videoGenerations.videoScreenId)).where(eq(schema.videoScreens.videoProjectId, projectId)));

async function project(n: number, approvedFirst: boolean) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', baseImagePath: `${USER}/x.png`, baseImageMediaId: 'media-1', originalScript: 'script', createdAt: now, updatedAt: now } as never).returning();
  const screens: Array<typeof schema.videoScreens.$inferSelect> = [];
  for (let i = 1; i <= n; i++) screens.push((await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: i, dialogue: `line ${i}`, position: i, durationSeconds: 6, createdAt: now, updatedAt: now }).returning())[0]);
  if (approvedFirst) {
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screens[0].id, version: 1, promptText: 'scene 1 approved prompt', source: 'claude', createdAt: now }).returning();
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: screens[0].id, promptVersionId: pv.id, status: 'completed', createdAt: now, updatedAt: now }).returning();
    await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where(eq(schema.videoScreens.id, screens[0].id));
  }
  return { p, screens };
}

describe('Generate all with the real worker queue', () => {
  it('writes every prompt (a few at a time), queues each V1 video once with no prompt approval, and repeating changes nothing', async () => {
    const { p, screens } = await project(6, true);
    const [a, b, c] = await Promise.all([press(p.id), press(p.id), press(p.id)]);            // a double / triple click
    expect([a, b, c].reduce((t, r) => t + r.promptsQueued, 0)).toBe(5);                        // scenes 2-6, once in total
    await tick();
    expect(holder.maxRunning).toBeLessThanOrEqual(3);                                          // controlled concurrency (default 3)
    expect(holder.maxRunning).toBeGreaterThan(1);                                              // ...and really parallel
    expect(holder.calls).toBe(1 + 5);                                                          // one brief + five prompts, no extras
    const prompts = await db.select().from(schema.screenPromptVersions);
    expect(prompts.filter((x) => x.videoScreenId !== screens[0].id)).toHaveLength(5);
    expect(holder.submitted).toHaveLength(5);                                                  // five paid video jobs, one per scene
    expect(new Set(holder.submitted).size).toBe(5);
    await press(p.id); await tick();                                                           // "refresh and press again"
    expect(holder.submitted).toHaveLength(5); expect(holder.calls).toBe(6);
    expect((await videosOf(p.id)).filter((v) => v.screen !== screens[0].id).every((v) => v.status === 'pending')).toBe(true);
  });

  it('a worker failure is shown, and pressing again retries only the failed scene (no second paid job for the others)', async () => {
    const { p, screens } = await project(4, true);
    holder.failScene = new Set([3]);
    await press(p.id); await tick();
    const failed = await db.select().from(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.videoScreenId, screens[2].id));
    expect(failed.map((t) => t.status)).toEqual(['failed']); expect(failed[0].errorMessage).toMatch(/model unavailable/);
    expect(holder.submitted).toHaveLength(2);                                                  // scenes 2 and 4 went ahead
    holder.failScene = new Set();
    const again = await press(p.id);
    expect(again).toMatchObject({ promptsQueued: 1, videosQueued: 0 });                        // only the failed scene is queued again
    await tick();
    expect(holder.submitted).toHaveLength(3);
    expect(new Set(holder.submitted).size).toBe(3);
  });

  it('with Scene 1 not approved: Scene 1 starts, the others are reported blocked with the reason, and they continue by themselves once Scene 1 is approved', async () => {
    const { p, screens } = await project(4, false);
    const first = await press(p.id);
    expect(first).toMatchObject({ promptsQueued: 1 });
    expect(first.blocked.map((b) => b.screenNumber)).toEqual([2, 3, 4]);
    expect(first.blocked[0].reason).toMatch(/Scene 1 must be approved first/);
    await tick();
    expect(holder.submitted).toHaveLength(1);                                                  // only Scene 1's V1
    const v1 = (await videosOf(p.id))[0];
    expect(v1.screen).toBe(screens[0].id);
    expect((await press(p.id)).blocked).toHaveLength(3);                                       // still blocked, still explicit, nothing queued twice
    const gen = (await db.select().from(schema.videoGenerations))[0];
    await db.update(schema.videoGenerations).set({ status: 'completed' }).where(eq(schema.videoGenerations.id, gen.id));
    const res = await approve(new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ generationId: gen.id }), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(p.id), n: '1' }) });
    expect(res.status).toBe(200);
    await tick();
    expect(holder.submitted).toHaveLength(1 + 3);                                              // the blocked scenes' V1 videos started by themselves
    expect(new Set(holder.submitted).size).toBe(4);
    await press(p.id); await tick();
    expect(holder.submitted).toHaveLength(4);                                                  // and a further press adds nothing
  });
});

describe('the script breakdown lifecycle on the real worker with a controlled model', () => {
  const create = async () => {
    const res = await createProject(new NextRequest('http://localhost/api/v1/video-projects', { method: 'POST', body: JSON.stringify({ name: 'New', originalScript: 'A script long enough to split into scenes.', baseImagePath: `${USER}/x.png`, workflow: 'v1' }), headers: { 'content-type': 'application/json' } }));
    expect(res.status).toBe(201); return (await res.json()) as { id: number };
  };
  const jobs = async (id: number) => db.select().from(schema.promptGenerationTasks).where(eq(schema.promptGenerationTasks.videoProjectId, id));
  const scenes = async (id: number) => db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, id));

  it('project creation queues the job; the worker picks it up; the scenes appear; revisiting Breakdown never runs it again', async () => {
    const { id } = await create();
    expect((await jobs(id)).map((j) => [j.taskType, j.status])).toEqual([['analyze_script', 'pending']]);   // queued by Create Project, nothing ran in the request
    expect(holder.analyses).toBe(0); expect(await scenes(id)).toHaveLength(0);
    expect(((await (await statusGet(post(), ctxP(id))).json()) as { analysis: string; active: boolean })).toMatchObject({ analysis: 'pending', active: true });
    await processPromptTasks();                                                                           // worker pickup
    expect(holder.analyses).toBe(1);
    expect((await scenes(id)).map((s) => s.dialogue)).toEqual(['scene 1 words', 'scene 2 words', 'scene 3 words']);
    const job = (await jobs(id)).find((j) => j.taskType === 'analyze_script')!; expect(job.status).toBe('completed');
    // V1 has no separate breakdown approval: Scene 1 is queued by itself, once.
    expect((await jobs(id)).filter((j) => j.taskType === 'scene1_candidates')).toHaveLength(1);
    const [proj] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, id));
    expect((proj.analysis as { possibleTypos: unknown[] }).possibleTypos).toHaveLength(1);                 // persisted on the project
    for (let i = 0; i < 3; i++) { await analysisPost(post(), ctxP(id)); await processPromptTasks(); }        // revisiting Breakdown (the page asks only if it finds no job)
    expect(holder.analyses).toBe(1); expect(await scenes(id)).toHaveLength(3);
    expect((await jobs(id)).map((j) => j.taskType).sort()).toEqual(['analyze_script', 'scene1_candidates']);
    expect(((await (await statusGet(post(), ctxP(id))).json()) as { active: boolean }).active).toBe(true);                                            // Scene 1 is now waiting for the worker
  });

  it('a failed breakdown is shown as failed with its reason and can be retried; the retry fills in the scenes', async () => {
    const { id } = await create();
    holder.failAnalysis = true;
    await processPromptTasks();
    const [failed] = await jobs(id);
    expect(failed.status).toBe('failed'); expect(failed.errorMessage).toMatch(/model unavailable/);
    expect(await scenes(id)).toHaveLength(0);
    expect(((await (await statusGet(post(), ctxP(id))).json()) as { analysis: string }).analysis).toBe('failed');
    holder.failAnalysis = false;
    expect(((await (await analysisPost(post(), ctxP(id))).json()) as { queued: boolean }).queued).toBe(true);   // "Try again"
    expect(((await (await analysisPost(post(), ctxP(id))).json()) as { queued: boolean }).queued).toBe(false);  // ...and a second click does not queue another
    await processPromptTasks();
    expect(await scenes(id)).toHaveLength(3); expect(holder.analyses).toBe(2);
  });

  it('after the breakdown is approved it is never analysed again', async () => {
    const { id } = await create(); await processPromptTasks();
    await db.update(schema.videoProjects).set({ breakdownApprovedAt: Date.now() }).where(eq(schema.videoProjects.id, id));
    expect(((await (await analysisPost(post(), ctxP(id))).json()) as { queued: boolean }).queued).toBe(false);
    expect(holder.analyses).toBe(1);
  });
});

describe('the whole pipeline across projects, and existing data', () => {
  const approveFirst = async (projectId: number) => {
    const [g] = await db.select().from(schema.videoGenerations).innerJoin(schema.videoScreens, eq(schema.videoScreens.id, schema.videoGenerations.videoScreenId)).where(eq(schema.videoScreens.videoProjectId, projectId)).limit(1);
    const res = await approve(new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ generationId: g.video_generations.id }), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: String(projectId), n: '1' }) });
    expect(res.status).toBe(200);
  };
  const withFirstScene = async (n: number) => {
    const { p, screens } = await project(n, false);
    const now = Date.now();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screens[0].id, version: 1, promptText: 'scene 1 prompt', source: 'claude', createdAt: now }).returning();
    await db.insert(schema.videoGenerations).values({ videoScreenId: screens[0].id, promptVersionId: pv.id, status: 'completed', videoStoragePath: 'k.mp4', createdAt: now, updatedAt: now });
    return { p, screens };
  };

  it('approving Scene 1 in several projects at once starts each project\'s remaining scenes without anyone pressing Generate, and the projects do not block each other', async () => {
    const a = await withFirstScene(4); const b = await withFirstScene(4); const c = await withFirstScene(3);
    await Promise.all([approveFirst(a.p.id), approveFirst(b.p.id), approveFirst(c.p.id)]);
    await tick(20);
    for (const [pr, rest] of [[a, 3], [b, 3], [c, 2]] as const) {
      const vids = await videosOf(pr.p.id);
      expect(vids.filter((v) => v.screen !== pr.screens[0].id)).toHaveLength(rest);                // one V1 per remaining scene, every project
    }
    expect(holder.submitted).toHaveLength(3 + 3 + 2);                                            // each submitted to the provider once
    expect(new Set(holder.submitted).size).toBe(8);
    expect(holder.maxRunning).toBeLessThanOrEqual(3);                                            // prompt concurrency still bounded across projects
  });

  it('scene order is kept: scenes are read in script order and an unrelated scene never waits for another scene\'s approval', async () => {
    const { p, screens } = await withFirstScene(4);
    await approveFirst(p.id); await tick(12);
    const vids = await videosOf(p.id);
    expect(vids.filter((v) => v.screen !== screens[0].id).map((v) => v.screen).sort()).toEqual([screens[1].id, screens[2].id, screens[3].id].sort());
    const summary = (await (await projectGet(new NextRequest('http://localhost/api/v1/video-projects/x'), { params: Promise.resolve({ id: String(p.id) }) })).json()) as { screens: Array<{ screenNumber: number; latestGen: { status: string } | null }> };
    expect(summary.screens.map((s) => s.screenNumber)).toEqual([1, 2, 3, 4]);
    expect(summary.screens.slice(1).every((s) => s.latestGen && ['pending', 'processing', 'completed', 'queued'].includes(s.latestGen.status))).toBe(true);
  });

  it('a changed script is recognised as outdated, while an edit of one scene\'s words changes nothing about the project analysis and no asset or version is deleted', async () => {
    const { id } = await createProject(new NextRequest('http://localhost/api/v1/video-projects', { method: 'POST', body: JSON.stringify({ name: 'N', originalScript: 'A script long enough to split into scenes.', baseImagePath: `${USER}/x.png`, workflow: 'v1' }), headers: { 'content-type': 'application/json' } })).then((r) => r.json() as Promise<{ id: number }>);
    await processPromptTasks();
    let [proj] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, id));
    expect(proj.analysisScriptHash).toBeTruthy(); expect(analysisOutdated(proj)).toBe(false);
    const scenesBefore = await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, id));
    await db.update(schema.videoScreens).set({ dialogue: 'one scene edited' }).where(eq(schema.videoScreens.id, scenesBefore[0].id));   // a scene-level edit
    [proj] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, id)); expect(analysisOutdated(proj)).toBe(false);
    await db.update(schema.videoProjects).set({ approvedScript: 'A different, project-wide rewritten script.' }).where(eq(schema.videoProjects.id, id));
    [proj] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.id, id)); expect(analysisOutdated(proj)).toBe(true);
    expect((await db.select().from(schema.videoScreens).where(eq(schema.videoScreens.videoProjectId, id)))).toHaveLength(3);     // nothing was removed
  });

  it('existing projects and generations made before this change (no model, parameters or batch recorded) are still read correctly', async () => {
    const { p, screens } = await project(2, true);
    const now = Date.now();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: screens[1].id, version: 1, promptText: 'old', source: 'claude', createdAt: now }).returning();
    await db.insert(schema.videoGenerations).values({ videoScreenId: screens[1].id, promptVersionId: pv.id, status: 'completed', videoStoragePath: 'old.mp4', durationSeconds: 8, createdAt: now, updatedAt: now });
    const body = (await (await projectGet(new NextRequest('http://localhost/api/v1/video-projects/x'), { params: Promise.resolve({ id: String(p.id) }) })).json()) as { screens: Array<{ latestCompletedGen: { videoStoragePath: string } | null }>; analysisOutdated: boolean };
    expect(body.screens[1].latestCompletedGen?.videoStoragePath).toBe('old.mp4'); expect(body.analysisOutdated).toBe(false);
    const status = (await (await statusGet(post(), ctxP(p.id))).json()) as { active: boolean };
    expect(status.active).toBe(false);
    await processPromptTasks(); await processQueuedGenerations();
    expect(holder.submitted).toEqual([]);                                                         // an old, finished generation is never touched or resubmitted
  });
});
