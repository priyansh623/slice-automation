import * as path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
// provider.ts uses STORAGE_DIR ?? './storage'; Vercel/GH Actions cwd is read-only so we default to /tmp
process.env.STORAGE_DIR ??= '/tmp';

import { acquireLock, releaseLock, closeLockConnection } from './lock';
import { processPendingCompilation, recoverStaleCompilations } from './compilation';
import { logStartupMemory, safely } from './container-memory';
import { validateEnv } from '../lib/startup-checks';
import { db } from '../db';
import {
  videoGenerations,
  promptGenerationTasks,
  videoScreens,
  screenPromptVersions,
  adminSettings,
  videoProjects,
} from '../db/schema.pg';
import { eq, and } from 'drizzle-orm';
import {
  extractAndStoreCreativeBrief,
  generateInitialScreenPrompt,
  queueSceneVideoOnce,
} from '../services/video-workflow';
import { runScriptAnalysis, runScriptReanalysis } from '../services/script-analysis';
import { startScene1AfterAnalysis, runScene1Candidates, planRemaining, prepareRemaining, queueBrollChoice, queuePreparation } from '../services/scene-production';
import { defaultJobDeps, flowLimits, jobCounts, recoverVideoJobs, runVideoPass, type JobDeps } from '../services/video-jobs';
import { defaultUpscaleDeps, recoverUpscaleJobs, runUpscalePass, upscaleLimits } from '../services/upscale-jobs';
import { onUpscaleCompleted } from '../services/production-pipeline';
import { v1Sweep } from '../services/first-cut';
import { editSweep } from '../services/auto-edit';
import { reportStatus } from './status';
import { startHelper, stopHelpers, type HelperPart } from './helpers';
import { processOverlayIngest, releaseClaimedClips } from './overlay-ingest';
import { processCharacterClips } from './character-clips';
import { runCharacterTakePass, defaultBrollDeps } from '../services/broll-v1';
import { setIdentityReplacer } from '../lib/broll-v1/identity';
import { UseapiNanoBananaProReplacer } from '../lib/broll-v1/useapi-replacer';
import { setBrollRecommender } from '../lib/broll-v1/skill';
import { createClaudeBrollRecommender } from '../lib/broll-v1/recommender';
import { recommendBroll } from '../services/broll-v1';
import { useapiProvider } from '../providers/useapi/provider';

const POLL_INTERVAL_MS = 5_000;
const HEARTBEAT_MS = 2 * 60 * 1000;              // renew lease every 2 min

/** The one worker. Video building and dialogue checking run in its helper processes. Size the machine for Whisper + FFmpeg together (8 GB). */
export async function main(): Promise<void> {
  validateEnv();
  // During a deploy the old worker still holds the lock for a moment: wait for it rather than exit (an exit would leave no worker running).
  const giveUpAt = Date.now() + 10 * 60_000;
  let waited = false;
  while (!(await acquireLock())) {
    if (!waited) { console.log('[worker] Another worker (another deploy, or a local `npm run dev` on the same database) holds the lock. Waiting for it.'); waited = true; }
    if (Date.now() >= giveUpAt) { console.log('[worker] Another worker still holds the advisory lock after 10 minutes. Exiting.'); process.exit(1); }
    await sleep(5_000);
  }
  console.log('[worker] Lock acquired.');
  safely(() => logStartupMemory()); // measurement only

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  await recoverStalePromptTasks();
  const v = await recoverVideoJobs(Date.now(), { staleSubmittingMs: 0 }); console.log(`[worker] Video job recovery: ${v.unknown} unconfirmed, ${v.redownload} to download again, ${v.expired} expired (none resubmitted).`);
  const u = await recoverUpscaleJobs(Date.now(), { staleSubmittingMs: 0 }); console.log(`[worker] Upscale job recovery: ${u.unknown} unconfirmed, ${u.redownload} to download again, ${u.expired} expired (none resubmitted).`);
  await recoverStaleCompilations();

  setBrollRecommender(createClaudeBrollRecommender());
  if (process.env.USEAPI_TOKEN) setIdentityReplacer(new UseapiNanoBananaProReplacer());
  void runPromptLoop();
  void runVideoLoop();
  void runUpscaleLoop();
  startHelper('build', recoverStaleCompilations);
  startHelper('check');
  startHelper('clips');
  void runBrollLoop();
  void guardedLoop('status', () => 60_000, reportStatus);
  await new Promise<void>(() => {});   // the loops run for the life of the process
}

