/**
 * 1080p upscaling as its own persistent, asynchronous job stage (table generation_upscales, migration 0031).
 *
 *   generate at 720p ─► selected clip completed ─► upscale job (queued → submitting → pending → processing → downloading → completed) ─► concatenate
 *
 * Rules (the same safety model as the generation jobs in video-jobs.ts):
 *   - ONLY clips that are selected for the final video are upscaled: a scene's approved generation, or (for the scenes after Scene 1) its latest completed one,
 *     and only once production has started. Scene 1 candidates that are not approved, rejected clips and old history are never upscaled.
 *   - A clip is only upscaled when it has COMPLETED (it has a media id to upscale). Never while it is still processing.
 *   - The original 720p generation row and file are never touched; the 1080p file is stored separately (generation_upscales.storage_path).
 *   - One live upscale per generation and resolution is enforced by a partial UNIQUE index, so concurrent requests / workers cannot create two paid jobs.
 *   - Recovery never puts an in-flight upscale back in the queue; an unknown submission outcome is only ever resolved by a person.
 *   - Upscaling runs on its own loop/role and never holds a generation, polling or compile worker.
 * Documented limits (useapi.net): needs a paid Google AI plan; the source clip must be 15 s or shorter; 1080p costs nothing up to 10 s, then 1 credit per second.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { generationUpscales, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { getStorage } from '@/lib/object-store';
import { useapiProvider } from '@/providers/useapi/provider';
import type { VideoGenerationProvider } from '@/providers/useapi/interface';
import { AuthenticationError, ConfigurationError, OutputExpiredError, PermanentDownloadError, RateLimitError, SubmissionOutcomeUnknownError, UnexpectedProviderError } from '@/providers/useapi/errors';
import { backoffMs, nextPollDelayMs, semaphore } from '@/services/job-policy';
import { isVideoProjectDeleted } from '@/lib/project-deletion';
import * as fs from 'node:fs';

const int = (v: string | undefined, d: number, min = 1): number => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) && n >= min ? n : d; };
export const upscaleLimits = (env: NodeJS.ProcessEnv = process.env) => ({
  submitConcurrency: int(env.FLOW_UPSCALE_CONCURRENCY, 2),
  /** Upscales at the provider at once (shared by all workers). */
  maxInFlight: int(env.FLOW_UPSCALE_MAX_INFLIGHT, 6),
  pollConcurrency: int(env.FLOW_UPSCALE_POLL_CONCURRENCY, 6),
  downloadConcurrency: int(env.VIDEO_DOWNLOAD_CONCURRENCY, 2),
  maxSubmitAttempts: int(env.FLOW_MAX_SUBMIT_ATTEMPTS, 8),
  jobMaxAgeMs: int(env.FLOW_UPSCALE_MAX_AGE_MS, 30 * 60_000),
  unknownGraceMs: int(env.FLOW_UNKNOWN_GRACE_MS, 30 * 60_000),
  downloadLeaseMs: int(env.VIDEO_DOWNLOAD_LEASE_MS, 10 * 60_000),
  maxPollErrors: int(env.FLOW_MAX_POLL_ERRORS, 40),
});
/** The documented upper bound for the source clip of an upscale. */
export const UPSCALE_MAX_SOURCE_SECONDS = 15;
/** The final video is delivered at 1080p through this stage. Set VIDEO_FINAL_UPSCALE=false to compile the 720p originals instead (stated as 720p, never as 1080p). */
export const finalUpscaleEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => (env.VIDEO_FINAL_UPSCALE ?? 'true').toLowerCase() !== 'false';
export const UPSCALE_ACTIVE = ['queued', 'submitting', 'submit_unknown', 'pending', 'processing', 'downloading'] as const;

const SUBMIT_LOCK = 7_300_002;
const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []));
let cooldownUntil = 0;
export const resetUpscaleCooldownForTests = () => { cooldownUntil = 0; };

// ── Which generation is "selected for the final output" ─────────────────────────────────────────────────────────────────

