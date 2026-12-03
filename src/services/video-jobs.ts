/**
 * Scene video generation as persistent, phase-aware jobs. Everything lives in `video_generations` (migration 0030); there is no second queue.
 *
 *   queued ─claim─► submitting ─provider answered─► pending (accepted) ─started─► processing ─completed─► downloading ─stored─► completed
 *      ▲                │ 429 / 503 (nothing accepted)                                   │ failed at provider                     │ stored file failed
 *      └── back-off ────┘                                                                └──────────────► failed ◄────────────────┘
 *                       └ no answer at all ─► submit_unknown (NEVER resubmitted automatically; a person decides)
 *
 * Rules that keep paid work from being duplicated:
 *   - A request only ever QUEUES a row (inside one transaction that locks the scene). The worker, not the request, talks to the provider.
 *   - A row moves queued → submitting with ONE atomic UPDATE ... WHERE status = 'queued'; two workers cannot both win it.
 *   - Recovery never turns an in-flight row back into 'queued'. A row that was 'submitting' when the worker died becomes 'submit_unknown'.
 *   - A provider job that already has a job id is only ever polled / downloaded again, never submitted again.
 * Capacity: provider limits are shared by every worker because the in-flight count is read from the database under an advisory lock.
 * Fairness: queued rows are taken round-robin across projects (then oldest first), so one project cannot monopolise the capacity.
 */
import { withStillCamera } from '@/lib/video/still-camera';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { generationBatches, screenPromptVersions, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { getStorage } from '@/lib/object-store';
import { storeGeneratedVideo } from '@/lib/object-store/generated-video';
import { useapiProvider } from '@/providers/useapi/provider';
import type { VideoGenerationProvider } from '@/providers/useapi/interface';
import { AuthenticationError, ConfigurationError, OutputExpiredError, PermanentDownloadError, RateLimitError, SubmissionOutcomeUnknownError, UnexpectedProviderError } from '@/providers/useapi/errors';
import { checkDuration, flowModel, flowResolution } from '@/providers/useapi/models';
import { ACTIVE_STATUSES } from '@/lib/generation-status';
import { reserveBudget } from '@/lib/studio/budget';

// ── Configuration (provider-aware; every value can be set from the environment) ─────────────────────────────────────────

const int = (v: string | undefined, d: number, min = 1): number => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) && n >= min ? n : d; };
/**
 * Defaults are deliberately conservative: the useapi.net documentation gives NO per-account concurrency figure. It says only that up to 50 Google Flow
 * accounts can be connected, that a 429 means "no account can take the job right now", and (USER_REQUESTS_THROTTLED) to "run fewer parallel requests".
 * So the in-flight ceiling is a setting to raise with evidence from the metrics, not a number to trust.
 */
export const flowLimits = (env: NodeJS.ProcessEnv = process.env) => ({
  /** Videos submitted at once in one pass. */
  submitConcurrency: int(env.FLOW_SUBMIT_CONCURRENCY, 3),
  /** Videos that may be at the provider at once (submitting + accepted + processing), across ALL workers. */
  maxInFlight: int(env.FLOW_MAX_INFLIGHT, 10),
  /** Status checks made at once in one pass. */
  pollConcurrency: int(env.FLOW_POLL_CONCURRENCY, 6),
  /** Finished videos downloaded and stored at once (memory-bound on a small worker). */
  downloadConcurrency: int(env.VIDEO_DOWNLOAD_CONCURRENCY, 2),
  /** Submissions refused by the provider (429 / 503) before a generation is given up. */
  maxSubmitAttempts: int(env.FLOW_MAX_SUBMIT_ATTEMPTS, 8),
  /** A job that has not finished this long after it was accepted is failed (Omni typically finishes in 60-180 s). */
  jobMaxAgeMs: int(env.FLOW_JOB_MAX_AGE_MS, 45 * 60_000),
  /** A submission whose outcome is unknown waits this long for a person, then is marked failed (never resubmitted). */
  unknownGraceMs: int(env.FLOW_UNKNOWN_GRACE_MS, 30 * 60_000),
  /** A download that has not finished this long after it started is treated as abandoned and started again (the job is NOT resubmitted). */
  downloadLeaseMs: int(env.VIDEO_DOWNLOAD_LEASE_MS, 10 * 60_000),
  /** Poll errors in a row before the status is declared unreadable. */
  maxPollErrors: int(env.FLOW_MAX_POLL_ERRORS, 40),
});