/** A helper process: it ends with the main process, which holds the lock. */
async function runPart(part: HelperPart): Promise<void> {
  validateEnv();
  process.on('disconnect', () => process.exit(0));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => undefined);   // the main process decides when helpers end
  if (part === 'build') await runCompileLoop();
  else if (part === 'check') await runEditLoop();
  else { await releaseClaimedClips().catch((err) => console.error('[worker] library clips:', (err as Error).message)); await runIngestLoop(); }
}

async function recoverStalePromptTasks(): Promise<void> {
  const now = Date.now();
  // This worker holds the lock, so a task still marked as running belonged to one that ended: it goes back in the queue (a model call is safe to repeat; no provider job exists).
  await db.update(promptGenerationTasks).set({ status: 'pending', claimedAt: null, updatedAt: now })
    .where(eq(promptGenerationTasks.status, 'processing'));
  // Video generations are NOT recovered here: they are never put back in the queue (that could submit a paid job twice). See recoverVideoJobs.
  console.log('[worker] Stale prompt task recovery complete.');
}

/** A pass that never ends would stop its work for good, so the process is started again (a helper by the main process, the main process by the host). */
const HUNG_MS = 30 * 60_000;
const guardedLoop = async (name: string, everyMs: () => number, work: () => Promise<unknown>, hungMs = HUNG_MS): Promise<void> => {
  console.log(`[worker] ${name} loop started.`);
  while (true) {
    const watchdog = setInterval(() => console.warn(`[worker] ${name}: pass still running after 20 s`), 20_000);
    const hung = setTimeout(() => { console.error(`[worker] ${name}: no end after ${hungMs / 60_000} minutes. Restarting.`); process.exit(1); }, hungMs);
    try { await work(); }
    catch (err) { console.error(`[worker] ${name} error (continuing):`, (err as Error).message); }
    finally { clearInterval(watchdog); clearTimeout(hung); }
    await sleep(everyMs());
  }
};

/** Prompt tasks (script breakdown, brief, scene prompts): model calls, a few at a time. */
const runPromptLoop = () => guardedLoop('prompt', () => 2_000, () => claimPromptTasks());
/** Scene videos: submit, check and download run side by side within the provider limits (services/video-jobs.ts). Quiet passes sleep longer. */
let videoBusy = false;
const runVideoLoop = () => guardedLoop('video', () => (videoBusy ? 1_500 : POLL_INTERVAL_MS), async () => {
  if (process.env.MOCK_USEAPI === 'true') { videoBusy = false; return; }
  const r = await runVideoPass(defaultJobDeps(), flowLimits());
  videoBusy = r.submitted + r.polled > 0;
  if (videoBusy) { const c = await jobCounts(); console.log(`[worker] video pass: submitted ${r.submitted}, checked ${r.polled}; queued ${c.queued ?? 0}, at provider ${(c.submitting ?? 0) + (c.pending ?? 0) + (c.processing ?? 0)}, downloading ${c.downloading ?? 0}`); }
});
/** 1080p upscaling of the selected clips: its own loop and role, so it never holds a generation, status check or compile. */
let upscaleBusy = false;
const runUpscaleLoop = () => guardedLoop('upscale', () => (upscaleBusy ? 1_500 : POLL_INTERVAL_MS), async () => {
  if (process.env.MOCK_USEAPI === 'true') { upscaleBusy = false; return; }
  const r = await runUpscalePass(defaultUpscaleDeps(), upscaleLimits(), onUpscaleCompleted);
  upscaleBusy = r.submitted + r.polled > 0;
});
/** Final compilations. First the sweep (a started project whose clips are all ready and upscaled gets its ONE automatic compilation), then the oldest waiting one. */
const runCompileLoop = () => guardedLoop('compile', () => POLL_INTERVAL_MS, async () => {
  if (process.env.MOCK_USEAPI === 'true') return;
  await v1Sweep();
  await processPendingCompilation();
});