/**
 * The generation of a scene that goes into the final video: ONLY the one a person explicitly approved (`approvedGenerationId`) and that is a finished clip.
 * Never "the latest completed one", never "the only one": a generation that nobody approved is not selected, whatever scene it belongs to.
 */
export async function selectedGenerationId(screenId: number, h: Pick<typeof db, 'select'> = db): Promise<number | null> {
  const [s] = await h.select({ approved: videoScreens.approvedGenerationId }).from(videoScreens).where(eq(videoScreens.id, screenId)).limit(1);
  if (!s?.approved) return null;
  const [g] = await h.select({ status: videoGenerations.status }).from(videoGenerations).where(and(eq(videoGenerations.id, s.approved), eq(videoGenerations.videoScreenId, screenId))).limit(1);
  return g?.status === 'completed' ? s.approved : null;
}

/**
 * Queues the upscale of one generation if (and only if) it is the explicitly approved clip of its scene, completed, and the project-wide approval gate is
 * open (every scene approved: `approved_all_at`). Called by the gate (services/production-pipeline.ts) and by a person's retry; nothing else creates upscales.
 * Idempotent: the database allows one live upscale per generation, and the existing one is returned.
 */
export async function ensureUpscale(generationId: number): Promise<{ upscaleId: number | null; reason?: string }> {
  if (!finalUpscaleEnabled()) return { upscaleId: null, reason: 'disabled' };
  const [g] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, generationId)).limit(1);
  if (!g) return { upscaleId: null, reason: 'not_found' };
  if (g.status !== 'completed' || !g.mediaGenerationId) return { upscaleId: null, reason: 'not_completed' };      // never while it is still processing
  const seconds = (g.params as { durationSeconds?: number } | null)?.durationSeconds ?? g.durationSeconds ?? 0;
  if (seconds > UPSCALE_MAX_SOURCE_SECONDS) return { upscaleId: null, reason: 'too_long' };
  const [screen] = await db.select().from(videoScreens).where(eq(videoScreens.id, g.videoScreenId)).limit(1);
  const [project] = screen ? await db.select({ startedAt: videoProjects.productionStartedAt, gate: videoProjects.approvedAllAt }).from(videoProjects).where(eq(videoProjects.id, screen.videoProjectId)).limit(1) : [];
  if (!screen || !project?.startedAt) return { upscaleId: null, reason: 'production_not_started' };
  if (await isVideoProjectDeleted(screen.videoProjectId)) return { upscaleId: null, reason: 'project_deleted' };
  if ((await selectedGenerationId(screen.id)) !== generationId) return { upscaleId: null, reason: 'not_selected' };
  if (!project.gate) return { upscaleId: null, reason: 'approvals_incomplete' };            // no scene is upscaled until EVERY scene is approved
  const now = Date.now();
  const inserted = await db.insert(generationUpscales).values({ videoGenerationId: generationId, resolution: '1080p', status: 'queued', attempts: 0, createdAt: now, updatedAt: now }).onConflictDoNothing().returning({ id: generationUpscales.id });
  if (inserted[0]) return { upscaleId: inserted[0].id };
  const [live] = await db.select({ id: generationUpscales.id }).from(generationUpscales).where(and(eq(generationUpscales.videoGenerationId, generationId), sql`${generationUpscales.status} not in ('failed', 'cancelled')`)).limit(1);
  return { upscaleId: live?.id ?? null, reason: 'already_queued' };
}

// ── Worker stages ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface UpscaleDeps {
  provider: VideoGenerationProvider;
  now: () => number;
  rng: () => number;
  /** Stores the downloaded 1080p file under its own key and returns the path. */
  store: (tempPath: string, screenId: number, upscaleId: number) => Promise<string>;
}
export const defaultUpscaleDeps = (): UpscaleDeps => ({
  provider: useapiProvider, now: () => Date.now(), rng: Math.random,
  store: async (tempPath, screenId, upscaleId) => {
    const key = `screen-${screenId}/${Date.now()}-upscale-${upscaleId}-1080p.mp4`;
    await getStorage().put('videos', key, await fs.promises.readFile(tempPath), { contentType: 'video/mp4' });
    fs.promises.unlink(tempPath).catch(() => {});
    return key;
  },
});

