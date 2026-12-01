import * as path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
// provider.ts uses STORAGE_DIR ?? './storage'; Vercel/GH Actions cwd is read-only so we default to /tmp
process.env.STORAGE_DIR ??= '/tmp';

import { acquireLock, releaseLock, closeLockConnection } from './lock';
import { processPendingCompilation, recoverStaleCompilations, lastCompileUsedWhisper } from './compilation';
import { logStartupMemory, safely } from './container-memory';
import { validateEnv } from '../lib/startup-checks';
import { db } from '../db';
import {
  videoGenerations,
  promptGenerationTasks, videoProjects,
  videoScreens,
  screenPromptVersions,
  adminSettings,
} from '../db/schema.pg';
import { eq, inArray, isNull, lt, and } from 'drizzle-orm';
import {
  extractAndStoreCreativeBrief,
  generateInitialScreenPrompt,
  queueSceneVideoOnce,
} from '../services/video-workflow';
import { runScriptAnalysis, runScriptReanalysis } from '../services/script-analysis';
import { defaultJobDeps, flowLimits, jobCounts, recoverVideoJobs, runVideoPass, type JobDeps } from '../services/video-jobs';
import { defaultUpscaleDeps, recoverUpscaleJobs, runUpscalePass, upscaleLimits } from '../services/upscale-jobs';
import { onUpscaleCompleted, productionSweep } from '../services/production-pipeline';
import { startStudioWorker, stopStudioWorker, withTimeout } from './studio';
import { processOverlayIngest } from './overlay-ingest';
import { processCharacterClips } from './character-clips';

import { registerIdentityProvider, type ImageProvider } from '../lib/broll-v1/nano-banana';
import { videoWorkDisabled } from '../lib/local-safety';
import { useapiProvider } from '../providers/useapi/provider';
import { defaultBrollDeps, recommendBroll, runCharacterTakePass } from '../services/broll-v1';
import { editSweep } from '../services/auto-edit';
import { preloadWhisper } from '../lib/edit/audio';
import { autoEditEnabled } from '../services/auto-edit-gate';
import { setBrollRecommender } from '../lib/broll-v1/skill';
import { createClaudeBrollRecommender } from '../lib/broll-v1/recommender';
import { applyScriptChange } from '../services/script-change';
import { planRemaining, retrySweep, runScene1Candidates, startScene1AfterAnalysis } from '../services/scene-production';
import { applySweep, settleExports, v1Sweep } from '../services/first-cut';
import { isVideoProjectDeleted, PROJECT_DELETED_MESSAGE } from '../lib/project-deletion';
const POLL_INTERVAL_MS = 5_000;
const PROMPT_TASK_LEASE_MS = 10 * 60 * 1000;   // 10 min — enough for a Claude call
const LOCK_RETRY_MS = 5_000;
const LOCK_WAIT_MS = 10 * 60 * 1000;
const SHUTDOWN_DRAIN_MS = 25_000;      // the host allows 30 s after SIGTERM
const HEARTBEAT_MS = 2 * 60 * 1000;              // renew lease every 2 min

/**
 * WORKER_ROLES (comma list of: prompts, video, upscale, compile, broll, studio; default: all) lets processes split the work. Compilation runs FFmpeg
 * synchronously, which blocks its whole process while it runs, so a deployment that makes many videos should run a second process with
 * WORKER_ROLES=compile and give the first one WORKER_ROLES=prompts,video,broll,studio. Without the variable this is one process doing everything.
 */