/** Whisper-based dialogue checker. */
const runEditLoop = () => guardedLoop('edit', () => POLL_INTERVAL_MS * 2, async () => {
  if (process.env.MOCK_USEAPI === 'true') return;
  await editSweep();
});

/** Library clips, prepared for the timeline. One after another while there are any. */
let ingesting = false;
const runIngestLoop = () => guardedLoop('library clips', () => (ingesting ? 500 : POLL_INTERVAL_MS), async () => {
  ingesting = false;
  if (process.env.MOCK_USEAPI !== 'true') ingesting = await processOverlayIngest();
}, 10 * 60_000);

/**
 * Character B-roll videos (sent to the video model, polled, stored). They run on their own loop,
 * and each pass has a time limit, so one database call that never answers becomes a logged error and the next pass tries again.
 */
async function runBrollLoop(): Promise<void> {
  console.log('[worker] B-roll loop started.');
  let lastLogged: string | undefined; let lastLoggedAt = 0;
  while (true) {
    let reason = 'idle (nothing to do)';
    if (process.env.MOCK_USEAPI === 'true') { await sleep(POLL_INTERVAL_MS * 6); continue; }
    try {
      const handled = await withTimeout(processCharacterClips(), 'the Character video pass', 120_000);
      await withTimeout(runCharacterTakePass(defaultBrollDeps(useapiProvider)), 'the Character take pass (Google Flow)', 600_000);
      if (handled) reason = 'handled work';
    } catch (err) {
      reason = `error: ${(err as Error).message}`;
      console.error('[worker] B-roll loop error (continuing):', (err as Error).message);
    }
    const t = Date.now();
    if (reason !== lastLogged || t - lastLoggedAt >= 60_000) { console.log(`[worker] B-roll loop: ${reason}`); lastLogged = reason; lastLoggedAt = t; }
    // When a pass did something the next one starts almost at once (a queue of Character clips is drained one per pass, not one per 5 s); idle passes wait.
    await sleep(reason === 'handled work' ? 500 : POLL_INTERVAL_MS);
  }
}

const PROMPT_CONCURRENCY = Math.max(1, parseInt(process.env.PROMPT_CONCURRENCY ?? '6', 10) || 6);
/** Slots planning ahead never takes, so it cannot hold up what someone is waiting for. */
const isAhead = (type: string) => type === 'prepare_remaining';
const AHEAD_LIMIT = Math.max(1, PROMPT_CONCURRENCY - 2);
let promptsRunning = 0;

/** Starts what is waiting and finishes when it is done (tests). The worker's loop only starts it, so a long task never holds up the next. */
export async function processPromptTasks(): Promise<void> { await Promise.all((await claimPromptTasks()) ?? []); }