export { ACTIVE_STATUSES, PROVIDER_STATUSES, isActiveStatus } from '@/lib/generation-status';

// ── Pure policies (tested on their own) ───────────────────────────────────────────────────────────────────────────────

export { backoffMs, nextPollDelayMs } from '@/services/job-policy';
import { backoffMs, nextPollDelayMs, semaphore } from '@/services/job-policy';
import { onTakeCompleted } from '@/services/first-cut';
import { onTakeFailed } from '@/services/scene-production';
import { isVideoProjectDeleted, PROJECT_DELETED_MESSAGE } from '@/lib/project-deletion';

// ── Queueing (what a request does: no provider call, no download) ─────────────────────────────────────────────────────

type Handle = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>;

export interface GenerationParams { durationSeconds: number; aspectRatio: 'portrait'; resolution: string; model: string; priority?: number; origin?: string }

const requestParams = (durationSeconds: number, extra: Partial<GenerationParams> = {}): GenerationParams => ({ durationSeconds, aspectRatio: 'portrait', resolution: flowResolution(), model: flowModel(), ...extra });

export class QueueError extends Error { constructor(message: string, public readonly status = 422, public readonly code = 'invalid') { super(message); } }

/** Duration for a scene when none is given: the scene's own (from the analysis), else VIDEO_DEFAULT_DURATION. Always checked against the model. */
export function defaultDuration(screenSeconds: number | null | undefined, env: NodeJS.ProcessEnv = process.env): number {
  return screenSeconds ?? int(env.VIDEO_DEFAULT_DURATION, 8);
}

async function lockScreen(h: Handle, screenId: number) {
  const [s] = await h.select({ id: videoScreens.id, projectId: videoScreens.videoProjectId }).from(videoScreens).where(eq(videoScreens.id, screenId)).for('update');
  // Every new video job passes through here (single, candidates, generate all, retry): nothing is queued for a deleted project.
  if (s && await isVideoProjectDeleted(s.projectId, h)) throw new QueueError(PROJECT_DELETED_MESSAGE, 404, 'project_deleted');
}

async function insertQueued(h: Handle, screen: { id: number }, promptVersionId: number, params: GenerationParams, batchId: number | null, now: number): Promise<number> {
  const [row] = await h.insert(videoGenerations).values({
    videoScreenId: screen.id, promptVersionId, jobId: null, status: 'queued', videoStoragePath: null, durationSeconds: params.durationSeconds,
    batchId, model: params.model, provider: 'useapi-google-flow', params, attempts: 0, createdAt: now, updatedAt: now,
  }).returning({ id: videoGenerations.id });
  return row.id;
}

/**
 * Queues ONE video of a scene from a prompt version. Safe to call twice: while a generation of the same scene, prompt and duration is still queued or
 * running, the existing one is returned (nothing new, nothing paid). A finished or failed one never blocks a deliberate new generation.
 */
export async function queueSceneGeneration(input: { screenId: number; promptVersionId: number; durationSeconds?: number; userId?: string; priority?: number; origin?: string; dedupe?: boolean; /** generations that do not count as "already running" (the one being retried by a person) */ ignoreIds?: number[] }, handle?: Handle): Promise<{ generationId: number; deduped: boolean; params: GenerationParams }> {
  const run = async (h: Handle) => {
    await lockScreen(h, input.screenId);
    const [screen] = await h.select().from(videoScreens).where(eq(videoScreens.id, input.screenId)).limit(1);
    if (!screen) throw new QueueError('Scene not found.', 404, 'scene_not_found');
    const [pv] = await h.select({ id: screenPromptVersions.id, videoScreenId: screenPromptVersions.videoScreenId }).from(screenPromptVersions).where(eq(screenPromptVersions.id, input.promptVersionId)).limit(1);
    if (!pv || pv.videoScreenId !== screen.id) throw new QueueError('Prompt version not found for this scene.', 404, 'prompt_not_found');
    const seconds = input.durationSeconds ?? defaultDuration(screen.durationSeconds);
    const params = requestParams(seconds, { priority: input.priority ?? 0, origin: input.origin ?? 'single' });
    const ok = checkDuration(params.model, seconds);
    if (!ok.ok) throw new QueueError(ok.reason, 422, 'invalid_duration');
    if (input.dedupe !== false) {
      const live = await h.select({ id: videoGenerations.id, params: videoGenerations.params }).from(videoGenerations)
        .where(and(eq(videoGenerations.videoScreenId, screen.id), eq(videoGenerations.promptVersionId, pv.id), inArray(videoGenerations.status, [...ACTIVE_STATUSES])));
      const same = live.find((g) => !(input.ignoreIds ?? []).includes(g.id) && ((g.params as { durationSeconds?: number } | null)?.durationSeconds ?? seconds) === seconds);
      if (same) return { generationId: same.id, deduped: true, params };
    }
    if (input.origin === 'edit_retry') {
      const limit = parseInt(process.env.V1_GENERATION_BUDGET ?? '', 10);
      if (Number.isFinite(limit) && limit > 0) {
        const slot = await reserveBudget('v1_gen_retry', limit);
        if (!slot.ok) throw new QueueError('The automatic retry budget for this hour has been used up. Try again later.', 429, 'budget_exceeded');
      }
    }
    return { generationId: await insertQueued(h, screen, pv.id, params, null, Date.now()), deduped: false, params };
  };
  return handle ? run(handle) : db.transaction((tx) => run(tx as unknown as Handle));
}

