/**
 * Video compilation worker.
 *
 * Picks up pending videoCompilations rows and resolves scene selections from compilationSceneSelections.
 *
 *  - When every selected clip has a mediaGenerationId, it calls POST /v1/google-flow/videos/concatenate (useapi.net).
 *  - When any selected clip lacks one (older generations), it joins the clips' stored MP4 files with FFmpeg instead.
 *    That path spends no useapi.net credits and never regenerates a clip. Newer and older clips can be mixed.
 *
 * The result is uploaded to storage and the row is marked completed with the next version number for its project.
 * A failed compilation only marks its own row failed: earlier compilations are never touched.
 * 2–10 clips are supported.
 */

import { autoEditEnabled } from '../services/auto-edit-gate';
import { isVideoProjectDeleted, PROJECT_DELETED_MESSAGE } from '../lib/project-deletion';
import { CompilationError } from './compilation-error';
import { notify } from '../services/first-cut';
import { getStorage } from '../lib/object-store';
import { db } from '../db';
import {
  videoCompilations,
  compilationSceneSelections,
  videoGenerations,
  videoScreens,
  videoProjects,
  adminSettings,
  generationUpscales,
} from '../db/schema.pg';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as pathMod from 'node:path';
import { useapiProvider } from '../providers/useapi/provider';
import type { VideoGenerationProvider } from '../providers/useapi/interface';
import { finalUpscaleEnabled } from '../services/upscale-jobs';
import { currentSelectionKey, type SelectionSnapshot } from '../services/compilation-snapshot';
import { compileWithFfmpeg } from './compilation-ffmpeg';
import { applyOverlays, type CompiledScene } from './compilation-overlay-run';
import { safely, startMemoryProbe, WORKER_LIFETIME } from './container-memory';
import { ffmpegClipLimitMessage, MAX_COMPILATION_CLIPS, MAX_FFMPEG_COMPILATION_CLIPS, MIN_COMPILATION_CLIPS } from '../lib/compilation-versions';

export type CompilationMethod = 'useapi' | 'ffmpeg';