async function claimPromptTasks(): Promise<Array<Promise<void>> | undefined> {
  if (promptsRunning >= PROMPT_CONCURRENCY) return;
  const allPending = await db
    .select()
    .from(promptGenerationTasks)
    .where(eq(promptGenerationTasks.status, 'pending'));

  if (allPending.length === 0) return;

  // Round-robin by project so one project's backlog can't starve newer ones.
  // Within each project, tasks still run oldest-first (ID order).
  const byProject = new Map<number, typeof allPending>();
  for (const t of allPending) {
    if (!byProject.has(t.videoProjectId)) byProject.set(t.videoProjectId, []);
    byProject.get(t.videoProjectId)!.push(t);
  }
  for (const group of byProject.values()) group.sort((a, b) => a.id - b.id);
  const projectOrder = [...byProject.keys()].sort(
    (a, b) => byProject.get(a)![0].id - byProject.get(b)![0].id,
  );
  const tasks: typeof allPending = [];
  let i = 0;
  while (tasks.length < allPending.length) {
    const pid = projectOrder[i % projectOrder.length];
    const group = byProject.get(pid)!;
    if (group.length > 0) tasks.push(group.shift()!);
    i++;
  }

  tasks.sort((a, b) => Number(isAhead(a.taskType)) - Number(isAhead(b.taskType)));

  // Prompt tasks run a few at a time (each is a model call), so "Generate all" writes the prompts of a whole project in parallel instead of one per tick.
  // A scene's prompt waits for the project's creative brief while one is being extracted.
  const isPrompt = (t: string) => t === 'generate_prompt' || t === 'generate_prompt_video';
  const runnable: typeof tasks = [];
  for (const task of tasks) {
    if (promptsRunning + runnable.length >= (isAhead(task.taskType) ? AHEAD_LIMIT : PROMPT_CONCURRENCY)) break;
    if (isPrompt(task.taskType)) {
      const blockedByExtract = await db
        .select()
        .from(promptGenerationTasks)
        .where(and(eq(promptGenerationTasks.videoProjectId, task.videoProjectId), eq(promptGenerationTasks.taskType, 'extract_brief')))
        .then((rows) => rows.some((t) => t.status !== 'completed' && t.status !== 'failed'));
      if (blockedByExtract) continue;
    }
    // claim it atomically: only the tick that flips pending -> processing runs it
    const now = Date.now();
    const claimed = await db.update(promptGenerationTasks).set({ status: 'processing', claimedAt: now, updatedAt: now })
      .where(and(eq(promptGenerationTasks.id, task.id), eq(promptGenerationTasks.status, 'pending'))).returning({ id: promptGenerationTasks.id });
    if (claimed.length) runnable.push(task);
  }
  return runnable.map((task) => {
    promptsRunning++;
    return runPromptTask(task).catch((err) => console.error(`[worker] prompt task ${task.id}:`, (err as Error).message)).finally(() => { promptsRunning--; });
  });
}