/**
 * A candidate batch: several generations of the SAME scene, from the SAME prompt version and master reference image, that differ only in duration.
 * The prompt is never rewritten per candidate. Each candidate succeeds or fails on its own. `durations` come from the caller (the rule for choosing
 * them belongs to the updated UGC skill, see lib/video/candidates.ts); every duration is checked against what the model documents before anything is queued.
 */
export async function queueCandidateBatch(input: { screenId: number; promptVersionId: number; durations: number[]; userId?: string; recommendedSeconds?: number }): Promise<{ batchId: number; generationIds: number[]; deduped: boolean }> {
  const distinct = [...new Set(input.durations)];
  if (distinct.length === 0 || distinct.length > 6) throw new QueueError('A candidate batch needs between 1 and 6 different durations.', 422, 'invalid_batch');
  return db.transaction(async (tx) => {
    const h = tx as unknown as Handle;
    await lockScreen(h, input.screenId);
    const [screen] = await h.select().from(videoScreens).where(eq(videoScreens.id, input.screenId)).limit(1);
    if (!screen) throw new QueueError('Scene not found.', 404, 'scene_not_found');
    const [pv] = await h.select({ id: screenPromptVersions.id, videoScreenId: screenPromptVersions.videoScreenId }).from(screenPromptVersions).where(eq(screenPromptVersions.id, input.promptVersionId)).limit(1);
    if (!pv || pv.videoScreenId !== screen.id) throw new QueueError('Prompt version not found for this scene.', 404, 'prompt_not_found');
    const model = flowModel();
    for (const d of distinct) { const ok = checkDuration(model, d); if (!ok.ok) throw new QueueError(ok.reason, 422, 'invalid_duration'); }
    // The same request twice (a double click, a retried call) returns the batch that is already queued / running instead of making a second one.
    const active = await h.select({ id: videoGenerations.id, batchId: videoGenerations.batchId, params: videoGenerations.params }).from(videoGenerations)
      .where(and(eq(videoGenerations.videoScreenId, screen.id), eq(videoGenerations.promptVersionId, pv.id), inArray(videoGenerations.status, [...ACTIVE_STATUSES]), sql`${videoGenerations.batchId} is not null`));
    const byBatch = new Map<number, number[]>();
    for (const g of active) byBatch.set(g.batchId!, [...(byBatch.get(g.batchId!) ?? []), (g.params as { durationSeconds?: number } | null)?.durationSeconds ?? -1]);
    for (const [batchId, ds] of byBatch) {
      if ([...new Set(ds)].sort((a, b) => a - b).join() === [...distinct].sort((a, b) => a - b).join()) return { batchId, generationIds: active.filter((g) => g.batchId === batchId).map((g) => g.id), deduped: true };
    }
    const now = Date.now();
    const [batch] = await h.insert(generationBatches).values({ videoScreenId: screen.id, promptVersionId: pv.id, kind: 'candidates', params: { durations: distinct, recommendedSeconds: input.recommendedSeconds ?? null }, createdBy: input.userId ?? null, createdAt: now }).returning({ id: generationBatches.id });
    const generationIds: number[] = [];
    for (const d of distinct) generationIds.push(await insertQueued(h, screen, pv.id, requestParams(d, { priority: 10, origin: 'candidates' }), batch.id, now));
    return { batchId: batch.id, generationIds, deduped: false };
  });
}

// ── Claiming (atomic) ─────────────────────────────────────────────────────────────────────────────────────────────────