export async function claimUpscalesForSubmit(limit: number, now = Date.now(), limits = upscaleLimits()): Promise<number[]> {
  if (now < cooldownUntil) return [];
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SUBMIT_LOCK})`);
    const inflight = Number(rowsOf(await tx.execute(sql`select count(*)::int as n from generation_upscales where status in ('submitting','pending','processing')`))[0]?.n ?? 0);
    const room = Math.min(limit, limits.maxInFlight - inflight);
    if (room <= 0) return [];
    const picked = rowsOf(await tx.execute(sql`
      select id from (
        select u.id, u.created_at, row_number() over (partition by s.video_project_id order by u.created_at, u.id) as rn
        from generation_upscales u join video_generations g on g.id = u.video_generation_id join video_screens s on s.id = g.video_screen_id
          join video_projects p on p.id = s.video_project_id
        where u.status = 'queued' and (
          (s.approved_generation_id = u.video_generation_id and p.approved_all_at is not null and p.workflow is distinct from 'v1')
          or exists (select 1 from video_compilations c join compilation_scene_selections cs on cs.compilation_id = c.id
                     where c.kind = 'export' and c.status = 'pending' and cs.video_generation_id = u.video_generation_id))
          and (p.archived_at is null or p.archived_at >= 0) and (u.next_attempt_at is null or u.next_attempt_at <= ${now})
      ) q order by rn, created_at, id limit ${room}`)).map((r) => Number(r.id));
    if (picked.length === 0) return [];
    const won = await tx.update(generationUpscales).set({ status: 'submitting', claimedAt: now, attempts: sql`${generationUpscales.attempts} + 1`, updatedAt: now })
      .where(and(inArray(generationUpscales.id, picked), eq(generationUpscales.status, 'queued'))).returning({ id: generationUpscales.id });
    return won.map((r) => r.id);
  });
}

export async function claimUpscalesForPoll(limit: number, now = Date.now()): Promise<number[]> {
  const due = await db.select({ id: generationUpscales.id }).from(generationUpscales)
    .where(and(inArray(generationUpscales.status, ['pending', 'processing']), sql`${generationUpscales.jobId} is not null`, sql`coalesce(${generationUpscales.nextPollAt}, 0) <= ${now}`)).orderBy(sql`coalesce(${generationUpscales.nextPollAt}, 0)`, generationUpscales.id).limit(limit);
  if (due.length === 0) return [];
  const won = await db.update(generationUpscales).set({ nextPollAt: now + 60_000, updatedAt: now })
    .where(and(inArray(generationUpscales.id, due.map((d) => d.id)), inArray(generationUpscales.status, ['pending', 'processing']), sql`coalesce(${generationUpscales.nextPollAt}, 0) <= ${now}`)).returning({ id: generationUpscales.id });
  return won.map((r) => r.id);
}

const metricsOf = (m: unknown, add: Record<string, number>) => ({ ...((m as Record<string, number> | null) ?? {}), ...add });

export async function submitUpscale(id: number, deps: UpscaleDeps = defaultUpscaleDeps(), limits = upscaleLimits()): Promise<void> {
  const [u] = await db.select().from(generationUpscales).where(eq(generationUpscales.id, id)).limit(1);
  if (!u || u.status !== 'submitting') return;
  const t0 = deps.now();
  const [g] = await db.select().from(videoGenerations).where(eq(videoGenerations.id, u.videoGenerationId)).limit(1);
  const fail = (message: string) => db.update(generationUpscales).set({ status: 'failed', errorMessage: message.slice(0, 500), claimedAt: null, finishedAt: deps.now(), updatedAt: deps.now() }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'submitting')));
  if (!g?.mediaGenerationId) { await fail('The clip to upscale has no media id.'); return; }
  try {
    const r = await deps.provider.upscaleVideo({ mediaGenerationId: g.mediaGenerationId, resolution: '1080p', correlationId: `upscale-${id}-a${u.attempts}` });
    const now = deps.now();
    await db.update(generationUpscales).set({ jobId: r.jobId, status: 'pending', submittedAt: now, claimedAt: null, errorMessage: null, nextPollAt: now + nextPollDelayMs(0, 0), updatedAt: now, metrics: metricsOf(u.metrics, { queueWaitMs: t0 - u.createdAt, submitMs: now - t0, pollCount: 0 }) })
      .where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'submitting')));
  } catch (err) {
    const now = deps.now();
    if (err instanceof RateLimitError) {
      cooldownUntil = Math.max(cooldownUntil, now + Math.min(err.retryAfterMs, 5 * 60_000));
      if (u.attempts >= limits.maxSubmitAttempts) { await fail(`The video provider kept refusing the upscale (${err.message}).`); return; }
      await db.update(generationUpscales).set({ status: 'queued', claimedAt: null, nextAttemptAt: now + backoffMs(u.attempts, err.retryAfterMs, deps.rng), errorMessage: err.message.slice(0, 300), updatedAt: now }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'submitting')));
      return;
    }
    if (err instanceof SubmissionOutcomeUnknownError) { await db.update(generationUpscales).set({ status: 'submit_unknown', errorMessage: err.message.slice(0, 500), updatedAt: now }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'submitting'))); return; }
    if (err instanceof AuthenticationError) { await fail('Video provider authentication failed. Check USEAPI_TOKEN.'); return; }
    if (err instanceof ConfigurationError) { await fail('Google Flow is not configured or the Google session has expired.'); return; }
    if (err instanceof UnexpectedProviderError) { await fail(`The upscale was rejected (${err.httpStatus}): ${err.message}`); return; }
    await db.update(generationUpscales).set({ status: 'submit_unknown', errorMessage: `Could not confirm the upscale request: ${(err as Error).message}`.slice(0, 500), updatedAt: now }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'submitting')));
  }
}

export async function pollUpscale(id: number, deps: UpscaleDeps = defaultUpscaleDeps(), limits = upscaleLimits()): Promise<void> {
  const [u] = await db.select().from(generationUpscales).where(eq(generationUpscales.id, id)).limit(1);
  if (!u || !u.jobId || !['pending', 'processing'].includes(u.status)) return;
  const m = (u.metrics as Record<string, number> | null) ?? {};
  const now0 = deps.now(); const age = now0 - (u.submittedAt ?? u.createdAt);
  const again = (set: Partial<typeof generationUpscales.$inferInsert>, extra: Record<string, number> = {}) => db.update(generationUpscales).set({ ...set, metrics: metricsOf(u.metrics, { pollCount: (m.pollCount ?? 0) + 1, ...extra }), updatedAt: deps.now() }).where(and(eq(generationUpscales.id, id), inArray(generationUpscales.status, ['pending', 'processing'])));
  try {
    const r = await deps.provider.pollJob(u.jobId);
    const now = deps.now();
    if (r.status === 'completed' && r.videoUrl && r.outputMediaGenerationId) {
      const claimed = await db.update(generationUpscales).set({ status: 'downloading', claimedAt: now, mediaGenerationId: r.outputMediaGenerationId, updatedAt: now, metrics: metricsOf(u.metrics, { providerMs: now - (u.submittedAt ?? now), pollCount: (m.pollCount ?? 0) + 1 }) })
        .where(and(eq(generationUpscales.id, id), inArray(generationUpscales.status, ['pending', 'processing']))).returning({ id: generationUpscales.id });
      if (claimed.length) await downloadUpscale(id, r.videoUrl, deps);
      return;
    }
    if (r.status === 'completed') { await db.update(generationUpscales).set({ status: 'failed', errorMessage: 'The upscale finished but the provider returned no clip.', claimedAt: null, finishedAt: now, updatedAt: now }).where(eq(generationUpscales.id, id)); return; }
    if (r.status === 'failed') { await db.update(generationUpscales).set({ status: 'failed', errorMessage: (r.errorMessage ?? 'The video provider reported a failure.').slice(0, 500), claimedAt: null, finishedAt: now, updatedAt: now }).where(and(eq(generationUpscales.id, id), inArray(generationUpscales.status, ['pending', 'processing']))); return; }
    if (age > limits.jobMaxAgeMs) { await db.update(generationUpscales).set({ status: 'failed', errorMessage: `The upscale was not ready ${Math.round(limits.jobMaxAgeMs / 60_000)} minutes after it was accepted.`, claimedAt: null, finishedAt: now, updatedAt: now }).where(eq(generationUpscales.id, id)); return; }
    await again({ status: r.status === 'started' ? 'processing' : u.status, nextPollAt: now + nextPollDelayMs((m.pollCount ?? 0) + 1, age) }, { pollErrors: 0 });
  } catch (err) {
    const now = deps.now(); const errors = (m.pollErrors ?? 0) + 1;
    if (err instanceof AuthenticationError || err instanceof ConfigurationError || errors >= limits.maxPollErrors) { await db.update(generationUpscales).set({ status: 'failed', errorMessage: `The upscale status could not be read (${(err as Error).message}).`.slice(0, 500), claimedAt: null, finishedAt: now, updatedAt: now }).where(eq(generationUpscales.id, id)); return; }
    await again({ nextPollAt: now + backoffMs(Math.min(errors, 5), err instanceof RateLimitError ? err.retryAfterMs : 0, deps.rng) }, { pollErrors: errors });
  }
}

async function downloadUpscale(id: number, url: string, deps: UpscaleDeps): Promise<void> {
  const [u] = await db.select().from(generationUpscales).where(eq(generationUpscales.id, id)).limit(1);
  if (!u || u.status !== 'downloading' || !u.jobId) return;
  const [g] = await db.select({ screenId: videoGenerations.videoScreenId }).from(videoGenerations).where(eq(videoGenerations.id, u.videoGenerationId)).limit(1);
  const t0 = deps.now(); let tmp: string | null = null;
  try {
    const dl = await deps.provider.downloadVideo({ jobId: u.jobId, signedUrl: url, outputMediaGenerationId: u.mediaGenerationId, jobCompletedAt: t0 });
    tmp = dl.tempPath; const t1 = deps.now();
    const stored = await deps.store(tmp, g!.screenId, id); const t2 = deps.now();
    await db.update(generationUpscales).set({ status: 'completed', storagePath: stored, claimedAt: null, errorMessage: null, finishedAt: t2, updatedAt: t2, metrics: metricsOf(u.metrics, { downloadMs: t1 - t0, uploadMs: t2 - t1 }) }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'downloading')));
  } catch (err) {
    const now = deps.now();
    if (tmp) await fs.promises.unlink(tmp).catch(() => {});
    if (err instanceof PermanentDownloadError || err instanceof OutputExpiredError || err instanceof AuthenticationError) { await db.update(generationUpscales).set({ status: 'failed', errorMessage: (err as Error).message.slice(0, 500), claimedAt: null, finishedAt: now, updatedAt: now }).where(eq(generationUpscales.id, id)); return; }
    await db.update(generationUpscales).set({ status: 'pending', claimedAt: null, nextPollAt: now + backoffMs(1, err instanceof RateLimitError ? err.retryAfterMs : 0, deps.rng), updatedAt: now, errorMessage: `Download will be retried: ${(err as Error).message}`.slice(0, 300) }).where(and(eq(generationUpscales.id, id), eq(generationUpscales.status, 'downloading')));
  }
}

export const UNKNOWN_EXPIRED_MESSAGE = 'The upscale request was sent but no answer arrived, so it is not known whether it was accepted. It was NOT sent again.';

/** Same rules as the generation jobs: nothing in flight is ever re-queued. */
export async function recoverUpscaleJobs(now = Date.now(), opts: { staleSubmittingMs?: number } = {}, limits = upscaleLimits()): Promise<{ unknown: number; redownload: number; expired: number }> {
  const stale = opts.staleSubmittingMs ?? 3 * 60_000;
  const toUnknown = await db.update(generationUpscales).set({ status: 'submit_unknown', errorMessage: 'The worker stopped while this upscale was being sent. It may or may not have been accepted, so it was not sent again.', updatedAt: now })
    .where(sql`(${generationUpscales.status} = 'submitting' and coalesce(${generationUpscales.claimedAt}, 0) < ${now - stale}) or (${generationUpscales.status} in ('pending','processing') and ${generationUpscales.jobId} is null)`).returning({ id: generationUpscales.id });
  const redo = await db.update(generationUpscales).set({ status: 'pending', claimedAt: null, nextPollAt: now, updatedAt: now }).where(and(eq(generationUpscales.status, 'downloading'), sql`coalesce(${generationUpscales.claimedAt}, 0) < ${now - limits.downloadLeaseMs}`)).returning({ id: generationUpscales.id });
  const expired = await db.update(generationUpscales).set({ status: 'failed', errorMessage: UNKNOWN_EXPIRED_MESSAGE, finishedAt: now, updatedAt: now })
    .where(and(eq(generationUpscales.status, 'submit_unknown'), sql`${generationUpscales.updatedAt} < ${now - limits.unknownGraceMs}`)).returning({ id: generationUpscales.id });
  return { unknown: toUnknown.length, redownload: redo.length, expired: expired.length };
}

/** A person retries a failed or unconfirmed upscale. For an unconfirmed one a duplicate charge is possible, so it needs confirmDuplicate. */
export async function retryUpscale(generationId: number, confirmDuplicate: boolean): Promise<{ upscaleId: number | null }> {
  const [last] = await db.select().from(generationUpscales).where(eq(generationUpscales.videoGenerationId, generationId)).orderBy(sql`${generationUpscales.id} desc`).limit(1);
  if (last && !['failed', 'cancelled', 'submit_unknown'].includes(last.status)) return { upscaleId: last.id };       // already running or done: nothing to do
  const unconfirmed = last?.status === 'submit_unknown' || (last?.status === 'failed' && last.errorMessage === UNKNOWN_EXPIRED_MESSAGE);     // an unconfirmed request that timed out is still unconfirmed
  if (unconfirmed && !confirmDuplicate) throw Object.assign(new Error('We could not confirm whether the last upscale was accepted. Doing it again could be charged twice: confirm to continue.'), { code: 'outcome_unknown', status: 409 });
  if (last?.status === 'submit_unknown') await db.update(generationUpscales).set({ status: 'failed', errorMessage: 'Replaced by a new upscale after confirmation.', finishedAt: Date.now(), updatedAt: Date.now() }).where(eq(generationUpscales.id, last.id));
  return { upscaleId: (await ensureUpscale(generationId)).upscaleId };
}

export interface UpscalePass { submitted: number; polled: number; recovered: number }
let lastRecovery = 0;
export const resetUpscaleRecoveryClockForTests = () => { lastRecovery = 0; };
export async function runUpscalePass(deps: UpscaleDeps = defaultUpscaleDeps(), limits = upscaleLimits(), onCompleted?: (generationId: number) => Promise<void>): Promise<UpscalePass> {
  const now = deps.now(); let recovered = 0;
  if (now - lastRecovery > 60_000) { lastRecovery = now; const r = await recoverUpscaleJobs(now, {}, limits); recovered = r.unknown + r.redownload + r.expired; }
  const [submitIds, pollIds] = await Promise.all([claimUpscalesForSubmit(limits.submitConcurrency, now, limits), claimUpscalesForPoll(limits.pollConcurrency, now)]);
  const sem = semaphore(limits.downloadConcurrency);
  await Promise.all([...submitIds.map((id) => submitUpscale(id, deps, limits)), ...pollIds.map((id) => pollUpscale(id, { ...deps, store: (p, s, u) => sem.run(() => deps.store(p, s, u)) }, limits))]);
  if (onCompleted && pollIds.length) {
    const done = await db.select({ g: generationUpscales.videoGenerationId }).from(generationUpscales).where(and(inArray(generationUpscales.id, pollIds), eq(generationUpscales.status, 'completed')));
    for (const d of done) await onCompleted(d.g);
  }
  return { submitted: submitIds.length, polled: pollIds.length, recovered };
}