async function runPromptTask(task: typeof promptGenerationTasks.$inferSelect): Promise<void> {
  // Heartbeat interval: renew claimedAt while Claude is running
  const heartbeat = setInterval(async () => {
    await db.update(promptGenerationTasks).set({ claimedAt: Date.now(), updatedAt: Date.now() }).where(eq(promptGenerationTasks.id, task.id));
  }, HEARTBEAT_MS);
  try {
    let result: string | null = null;
    if (task.taskType === 'extract_brief') {
      const screen1Rows = task.videoScreenId
        ? await db.select().from(videoScreens).where(eq(videoScreens.id, task.videoScreenId)).limit(1)
        : [];
      const screen1 = screen1Rows[0];
      const approvedGenId = screen1?.approvedGenerationId;

      let approvedPromptText: string | null = null;
      if (approvedGenId) {
        const genRows = await db.select().from(videoGenerations).where(eq(videoGenerations.id, approvedGenId)).limit(1);
        const gen = genRows[0];
        if (gen) {
          const pvRows = await db.select().from(screenPromptVersions).where(eq(screenPromptVersions.id, gen.promptVersionId)).limit(1);
          approvedPromptText = pvRows[0]?.promptText ?? null;
        }
      }
      if (!approvedPromptText) throw new Error('No approved prompt found for Screen 1 — cannot extract creative brief');
      await extractAndStoreCreativeBrief(task.videoProjectId, approvedPromptText, task.videoScreenId ?? undefined);
      console.log(`[worker] extract_brief task ${task.id} completed for project ${task.videoProjectId}`);
    } else if (task.taskType === 'analyze_script') {
      // The script breakdown, started by Create Project: the scenes appear when this finishes. The scenes and the typos it found are persisted on the project (video_projects.analysis).
      const analysed = await runScriptAnalysis(task.videoProjectId);
      console.log(`[worker] analyze_script task ${task.id} completed for project ${task.videoProjectId} (${analysed.screens.length} scenes)`);
      const queued = await startScene1AfterAnalysis(task.videoProjectId);
      console.log(`[worker] scene1_candidates for project ${task.videoProjectId}: ${queued ? 'queued' : 'skipped (non-v1 or already queued)'}`);
    } else if (task.taskType === 'scene1_candidates') {
      const r = await runScene1Candidates(task.videoProjectId);
      console.log(`[worker] scene1_candidates task ${task.id} completed for project ${task.videoProjectId} (${r.generationIds.length} takes queued)`);
      await queuePreparation(task.videoProjectId);
    } else if (task.taskType === 'prepare_remaining') {
      // Only saves time later: if it does not work out, the planning after approval does it all.
      const r = await prepareRemaining(task.videoProjectId).catch((err: Error) => { console.warn(`[worker] planning ahead for project ${task.videoProjectId}:`, err.message); return { prepared: false }; });
      console.log(`[worker] prepare_remaining task ${task.id} for project ${task.videoProjectId}: ${r.prepared ? 'ready' : 'not used'}`);
    } else if (task.taskType === 'plan_remaining') {
      const r = await planRemaining(task.videoProjectId);
      console.log(`[worker] plan_remaining task ${task.id} completed for project ${task.videoProjectId} (${r.scenes} scenes, ${r.queued} queued)`);
      // B-roll is chosen after planning, when every scene has its dialogue. Queued while this task still runs, so the video never sees a gap.
      await queueBrollChoice(task.videoProjectId);
    } else if (task.taskType === 'recommend_broll') {
      const [proj] = await db.select({ userId: videoProjects.userId }).from(videoProjects).where(eq(videoProjects.id, task.videoProjectId)).limit(1);
      if (!proj) throw new Error('Project not found');
      const r = await recommendBroll(task.videoProjectId, proj.userId);
      console.log(`[worker] recommend_broll task ${task.id} completed for project ${task.videoProjectId} (${r.applied} placed, skill=${r.skill})`);
    } else if (task.taskType === 'reanalyse_script') {
      // After a project-wide script change: a new analysis is stored; the existing scenes and everything built on them are left as they are.
      const r = await runScriptReanalysis(task.videoProjectId);
      console.log(`[worker] reanalyse_script task ${task.id} completed for project ${task.videoProjectId} (${r.scenes} scenes in the new analysis)`);
    } else if (task.taskType === 'generate_prompt' || task.taskType === 'generate_prompt_video') {
      if (!task.videoScreenId) throw new Error(`${task.taskType} task missing videoScreenId`);
      await generateInitialScreenPrompt(task.videoProjectId, task.videoScreenId);
      console.log(`[worker] ${task.taskType} task ${task.id} completed for screen ${task.videoScreenId}`);
      // A plain prompt task never queues a video (that is the person's Generate Video). A "generate_prompt_video" task is what Generate all queues: its
      // scene's V1 video is queued ONCE (see queueSceneVideoOnce), without waiting for the prompt to be approved.
      if (task.taskType === 'generate_prompt_video') {
        const screenId = task.videoScreenId;
        const q = await db.transaction((tx) => queueSceneVideoOnce(tx as never, screenId));   // under the scene lock: never queued twice
        console.log(`[worker] V1 video for screen ${task.videoScreenId}: ${q.queued ? `queued (gen ${q.generationId})` : `not queued (${q.reason})`}`);
      }
    }
    clearInterval(heartbeat);
    await db.update(promptGenerationTasks).set({ status: 'completed', updatedAt: Date.now(), ...(result ? { errorMessage: result } : {}) }).where(eq(promptGenerationTasks.id, task.id));
  } catch (err: unknown) {
    clearInterval(heartbeat);
    await db.update(promptGenerationTasks).set({ status: 'failed', claimedAt: null, errorMessage: (err instanceof Error ? err.message : String(err)), updatedAt: Date.now() }).where(eq(promptGenerationTasks.id, task.id));
    console.error(`[worker] prompt task ${task.id} (${task.taskType}) failed:`, err);
  }
}

/** One pass of the video jobs (tests drive the worker through this). */
export const processVideoJobs = (deps?: JobDeps) => runVideoPass(deps ?? defaultJobDeps(), flowLimits());

function withTimeout<T>(p: Promise<T>, what: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function shutdown(signal: string): Promise<void> {
  console.log(`[worker] ${signal} received. Releasing lock and exiting.`);
  await stopHelpers();
  await releaseLock();
  await closeLockConnection();
  process.exit(0);
}

// Tests import this module to exercise the queue processing; they must not start the polling loop.
if (!process.env.VITEST) {
  const part = process.env.WORKER_PART as HelperPart | undefined;
  (part ? runPart(part) : main()).catch((err) => {
    console.error('[worker] Fatal error:', err);
    process.exit(1);
  });
}