const CONCATENATE_URL = 'https://api.useapi.net/v1/google-flow/videos/concatenate';

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.USEAPI_TOKEN}` };
}

// ── Public entry point ────────────────────────────────────────────────────────

export const STALE_NOT_RUN_MESSAGE = 'The approved clips changed before this compilation started, so it was not made. A new one follows the new approvals.';
export const INTERRUPTED_COMPILATION_MESSAGE = 'The worker restarted while this compilation was running. Please compile again.';

/**
 * Run once at worker startup, after the advisory lock is held. Only one worker can hold that lock, so any compilation
 * still marked 'processing' at this point belongs to a worker that no longer exists (it crashed, ran out of memory or
 * was redeployed). Such a compilation is marked failed instead of being queued again: re-running it could crash the
 * worker in a loop, would spend useapi.net credits twice, and would leave the project unable to start a new compilation
 * (only one compilation per project may be waiting or running). The user simply compiles again; earlier versions and
 * 'pending' compilations are not touched.
 */
export { CompilationError };

/** A storage write that has not finished after this long is not going to; the compilation fails instead of holding the compile loop for ever. */
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;
export interface CompilationOptions { retryDelayMs?: number; uploadTimeoutMs?: number; deps?: CompileDeps }

/** What is being compiled right now (for the crash report). */
export let activeCompilationId: number | null = null;

export async function recoverStaleCompilations(): Promise<number> {
  const rows = await db
    .update(videoCompilations)
    .set({ status: 'failed', claimedAt: null, errorMessage: INTERRUPTED_COMPILATION_MESSAGE, updatedAt: Date.now() })
    .where(eq(videoCompilations.status, 'processing'))
    .returning({ id: videoCompilations.id });
  if (rows.length > 0) console.warn(`[compilation] Marked ${rows.length} interrupted compilation(s) as failed: ${rows.map((r) => r.id).join(', ')} (the worker process that was running them ended; this worker is lifetime ${WORKER_LIFETIME.id}, memory readings of those runs are not comparable)`);
  return rows.length;
}

let _lastUsedWhisper = false;
/** True if the most recent processPendingCompilation call used the Whisper model (memory cannot be freed; caller should exit). */
export const lastCompileUsedWhisper = (): boolean => _lastUsedWhisper;

export async function processPendingCompilation(options: CompilationOptions = {}): Promise<boolean> {
  _lastUsedWhisper = false;
  const rows = await db
    .select()
    .from(videoCompilations)
    // An export waits here until every one of its takes has been upscaled.
    .where(and(eq(videoCompilations.status, 'pending'), sql`(${videoCompilations.kind} is distinct from 'export' or not exists (
      select 1 from compilation_scene_selections cs where cs.compilation_id = ${videoCompilations.id}
        and not exists (select 1 from generation_upscales u where u.video_generation_id = cs.video_generation_id and u.status = 'completed')))`))
    .orderBy(asc(videoCompilations.createdAt))
    .limit(1);

  const candidate = rows[0];
  if (!candidate) return false;

  // Claim it only if it is still pending, so two workers can never run the same compilation.
  const now = Date.now();
  const claimed = await db
    .update(videoCompilations)
    .set({ status: 'processing', claimedAt: now, updatedAt: now })
    .where(and(eq(videoCompilations.id, candidate.id), eq(videoCompilations.status, 'pending')))
    .returning({ id: videoCompilations.id });
  if (claimed.length === 0) return true;
  const compilation = candidate;
  // Queued before the approvals changed: do not spend a join (and credits) on a video that could never be current. It stays as history, marked failed, and
  // the one-active-compilation slot is freed for the compilation of the new selection.
  const [fresh] = await db.select({ staleAt: videoCompilations.staleAt }).from(videoCompilations).where(eq(videoCompilations.id, compilation.id)).limit(1);
  if (fresh?.staleAt) {
    await db.update(videoCompilations).set({ status: 'failed', claimedAt: null, errorMessage: STALE_NOT_RUN_MESSAGE, updatedAt: Date.now() }).where(and(eq(videoCompilations.id, compilation.id), eq(videoCompilations.status, 'processing')));
    return true;
  }
  const memoryProbe = safely(startMemoryProbe); // measurement only, immediately before the work: can never throw into the job or change what it does

  activeCompilationId = compilation.id;
  try {
    if (await isVideoProjectDeleted(compilation.videoProjectId)) throw new CompilationError(PROJECT_DELETED_MESSAGE);
    const result = await runCompilation(compilation.videoProjectId, compilation.id, options);
    const { outputStoragePath, method } = result;
    _lastUsedWhisper = result.usedWhisper ?? false;
    safely(() => memoryProbe?.finish(compilation.id, 'completed')); // immediately after the work, before any database write
    const version = await markCompleted(compilation.videoProjectId, compilation.id, outputStoragePath, method, { sourceResolution: result.sourceResolution, fallbackReason: result.fallbackReason, metrics: result.metrics });
    console.log(`[compilation] Job ${compilation.id} completed as version ${version} (${method}) → ${outputStoragePath}`);
    await announce(compilation.id, true);
  } catch (err: unknown) {
    safely(() => memoryProbe?.finish(compilation.id, 'failed')); // first thing: before the failure is written to the database
    // Only this row changes. Earlier successful compilations keep their files, versions and availability.
    await db
      .update(videoCompilations)
      .set({
        status: 'failed',
        claimedAt: null,
        // The person sees a plain message; the full technical error is in the worker log below.
        errorMessage: err instanceof CompilationError ? err.message : `The video could not be compiled. Please try again. If it keeps failing, report compilation ${compilation.id}.`,
        updatedAt: Date.now(),
      })
      .where(and(eq(videoCompilations.id, compilation.id), eq(videoCompilations.status, 'processing')));
    console.error(`[compilation] Job ${compilation.id} failed:`, err);
    await announce(compilation.id, false);
  } finally {
    activeCompilationId = null;
  }

  return true;
}

/** One notice per finished or failed V1 video. Never allowed to change the outcome of the job. */
async function announce(compilationId: number, ok: boolean): Promise<void> {
  try {
    const [c] = await db.select({ kind: videoCompilations.kind, projectId: videoCompilations.videoProjectId }).from(videoCompilations).where(eq(videoCompilations.id, compilationId)).limit(1);
    if (!c?.kind) return;
    const type = c.kind === 'export' ? (ok ? 'export_ready' : 'export_failed') : ok ? (c.kind === 'first_cut' ? 'first_cut_ready' : 'cut_ready') : 'cut_failed';
    const text = { export_ready: 'Your export is ready to download.', export_failed: 'The export failed. You can retry it.', first_cut_ready: 'The first cut is ready to review.', cut_ready: 'The updated video is ready.', cut_failed: 'The video could not be made. You can try again.' }[type];
    await notify(db, c.projectId, type, compilationId, text);
  } catch (err) { console.warn(`[compilation] could not record a notice for ${compilationId}:`, (err as Error).message); }
}

/**
 * Marks the compilation completed and gives it the next version number of its project. Runs in one transaction that
 * holds the project row lock, so version numbers are unique and gap-free however jobs are scheduled. Completed rows
 * that have no version yet (made before migration 0024 was applied) are numbered first, in creation order.
 */
export async function markCompleted(projectId: number, compilationId: number, outputStoragePath: string, method: CompilationMethod, extra: { sourceResolution?: string | null; fallbackReason?: string | null; metrics?: Record<string, unknown> | null } = {}): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');

    const [{ maxVersion }] = await tx
      .select({ maxVersion: sql<number>`coalesce(max(${videoCompilations.version}), 0)::int` })
      .from(videoCompilations)
      .where(eq(videoCompilations.videoProjectId, projectId));
    let next = Number(maxVersion);

    const unnumbered = await tx
      .select({ id: videoCompilations.id })
      .from(videoCompilations)
      .where(and(
        eq(videoCompilations.videoProjectId, projectId),
        eq(videoCompilations.status, 'completed'),
        sql`${videoCompilations.version} is null`,
      ))
      .orderBy(asc(videoCompilations.createdAt), asc(videoCompilations.id));
    for (const row of unnumbered) {
      next += 1;
      await tx.update(videoCompilations).set({ version: next }).where(eq(videoCompilations.id, row.id));
    }

    next += 1;
    // Only a compilation that is still running can complete. If it was marked failed in the meantime (for example by
    // startup recovery), nothing changes and no version number is used: throwing rolls this whole transaction back.
    const done = await tx
      .update(videoCompilations)
      .set({ status: 'completed', outputStoragePath, method, version: next, claimedAt: null, errorMessage: null, sourceResolution: extra.sourceResolution ?? null, fallbackReason: extra.fallbackReason ?? null, metrics: extra.metrics ?? null, updatedAt: Date.now() })
      .where(and(eq(videoCompilations.id, compilationId), eq(videoCompilations.status, 'processing')))
      .returning({ id: videoCompilations.id });
    if (done.length === 0) throw new Error(`Compilation ${compilationId} is no longer running; it was not marked completed`);
    // Is it still the project's current selection? Decided under the project lock, the same lock approval changes take, so exactly one of
    // "the approval changed first" (-> stale) or "the compilation completed first" (-> current until the approval changes, which then marks it) happens.
    const [row] = await tx.select({ key: videoCompilations.selectionKey, staleAt: videoCompilations.staleAt }).from(videoCompilations).where(eq(videoCompilations.id, compilationId)).limit(1);
    const [proj] = await tx.select({ started: videoProjects.productionStartedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
    if (!row?.staleAt && row?.key && proj?.started && (await currentSelectionKey(projectId, tx)) !== row.key) {
      await tx.update(videoCompilations).set({ staleAt: Date.now(), staleReason: 'The approved clips changed while this compilation was running.' }).where(eq(videoCompilations.id, compilationId));
    }
    return next;
  });
}

// ── Internal implementation ───────────────────────────────────────────────────

export interface CompilationResult { outputStoragePath: string; method: CompilationMethod; sourceResolution: '1080p' | '720p'; fallbackReason: string | null; metrics: Record<string, unknown>; usedWhisper?: boolean }
export interface CompileDeps { provider: VideoGenerationProvider; download: (path: string) => Promise<Buffer>; now: () => number }
const defaultCompileDeps = (): CompileDeps => ({ provider: useapiProvider, download: (p) => getStorage().download('videos', p), now: () => Date.now() });

/**
 * HOW A COMPILATION IS MADE
 *  1. The selected generation of every scene, in script order (video_screens.position), through compilation_scene_selections.
 *  2. Per scene the file used is the 1080p UPSCALE of that generation when one has completed (and upscaling is on), otherwise the original 720p
 *     generation. The original is never replaced. `source_resolution` records '1080p' only when EVERY clip was an upscaled file.
 *  3. PRIMARY: Google Flow's concatenation endpoint, when every clip has a media id and there are 2-10 clips. Nothing is downloaded or re-encoded
 *     here; the answer (base64) is decoded straight into a temporary file as it arrives.
 *  4. FALLBACK: FFmpeg joins the stored files when Flow cannot be used (a clip has no media id, more than 10 clips) or when the Flow call FAILS
 *     (error, timeout, account/aspect problem). The reason is stored in `fallback_reason`. FFmpeg is limited by the worker's memory
 *     (MAX_FFMPEG_COMPILATION_CLIPS), so when it cannot take the set the original Flow error is reported instead.
 *  5. B-roll overlays (if any) are drawn on the joined video, then it is stored. Runs on the compile loop, never inside an HTTP request.
 */
async function runCompilation(projectId: number, compilationId: number, options: CompilationOptions = {}): Promise<CompilationResult> {
  const deps = options.deps ?? defaultCompileDeps();
  const t0 = deps.now();
  const selections = await db
    .select({ videoGenerationId: compilationSceneSelections.videoGenerationId, videoScreenId: compilationSceneSelections.videoScreenId, position: videoScreens.position, screenNumber: videoScreens.screenNumber })
    .from(compilationSceneSelections)
    .innerJoin(videoScreens, eq(compilationSceneSelections.videoScreenId, videoScreens.id))
    .where(eq(compilationSceneSelections.compilationId, compilationId))
    .orderBy(asc(videoScreens.position));

  const [{ snapshot, kind }] = await db.select({ snapshot: videoCompilations.snapshot, kind: videoCompilations.kind }).from(videoCompilations).where(eq(videoCompilations.id, compilationId)).limit(1);
  const snapOf = new Map(((snapshot as SelectionSnapshot | null)?.scenes ?? []).map((x) => [x.generationId, x]));

  if (selections.length === 0) throw new CompilationError(`Compilation ${compilationId} has no scene selections`);
  if (selections.length < MIN_COMPILATION_CLIPS) throw new CompilationError(`Compilation ${compilationId} needs at least ${MIN_COMPILATION_CLIPS} clips (got ${selections.length})`);
  if (selections.length > MAX_COMPILATION_CLIPS) throw new CompilationError(`Compilation ${compilationId} has too many clips (${selections.length}); max is ${MAX_COMPILATION_CLIPS}`);

  const trims = selections.map((s) => { const x = snapOf.get(s.videoGenerationId); return x?.trimStartMs || x?.trimEndMs ? { trimStartMs: x.trimStartMs ?? 0, trimEndMs: x.trimEndMs ?? 0 } : undefined; });
  const trimmed = trims.some(Boolean);
  const clips: { sceneNumber: number; mediaGenerationId: string | null; videoStoragePath: string | null; upscaled: boolean }[] = [];
  const compiledScenes: CompiledScene[] = [];
  for (const sel of selections) {
    const [gen] = await db.select({ mediaGenerationId: videoGenerations.mediaGenerationId, videoStoragePath: videoGenerations.videoStoragePath, durationSeconds: videoGenerations.durationSeconds })
      .from(videoGenerations).where(eq(videoGenerations.id, sel.videoGenerationId)).limit(1);
    if (!gen) throw new Error(`Generation ${sel.videoGenerationId} not found`);
    // The upscale recorded in the snapshot is the one used (so a later retry or a newer upscale cannot change what this compilation was made from);
    // compilations made before snapshots existed look the upscale up as before.
    const snap = snapOf.get(sel.videoGenerationId);
    const [up] = snap ? (snap.upscaleId && snap.upscaleMediaGenerationId && snap.upscaleStoragePath ? [{ mediaGenerationId: snap.upscaleMediaGenerationId, storagePath: snap.upscaleStoragePath }] : [])
      : finalUpscaleEnabled() && kind !== 'first_cut' && kind !== 'revision'
      ? await db.select({ mediaGenerationId: generationUpscales.mediaGenerationId, storagePath: generationUpscales.storagePath }).from(generationUpscales)
          .where(and(eq(generationUpscales.videoGenerationId, sel.videoGenerationId), eq(generationUpscales.status, 'completed'))).orderBy(desc(generationUpscales.id)).limit(1)
      : [];
    const upscaled = !!(up?.mediaGenerationId && up.storagePath);
    clips.push({ sceneNumber: sel.screenNumber, mediaGenerationId: upscaled ? up!.mediaGenerationId : gen.mediaGenerationId, videoStoragePath: upscaled ? up!.storagePath : gen.videoStoragePath, upscaled });
    compiledScenes.push({ screenId: sel.videoScreenId, sceneNumber: sel.screenNumber, storagePath: upscaled ? up!.storagePath : gen.videoStoragePath, nominalSeconds: gen.durationSeconds, trimmedMs: (snap?.trimStartMs ?? 0) + (snap?.trimEndMs ?? 0) });
  }
  if (kind === 'export' && !clips.every((c) => c.upscaled)) throw new CompilationError('The export could not be finished: not every scene is upscaled yet.');
  const sourceResolution: '1080p' | '720p' = clips.every((c) => c.upscaled) ? '1080p' : '720p';
  const outputStoragePath = `compilations/${projectId}/${Date.now()}-compilation-${compilationId}.mp4`;
  const [settings] = await db.select({ crf: adminSettings.compilationCrf }).from(adminSettings).where(eq(adminSettings.id, 1)).limit(1);
  const crf = settings?.crf ?? 23;
  // The automatic editor makes V1 videos itself: checked dialogue, cut pauses, levelled sound, B-roll, quality checks.
  if (autoEditEnabled() && (kind === 'first_cut' || kind === 'revision')) {
    // Loaded only here, on the worker, when a video is actually edited.
    const { renderEdited, EditError } = await import('../services/auto-edit');
    const edited = await renderEdited(projectId, compilationId, crf).catch((err) => { throw err instanceof EditError ? new CompilationError(err.message) : err; });
    await uploadResult(outputStoragePath, edited.video, options.uploadTimeoutMs);
    return { outputStoragePath, method: 'ffmpeg', sourceResolution: '720p', fallbackReason: null, metrics: { clips: clips.length, method: 'auto_edit', totalMs: deps.now() - t0, report: edited.report }, usedWhisper: true };
  }
  const metrics: Record<string, unknown> = { clips: clips.length, upscaledClips: clips.filter((c) => c.upscaled).length };

  let fallbackReason: string | null = null;
  let video: Buffer | null = null;
  let method: CompilationMethod = 'useapi';
  const flowPossible = clips.every((c) => !!c.mediaGenerationId) && clips.length >= 2 && clips.length <= 10;
  if (!flowPossible) fallbackReason = clips.some((c) => !c.mediaGenerationId) ? 'A clip has no Flow media id (made before concatenation support).' : `Flow joins 2-10 clips (got ${clips.length}).`;
  else {
    const tmp = pathMod.join(os.tmpdir(), `soma-concat-${compilationId}-${Date.now()}.mp4`);
    try {
      const tFlow = deps.now();
      console.log(`[compilation] Job ${compilationId}: joining ${clips.length} clips with Google Flow (${sourceResolution})`);
      const join = () => deps.provider.concatenateVideos({ mediaGenerationIds: clips.map((c) => c.mediaGenerationId!), outputPath: tmp, ...(trimmed ? { trims } : {}) });
      // One retry, and only when the provider said it did NOT take the request (busy, unavailable, session being re-verified).
      // After a timeout or a lost connection the request may have run, so it is not repeated.
      const r = await join().catch(async (err: { httpStatus?: number; status?: number }) => {
        if (![429, 503, 596].includes(err.httpStatus ?? err.status ?? 0)) throw err;
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 30_000));
        return join();
      });
      video = await fsp.readFile(tmp);
      metrics.concatMs = deps.now() - tFlow; metrics.concatBytes = r.bytes;
    } catch (err) {
      fallbackReason = `Google Flow could not join the clips: ${(err as Error).message}`.slice(0, 400);
      console.warn(`[compilation] Job ${compilationId}: ${fallbackReason}; using FFmpeg`);
      video = null;
    } finally { await fsp.unlink(tmp).catch(() => {}); }
  }
  // Silence trims are applied only by the provider's join. FFmpeg is not a substitute, and an untrimmed video would not be what was decided.
  if (!video && trimmed) throw new CompilationError('The video could not be joined with its silence trims. Please try again.');
  if (!video) {
    method = 'ffmpeg';
    if (clips.length > MAX_FFMPEG_COMPILATION_CLIPS) throw new CompilationError(ffmpegClipLimitMessage(clips.length));
    const missing = clips.find((c) => !c.videoStoragePath);
    if (missing) throw new CompilationError(`Scene ${missing.sceneNumber} clip has no stored video file, so it cannot be compiled.`);
    const tFf = deps.now();
    video = await compileWithFfmpeg(clips.map((c) => ({ storagePath: c.videoStoragePath! })), crf, { download: (p) => deps.download(p) });
    metrics.ffmpegMs = deps.now() - tFf;
  }
  const tUp = deps.now();
  await uploadResult(outputStoragePath, await withOverlays(compilationId, compiledScenes, video, crf), options.uploadTimeoutMs);
  metrics.uploadMs = deps.now() - tUp; metrics.totalMs = deps.now() - t0; metrics.method = method;
  return { outputStoragePath, method, sourceResolution, fallbackReason, metrics };
}

/** A compilation with no overlays returns its video untouched (one cheap query); only one with overlays runs the compositing pass. */
async function withOverlays(compilationId: number, scenes: CompiledScene[], video: Buffer, crf: number): Promise<Buffer> {
  const out = await applyOverlays(compilationId, scenes, video, crf);
  if (out.overlays > 0 && 'passes' in out) console.log(`[compilation] Job ${compilationId}: added ${out.overlays} B-roll overlay(s) in ${out.passes} pass(es), ${out.elapsedMs} ms`);
  return out.video;
}

async function uploadResult(outputStoragePath: string, video: Buffer, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<void> {
  // Store the compilation (Supabase Storage today; R2 once configured)
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      getStorage().put('videos', outputStoragePath, video, { contentType: 'video/mp4' }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('upload timed out')), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  } catch (uploadErr) {
    console.error('[compilation] Upload failed:', uploadErr);
    throw new CompilationError('Upload failed: the video was made but could not be saved. Please compile again.');
  }
}