const ALL_ROLES = ['prompts', 'video', 'upscale', 'compile', 'broll', 'studio'] as const;
type Role = (typeof ALL_ROLES)[number];
const requestedRoles = (env: NodeJS.ProcessEnv = process.env): Role[] | 'all' => {
  const raw = (env.WORKER_ROLES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (raw.length === 0 || raw.includes('all')) return 'all';
  return raw.filter((r): r is Role => (ALL_ROLES as readonly string[]).includes(r));
};

export async function main(): Promise<void> {
  if (registerIdentityProvider(useapiProvider as unknown as ImageProvider)) console.log('[worker] character replacement: Nano Banana Pro (output not yet validated).');
  validateEnv();
  if (process.env.ANTHROPIC_API_KEY) setBrollRecommender(createClaudeBrollRecommender());

  const wanted = requestedRoles();
  let roles: Role[];
  if (wanted === 'all') {
    // During a deploy the old worker still holds the lock, and the host only stops it once this one stays up: wait, do not exit.
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (!(await acquireLock())) {
      if (Date.now() > deadline) { console.log('[worker] Another worker still holds the advisory lock. Exiting.'); process.exit(0); }
      console.log('[worker] Another worker holds the advisory lock. Waiting for it to stop.');
      await sleep(LOCK_RETRY_MS);
    }
    roles = [...ALL_ROLES];
  } else {
    roles = [];
    for (const r of wanted) if (await acquireLock(BigInt(100 + ALL_ROLES.indexOf(r)))) roles.push(r); else console.log(`[worker] Role "${r}" is already running elsewhere; skipping it.`);
    if (roles.length === 0) { console.log('[worker] Every requested role is already running. Exiting.'); process.exit(0); }
  }

  console.log(`[worker] Lock acquired. Roles: ${roles.join(', ')}.`);
  safely(() => logStartupMemory()); // measurement only

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  if (roles.includes('prompts')) await recoverStalePromptTasks();
  if (roles.includes('video')) { const r = await recoverVideoJobs(Date.now(), { staleSubmittingMs: 0 }); console.log(`[worker] Video job recovery: ${r.unknown} unconfirmed, ${r.redownload} to download again, ${r.expired} expired (none resubmitted).`); }
  if (roles.includes('upscale')) { const r = await recoverUpscaleJobs(Date.now(), { staleSubmittingMs: 0 }); console.log(`[worker] Upscale job recovery: ${r.unknown} unconfirmed, ${r.redownload} to download again, ${r.expired} expired (none resubmitted).`); }
  if (roles.includes('compile')) await recoverStaleCompilations();
  // Each kind of work has its own loop: a slow model call, a provider status check or an encode never holds up the others
  // (the compile loop's FFmpeg does block this process while it runs: see WORKER_ROLES above).
  // Whisper (~150-200 MB) is loaded on first use, not at startup, to stay within the 512 MB instance limit.
  if (roles.includes('studio')) startStudioWorker();
  if (roles.includes('broll')) void runBrollLoop();
  if (roles.includes('video')) void runVideoLoop();
  if (roles.includes('upscale')) void runUpscaleLoop();
  if (roles.includes('prompts')) void runPromptLoop();
  if (roles.includes('compile')) void runCompileLoop();
  setInterval(() => { void reportStuckWork().catch(() => {}); }, 5 * 60_000).unref();
  await new Promise<void>(() => {});   // the loops run for the life of the process
}

async function recoverStalePromptTasks(): Promise<void> {
  const now = Date.now();
  // Prompt generation tasks claimed but not progressed past their lease go back to pending (a model call is safe to repeat; no provider job exists).
  await db.update(promptGenerationTasks).set({ status: 'pending', claimedAt: null, updatedAt: now })
    .where(and(eq(promptGenerationTasks.status, 'processing'), lt(promptGenerationTasks.claimedAt, now - PROMPT_TASK_LEASE_MS)));
  // Video generations are NOT recovered here: they are never put back in the queue (that could submit a paid job twice). See recoverVideoJobs.
  console.log('[worker] Stale prompt task recovery complete.');
}

let stopping = false;
/** Passes running right now. A shutdown waits for them (bounded), so an answer already on its way from a provider is saved. */
const activePasses = new Set<Promise<unknown>>();
export async function drainPasses(limitMs = SHUTDOWN_DRAIN_MS): Promise<number> {
  stopping = true;
  await Promise.race([Promise.allSettled([...activePasses]), new Promise((r) => setTimeout(r, limitMs).unref?.())]);
  return activePasses.size;
}
export const resumePassesForTests = () => { stopping = false; };

/** Work that has waited or run far longer than normal, said out loud. Reads only. */
export async function reportStuckWork(now = Date.now()): Promise<{ queued: number[]; unfinished: number[] }> {
  const rows = await db.select({ id: videoGenerations.id, status: videoGenerations.status, createdAt: videoGenerations.createdAt }).from(videoGenerations)
    .where(inArray(videoGenerations.status, ['queued', 'submitting', 'pending', 'processing', 'downloading']));
  const queued = rows.filter((r) => r.status === 'queued' && now - r.createdAt > 15 * 60_000).map((r) => r.id);
  const unfinished = rows.filter((r) => r.status !== 'queued' && now - r.createdAt > 30 * 60_000).map((r) => r.id);
  if (queued.length || unfinished.length) console.warn(`[worker] STUCK_WORK queued>15m: [${queued.join(',')}] unfinished>30m: [${unfinished.join(',')}]`);
  return { queued, unfinished };
}

const guardedLoop = async (name: string, everyMs: () => number, work: () => Promise<unknown>): Promise<void> => {
  console.log(`[worker] ${name} loop started.`);
  while (!stopping) {
    const watchdog = setInterval(() => console.warn(`[worker] ${name}: pass still running after 20 s`), 20_000);
    const pass = work();
    activePasses.add(pass);
    try { await pass; }
    catch (err) { console.error(`[worker] ${name} error (continuing):`, (err as Error).message); }
    finally { clearInterval(watchdog); activePasses.delete(pass); }
    await sleep(everyMs());
  }
};

/** Prompt tasks (script breakdown, brief, scene prompts): model calls, a few at a time. */
const runPromptLoop = () => guardedLoop('prompt', () => 2_000, () => processPromptTasks());
/** Scene videos: submit, check and download run side by side within the provider limits (services/video-jobs.ts). Quiet passes sleep longer. */
let videoBusy = false;
const runVideoLoop = () => guardedLoop('video', () => (videoBusy ? 1_500 : POLL_INTERVAL_MS), async () => {
  if (videoWorkDisabled()) { videoBusy = false; return; }
  const r = await runVideoPass(defaultJobDeps(), flowLimits());
  videoBusy = r.submitted + r.polled > 0;
  if (videoBusy) { const c = await jobCounts(); console.log(`[worker] video pass: submitted ${r.submitted}, checked ${r.polled}; queued ${c.queued ?? 0}, at provider ${(c.submitting ?? 0) + (c.pending ?? 0) + (c.processing ?? 0)}, downloading ${c.downloading ?? 0}`); }
});
/** 1080p upscaling of the selected clips: its own loop and role, so it never holds a generation, status check or compile. */
let upscaleBusy = false;
const runUpscaleLoop = () => guardedLoop('upscale', () => (upscaleBusy ? 1_500 : POLL_INTERVAL_MS), async () => {
  if (videoWorkDisabled()) { upscaleBusy = false; return; }
  const r = await runUpscalePass(defaultUpscaleDeps(), upscaleLimits(), onUpscaleCompleted);
  upscaleBusy = r.submitted + r.polled > 0;
});
/** Final compilations. First the sweep (a started project whose clips are all ready and upscaled gets its ONE automatic compilation), then the oldest waiting one. */
const runCompileLoop = () => guardedLoop('compile', () => POLL_INTERVAL_MS, async () => {
  if (videoWorkDisabled()) return;
  await productionSweep();
  await retrySweep();
  await editSweep();
  await v1Sweep();
  await applySweep();
  await settleExports();
  await processPendingCompilation();
  // Whisper (~150-200 MB) is not unloadable in Node. Exit so Render restarts us with clean memory.
  if (lastCompileUsedWhisper()) { console.log('[worker] Whisper was used; exiting for clean memory on restart.'); process.exit(0); }
});

/**
 * Library clips (prepared for the timeline) and Character B-roll videos (sent to the video model, polled, stored). They run on their own loop,
 * and each pass has a time limit, so one database call that never answers becomes a logged error and the next pass tries again.
 */
async function runBrollLoop(): Promise<void> {
  console.log('[worker] B-roll loop started.');
  let lastLogged: string | undefined; let lastLoggedAt = 0;
  while (true) {
    let reason = 'idle (nothing to do)';
    if (videoWorkDisabled()) { await sleep(POLL_INTERVAL_MS * 6); continue; }
    try {
      const prepared = await withTimeout(processOverlayIngest(), 'preparing library clips', 120_000);
      const handled = await withTimeout(processCharacterClips(), 'the Character video pass', 120_000);
      await withTimeout(runCharacterTakePass(defaultBrollDeps(useapiProvider)), 'the V1 character take pass', 120_000);
      if (prepared || handled) reason = 'handled work';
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

const PROMPT_CONCURRENCY = Math.max(1, parseInt(process.env.PROMPT_CONCURRENCY ?? '3', 10) || 3);

let lastPromptRecoveryAt = 0;
export async function processPromptTasks(): Promise<void> {
  const now0 = Date.now();
  if (now0 - lastPromptRecoveryAt >= PROMPT_TASK_LEASE_MS) {
    lastPromptRecoveryAt = now0;
    await recoverStalePromptTasks();
  }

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

  // Prompt tasks run a few at a time (each is a model call), so "Generate all" writes the prompts of a whole project in parallel instead of one per tick.
  // A scene's prompt waits for the project's creative brief while one is being extracted.
  const isPrompt = (t: string) => t === 'generate_prompt' || t === 'generate_prompt_video';
  const runnable: typeof tasks = [];
  for (const task of tasks) {
    if (runnable.length >= PROMPT_CONCURRENCY) break;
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
  await Promise.all(runnable.map((task) => runPromptTask(task)));
}

async function runPromptTask(task: typeof promptGenerationTasks.$inferSelect): Promise<void> {
  // Heartbeat interval: renew claimedAt while Claude is running
  const heartbeat = setInterval(async () => {
    await db.update(promptGenerationTasks).set({ claimedAt: Date.now(), updatedAt: Date.now() }).where(eq(promptGenerationTasks.id, task.id));
  }, HEARTBEAT_MS);
  try {
    // Never spend a model call on a deleted project (a request already on its way can queue a task just after the delete).
    if (await isVideoProjectDeleted(task.videoProjectId)) throw new Error(PROJECT_DELETED_MESSAGE);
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
      await startScene1AfterAnalysis(task.videoProjectId);
      console.log(`[worker] analyze_script task ${task.id} completed for project ${task.videoProjectId} (${analysed.screens.length} scenes)`);
    } else if (task.taskType === 'scene1_candidates') {
      const r = await runScene1Candidates(task.videoProjectId);
      console.log(`[worker] scene1_candidates task ${task.id} queued takes ${r.generationIds.join(', ')} for project ${task.videoProjectId}`);
    } else if (task.taskType === 'plan_remaining') {
      const r = await planRemaining(task.videoProjectId);
      // B-roll is optional and recommended by the skill once the scenes are known; with no skill registered this does nothing.
      const [owner] = await db.select({ userId: videoProjects.userId }).from(videoProjects).where(eq(videoProjects.id, task.videoProjectId)).limit(1);
      await recommendBroll(task.videoProjectId, owner.userId).catch((err) => console.warn(`[worker] B-roll recommendation failed for project ${task.videoProjectId}:`, (err as Error).message));
      console.log(`[worker] plan_remaining task ${task.id}: ${r.scenes} scenes, ${r.queued} takes queued for project ${task.videoProjectId}`);
    } else if (task.taskType === 'script_change') {
      const r = await applyScriptChange(task.videoProjectId);
      console.log(`[worker] script_change task ${task.id} for project ${task.videoProjectId}: ${r.unchanged} unchanged, ${r.rewritten} rewritten, ${r.added} added, ${r.setAside} set aside`);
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;                                  // a second signal must not cut the wait short
  shuttingDown = true;
  console.log(`[worker] ${signal} received. Finishing the running passes, then exiting.`);
  const left = await drainPasses();
  if (left > 0) console.warn(`[worker] ${left} pass(es) still running at shutdown. Any submission without an answer will be marked unconfirmed and not re-sent.`);
  // Hand back claimed Studio images before the process ends, but never let that hold up the shutdown (at most 5 s).
  await Promise.race([stopStudioWorker().catch(() => {}), sleep(5_000)]);
  await releaseLock();
  await closeLockConnection();
  process.exit(0);
}

// Tests import this module to exercise the queue processing; they must not start the polling loop.
if (!process.env.VITEST) {
  main().catch((err) => {
    console.error('[worker] Fatal error:', err);
    process.exit(1);
  });
}