const SUBMIT_LOCK = 7_300_001;
const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []));
/** Provider-wide pause after a 429 (in this process; each refused row also carries its own next_attempt_at, which is what survives a restart). */
let cooldownUntil = 0;
export const providerCooldownUntil = () => cooldownUntil;
export const resetProviderCooldownForTests = () => { cooldownUntil = 0; };

/** Takes up to `limit` queued rows (never more than the in-flight ceiling allows) and marks them 'submitting' in one atomic step. Returns their ids. */
export async function claimForSubmit(limit: number, now = Date.now(), limits = flowLimits()): Promise<number[]> {
  if (now < cooldownUntil) return [];
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SUBMIT_LOCK})`);
    const inflight = Number(rowsOf(await tx.execute(sql`select count(*)::int as n from video_generations where status in ('submitting','pending','processing')`))[0]?.n ?? 0);
    const room = Math.min(limit, limits.maxInFlight - inflight);
    if (room <= 0) return [];
    const picked = rowsOf(await tx.execute(sql`
      select id from (
        select g.id, g.created_at,
               coalesce((g.params->>'priority')::int, 0) as prio,
               row_number() over (partition by s.video_project_id order by coalesce((g.params->>'priority')::int, 0) desc, g.created_at, g.id) as rn
        from video_generations g join video_screens s on s.id = g.video_screen_id
        where g.status = 'queued' and (g.next_attempt_at is null or g.next_attempt_at <= ${now})
          and not exists (select 1 from video_projects p where p.id = s.video_project_id and p.archived_at < 0)
      ) q order by rn, prio desc, created_at, id limit ${room}`)).map((r) => Number(r.id));
    if (picked.length === 0) return [];
    const won = await tx.update(videoGenerations).set({ status: 'submitting', claimedAt: now, attempts: sql`${videoGenerations.attempts} + 1`, updatedAt: now })
      .where(and(inArray(videoGenerations.id, picked), eq(videoGenerations.status, 'queued'))).returning({ id: videoGenerations.id });
    return won.map((r) => r.id);
  });
}

/** Takes up to `limit` accepted jobs whose status check is due and pushes their next check out (a lease), so two workers never check the same job at once. */
export async function claimForPoll(limit: number, now = Date.now()): Promise<number[]> {
  const due = await db.select({ id: videoGenerations.id }).from(videoGenerations)
    .where(and(inArray(videoGenerations.status, ['pending', 'processing']), sql`${videoGenerations.jobId} is not null`, sql`coalesce(${videoGenerations.nextPollAt}, 0) <= ${now}`))
    .orderBy(sql`coalesce(${videoGenerations.nextPollAt}, 0)`, videoGenerations.id).limit(limit);
  if (due.length === 0) return [];
  const won = await db.update(videoGenerations).set({ nextPollAt: now + 60_000, updatedAt: now })
    .where(and(inArray(videoGenerations.id, due.map((d) => d.id)), inArray(videoGenerations.status, ['pending', 'processing']), sql`coalesce(${videoGenerations.nextPollAt}, 0) <= ${now}`)).returning({ id: videoGenerations.id });
  return won.map((r) => r.id);
}

// ── Worker stages ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface JobDeps {
  provider: VideoGenerationProvider;
  now: () => number;
  rng: () => number;
  /** Stores a downloaded file and returns its storage path. */
  store: (tempPath: string, screenId: number, generationId: number) => Promise<string>;
  /** Makes the reference image available to the provider once per project. */
  ensureReference: (projectId: number, provider: VideoGenerationProvider) => Promise<string>;
}

export const defaultJobDeps = (): JobDeps => ({ provider: useapiProvider, now: () => Date.now(), rng: Math.random, store: storeGeneratedVideo, ensureReference: ensureReferenceImage });

const refUploads = new Map<number, Promise<string>>();
/** The master reference image is uploaded to the provider ONCE per project and its media id is kept (video_projects.base_image_media_id). */
export async function ensureReferenceImage(projectId: number, provider: VideoGenerationProvider): Promise<string> {
  const [p0] = await db.select({ id: videoProjects.baseImageMediaId }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (p0?.id) return p0.id;
  const running = refUploads.get(projectId);
  if (running) return running;
  const job = (async () => {
    const [p] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
    if (!p) throw new Error(`Video project ${projectId} not found`);
    if (p.baseImageMediaId) return p.baseImageMediaId;
    const bucket = process.env.SUPABASE_BUCKET_UPLOADS || 'uploads';
    const buffer = await getStorage().download(bucket as 'uploads', p.baseImagePath);
    const tmp = path.join('/tmp', `${crypto.randomBytes(8).toString('hex')}-${path.basename(p.baseImagePath)}`);
    fs.writeFileSync(tmp, buffer);
    try {
      const ext = p.baseImagePath.split('.').pop()?.toLowerCase() ?? '';
      const up = await provider.uploadReferenceImage({ imagePath: tmp, contentType: ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as Record<string, string>)[ext] ?? 'image/jpeg', email: process.env.GOOGLE_FLOW_EMAIL! });
      // Only the first writer wins; a second upload (another process) is harmless and its id is simply not kept.
      await db.update(videoProjects).set({ baseImageMediaId: up.mediaGenerationId, updatedAt: Date.now() }).where(and(eq(videoProjects.id, projectId), sql`${videoProjects.baseImageMediaId} is null`));
      const [after] = await db.select({ id: videoProjects.baseImageMediaId }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
      return after?.id ?? up.mediaGenerationId;
    } finally { fs.unlink(tmp, () => {}); }
  })().finally(() => refUploads.delete(projectId));
  refUploads.set(projectId, job);
  return job;
}

const mergeMetrics = (m: unknown, add: Record<string, number | string | null>) => ({ ...((m as Record<string, unknown> | null) ?? {}), ...add });

/** Sends one claimed generation to the provider. Never throws: every outcome is written to the row. */
export async function submitOne(id: number, deps: JobDeps = defaultJobDeps(), limits = flowLimits()): Promise<void> {
  const [gen] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, id)).limit(1);
  if (!gen || gen.status !== 'submitting') return;
  const t0 = deps.now();
  const [[screen], [pv]] = await Promise.all([db.select().from(videoScreens).where(eq(videoScreens.id, gen.videoScreenId)).limit(1), db.select().from(screenPromptVersions).where(eq(screenPromptVersions.id, gen.promptVersionId)).limit(1)]);
  const fail = (message: string) => db.update(videoGenerations).set({ status: 'failed', errorMessage: message.slice(0, 500), claimedAt: null, finishedAt: deps.now(), updatedAt: deps.now() }).where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'submitting')));
  if (!screen || !pv) { await fail('Missing related records'); return; }
  const params = (gen.params as GenerationParams | null) ?? requestParams(gen.durationSeconds ?? defaultDuration(screen.durationSeconds));
  try {
    const referenceImageMediaId = process.env.MOCK_USEAPI === 'true' ? 'mock-media-id' : await deps.ensureReference(screen.videoProjectId, deps.provider);
    const res = await deps.provider.submitGeneration({ prompt: withStillCamera(pv.promptText), model: params.model, referenceImageMediaId, duration: params.durationSeconds, aspectRatio: params.aspectRatio, resolution: params.resolution, correlationId: `gen-${id}-a${gen.attempts}` });
    const now = deps.now();
    await db.update(videoGenerations).set({
      jobId: res.jobId, status: 'pending', submittedAt: now, claimedAt: null, errorMessage: null, nextPollAt: now + nextPollDelayMs(0, 0), updatedAt: now,
      metrics: mergeMetrics(gen.metrics, { queueWaitMs: t0 - gen.createdAt, submitMs: now - t0, pollCount: 0, submitAttempts: gen.attempts }),
    }).where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'submitting')));
  } catch (err) {
    const now = deps.now();
    if (err instanceof RateLimitError) {
      cooldownUntil = Math.max(cooldownUntil, now + Math.min(err.retryAfterMs, 5 * 60_000));
      if (gen.attempts >= limits.maxSubmitAttempts) { await fail(`The video provider kept refusing the request (${err.message}). Try again later.`); return; }
      // Nothing was accepted: back to the queue with a growing, jittered delay (never "every tick"), and the row remembers how many times it was refused.
      await db.update(videoGenerations).set({ status: 'queued', claimedAt: null, nextAttemptAt: now + backoffMs(gen.attempts, err.retryAfterMs, deps.rng), errorMessage: err.message.slice(0, 300), updatedAt: now })
        .where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'submitting')));
      return;
    }
    if (err instanceof SubmissionOutcomeUnknownError) {
      await db.update(videoGenerations).set({ status: 'submit_unknown', errorMessage: err.message.slice(0, 500), updatedAt: now }).where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'submitting')));
      return;
    }
    if (err instanceof AuthenticationError) { await fail('Video provider authentication failed. Check USEAPI_TOKEN.'); return; }
    if (err instanceof ConfigurationError) { await fail('Google Flow is not configured or the Google session has expired.'); return; }
    if (err instanceof UnexpectedProviderError) { await fail(`The video provider rejected the request (${err.httpStatus}): ${err.message}`); return; }
    // Anything else happened before or while talking to the provider and cannot be classified: treat the outcome as unknown, never as "not sent".
    await db.update(videoGenerations).set({ status: 'submit_unknown', errorMessage: `Could not confirm the submission: ${(err as Error).message}`.slice(0, 500), updatedAt: now }).where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'submitting')));
  }
}

/** Checks one accepted job. On completion the video is downloaded and stored right away (provider links expire after about 6 hours). */
export async function pollOne(id: number, deps: JobDeps = defaultJobDeps(), limits = flowLimits()): Promise<void> {
  const [gen] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, id)).limit(1);
  if (!gen || !gen.jobId || !['pending', 'processing'].includes(gen.status)) return;
  const metrics = (gen.metrics as Record<string, number> | null) ?? {};
  const now0 = deps.now();
  const age = now0 - (gen.submittedAt ?? gen.createdAt);
  const again = (set: Partial<typeof videoGenerations.$inferInsert>, extra: Record<string, number> = {}) => db.update(videoGenerations).set({ ...set, metrics: mergeMetrics(gen.metrics, { pollCount: (metrics.pollCount ?? 0) + 1, ...extra }), updatedAt: deps.now() }).where(and(eq(videoGenerations.id, id), inArray(videoGenerations.status, ['pending', 'processing'])));
  try {
    const r = await deps.provider.pollJob(gen.jobId);
    const now = deps.now();
    if (r.status === 'completed' && r.videoUrl) {
      // Persist the phase BEFORE downloading, so a crash mid-download is recovered by downloading again, never by submitting again.
      const claimed = await db.update(videoGenerations).set({ status: 'downloading', claimedAt: now, updatedAt: now, metrics: mergeMetrics(gen.metrics, { providerMs: now - (gen.submittedAt ?? now), pollCount: (metrics.pollCount ?? 0) + 1 }) })
        .where(and(eq(videoGenerations.id, id), inArray(videoGenerations.status, ['pending', 'processing']))).returning({ id: videoGenerations.id });
      if (claimed.length) await downloadOne(id, r.videoUrl, r.outputMediaGenerationId ?? null, deps);
      return;
    }
    // "Completed" without a download link means NOT READY (documented), not failed: wait for the link. Calling it a failure loses a paid video.
    if (r.status === 'completed' && age <= limits.jobMaxAgeMs) { await again({ status: 'processing', nextPollAt: now + 60_000 }, { pollErrors: 0 }); return; }
    if (r.status === 'failed') {
      // Marked as the provider's own verdict: only such a failure may be sent again automatically (V1 flow).
      const marked = await db.update(videoGenerations).set({ status: 'failed', errorMessage: (r.errorMessage ?? 'The video provider reported a failure.').slice(0, 500), params: { ...(gen.params as object | null), providerFailed: true }, claimedAt: null, finishedAt: now, updatedAt: now }).where(and(eq(videoGenerations.id, id), inArray(videoGenerations.status, ['pending', 'processing']))).returning({ id: videoGenerations.id });
      if (marked.length) await onTakeFailed(id).catch((err) => console.warn(`[video-jobs] retry of gen ${id} could not be queued:`, (err as Error).message));
      return;
    }
    if (age > limits.jobMaxAgeMs) { await db.update(videoGenerations).set({ status: 'failed', errorMessage: `The video was not ready ${Math.round(limits.jobMaxAgeMs / 60_000)} minutes after it was accepted (provider job ${gen.jobId}).`, claimedAt: null, finishedAt: now, updatedAt: now }).where(and(eq(videoGenerations.id, id), inArray(videoGenerations.status, ['pending', 'processing']))); return; }
    await again({ status: r.status === 'started' ? 'processing' : gen.status, nextPollAt: now + nextPollDelayMs((metrics.pollCount ?? 0) + 1, age), ...(r.status === 'started' && gen.status === 'pending' ? { claimedAt: now } : {}) }, { pollErrors: 0 });
  } catch (err) {
    const now = deps.now();
    const errors = (metrics.pollErrors ?? 0) + 1;
    if (err instanceof AuthenticationError || err instanceof ConfigurationError || errors >= limits.maxPollErrors) {
      await db.update(videoGenerations).set({ status: 'failed', errorMessage: `The video status could not be read (${(err as Error).message}). Provider job ${gen.jobId}.`.slice(0, 500), claimedAt: null, finishedAt: now, updatedAt: now }).where(and(eq(videoGenerations.id, id), inArray(videoGenerations.status, ['pending', 'processing'])));
      return;
    }
    await again({ nextPollAt: now + backoffMs(Math.min(errors, 5), err instanceof RateLimitError ? err.retryAfterMs : 0, deps.rng) }, { pollErrors: errors });
  }
}

/** Downloads and stores one finished video. A failure here never resubmits: the provider job already exists. */
async function downloadOne(id: number, url: string, outputMediaGenerationId: string | null, deps: JobDeps): Promise<void> {
  const [gen] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, id)).limit(1);
  if (!gen || gen.status !== 'downloading' || !gen.jobId) return;
  const t0 = deps.now();
  let tmp: string | null = null;
  try {
    const dl = await deps.provider.downloadVideo({ jobId: gen.jobId, signedUrl: url, outputMediaGenerationId, jobCompletedAt: t0 });
    tmp = dl.tempPath;
    const t1 = deps.now();
    const stored = await deps.store(tmp, gen.videoScreenId, id);
    const t2 = deps.now();
    await db.update(videoGenerations).set({ status: 'completed', videoStoragePath: stored, mediaGenerationId: outputMediaGenerationId, claimedAt: null, errorMessage: null, finishedAt: t2, updatedAt: t2, metrics: mergeMetrics(gen.metrics, { downloadMs: t1 - t0, uploadMs: t2 - t1 }) })
      .where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'downloading')));
    // The video is saved whatever happens next; the sweep repeats this follow-up if it fails.
    await onTakeCompleted(id).catch((err) => console.warn(`[video-jobs] follow-up for gen ${id} failed:`, (err as Error).message));
  } catch (err) {
    const now = deps.now();
    if (tmp) await fs.promises.unlink(tmp).catch(() => {});
    if (err instanceof PermanentDownloadError || err instanceof OutputExpiredError || err instanceof AuthenticationError) {
      await db.update(videoGenerations).set({ status: 'failed', errorMessage: (err as Error).message.slice(0, 500), claimedAt: null, finishedAt: now, updatedAt: now }).where(eq(videoGenerations.id, id));
      return;
    }
    // Transient (rate limit, network, storage): go back to being polled, which hands out a fresh link; the generation is never submitted again.
    await db.update(videoGenerations).set({ status: 'pending', claimedAt: null, nextPollAt: now + backoffMs(1, err instanceof RateLimitError ? err.retryAfterMs : 0, deps.rng), updatedAt: now, errorMessage: `Download will be retried: ${(err as Error).message}`.slice(0, 300) })
      .where(and(eq(videoGenerations.id, id), eq(videoGenerations.status, 'downloading')));
  }
}

// ── Recovery (never resubmits) ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Run when a worker starts and every minute. Each rule is chosen so that it can never cause a second paid submission:
 *   submitting (no live worker)      → submit_unknown   (the request may have been accepted)
 *   accepted/processing, no job id   → submit_unknown
 *   downloading past its lease       → pending, due now (download again; the job is not touched)
 *   submit_unknown past the grace    → failed with the reason (a person can queue a new generation deliberately)
 * `staleSubmittingMs` is how long a row may stay 'submitting' before it is considered abandoned (a live submit finishes within the provider timeout).
 */
export async function recoverVideoJobs(now = Date.now(), opts: { staleSubmittingMs?: number } = {}, limits = flowLimits()): Promise<{ unknown: number; redownload: number; expired: number }> {
  const stale = opts.staleSubmittingMs ?? 3 * 60_000;
  const toUnknown = await db.update(videoGenerations).set({ status: 'submit_unknown', errorMessage: 'The worker stopped while this video was being sent. It may or may not have been accepted, so it was not sent again.', updatedAt: now })
    .where(sql`(${videoGenerations.status} = 'submitting' and coalesce(${videoGenerations.claimedAt}, 0) < ${now - stale}) or (${videoGenerations.status} in ('pending','processing') and ${videoGenerations.jobId} is null)`).returning({ id: videoGenerations.id });
  const redo = await db.update(videoGenerations).set({ status: 'pending', claimedAt: null, nextPollAt: now, updatedAt: now })
    .where(and(eq(videoGenerations.status, 'downloading'), sql`coalesce(${videoGenerations.claimedAt}, 0) < ${now - limits.downloadLeaseMs}`)).returning({ id: videoGenerations.id });
  const expired = await db.update(videoGenerations).set({ status: 'failed', errorMessage: 'The video request was sent but no answer arrived, so it is not known whether it was accepted. It was NOT sent again (it could be charged twice). Check the provider history, then generate again if needed.', finishedAt: now, updatedAt: now })
    .where(and(eq(videoGenerations.status, 'submit_unknown'), sql`${videoGenerations.updatedAt} < ${now - limits.unknownGraceMs}`)).returning({ id: videoGenerations.id });
  return { unknown: toUnknown.length, redownload: redo.length, expired: expired.length };
}

/** A person's explicit decision to generate again after an unknown outcome: it creates a NEW queued generation (the old row stays as history). */
export async function retryUnknownGeneration(generationId: number, confirmDuplicate: boolean): Promise<{ generationId: number }> {
  const [g] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, generationId)).limit(1);
  if (!g) throw new QueueError('Generation not found.', 404, 'not_found');
  if (!['submit_unknown', 'failed'].includes(g.status)) throw new QueueError('Only a failed or unconfirmed generation can be generated again.', 409, 'not_retryable');
  // submit_unknown means the request may have been accepted — require explicit confirmation to avoid a double charge.
  // A clean 'failed' status means the provider definitively rejected it, so no confirmation needed.
  if (g.status === 'submit_unknown' && !confirmDuplicate) throw new QueueError('We could not confirm whether the last request was accepted. Generating again could be charged twice: confirm to continue.', 409, 'outcome_unknown');
  const q = await queueSceneGeneration({ screenId: g.videoScreenId, promptVersionId: g.promptVersionId, durationSeconds: (g.params as { durationSeconds?: number } | null)?.durationSeconds ?? g.durationSeconds ?? undefined, priority: 10, origin: 'retry', dedupe: true, ignoreIds: [g.id] });
  const asked = g.params as { adopt?: string; adoptOver?: number | null } | null;
  if (asked?.adopt) {
    const [next] = await db.select({ params: videoGenerations.params }).from(videoGenerations).where(eq(videoGenerations.id, q.generationId));
    await db.update(videoGenerations).set({ params: { ...(next.params as object), adopt: 'pending', adoptOver: asked.adoptOver ?? null } }).where(eq(videoGenerations.id, q.generationId));
  }
  return { generationId: q.generationId };
}

// ── One pass of the video loop ────────────────────────────────────────────────────────────────────────────────────────

export interface PassResult { submitted: number; polled: number; recovered: number }
let lastRecovery = 0;
/** Submissions, status checks and downloads run side by side (each bounded); a slow provider call never delays an unrelated job. */
export async function runVideoPass(deps: JobDeps = defaultJobDeps(), limits = flowLimits(), onCompleted?: (generationId: number) => Promise<void>): Promise<PassResult> {
  const now = deps.now();
  let recovered = 0;
  if (now - lastRecovery > 60_000) { lastRecovery = now; const r = await recoverVideoJobs(now, {}, limits); recovered = r.unknown + r.redownload + r.expired; }
  const [submitIds, pollIds] = await Promise.all([claimForSubmit(limits.submitConcurrency, now, limits), claimForPoll(limits.pollConcurrency, now)]);
  // Downloads inside the poll tasks are limited by the poll concurrency; the download limit applies to how many polls may finish a download at once.
  const sem = semaphore(limits.downloadConcurrency);
  await Promise.all([...submitIds.map((id) => submitOne(id, deps, limits)), ...pollIds.map((id) => pollOne(id, { ...deps, store: (p, s, g) => sem.run(() => deps.store(p, s, g)) }, limits))]);
  // Generations that finished in this pass: the production pipeline may now upscale them / compile the project (kept out of this module to avoid a cycle).
  if (onCompleted && pollIds.length) {
    const done = await db.select({ id: videoGenerations.id }).from(videoGenerations).where(and(inArray(videoGenerations.id, pollIds), eq(videoGenerations.status, 'completed')));
    for (const d of done) await onCompleted(d.id);
  }
  return { submitted: submitIds.length, polled: pollIds.length, recovered };
}
export const resetRecoveryClockForTests = () => { lastRecovery = 0; };

/** Counts for the metrics endpoint and the worker log. */
export async function jobCounts(): Promise<Record<string, number>> {
  const rows = await db.select({ status: videoGenerations.status, n: sql<number>`count(*)::int` }).from(videoGenerations).where(inArray(videoGenerations.status, [...ACTIVE_STATUSES])).groupBy(videoGenerations.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
