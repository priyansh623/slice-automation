/**
 * The V1 "first cut, then approve" flow (video_projects.workflow = 'v1').
 *
 *   Scene 1 approved by a person ─► other scenes generate ─► each scene's FIRST finished take is selected for it (once; never switched automatically)
 *   every scene has a finished selected take ─► ONE first cut is queued (720p)
 *   a person changes a selected take, then applies ─► one revision of exactly that selection
 *   a person approves a finished cut ─► the approval is recorded and that exact 720p file is the export (see lib/export-strategy.ts)
 *
 * A later 'upscale-takes' export exists behind a setting and is not enabled.
 * Every decision is made under the project row lock, so repeats and simultaneous calls change nothing twice.
 */
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { brollRecommendations, compilationSceneSelections, generationUpscales, promptGenerationTasks, notifications, videoCompilationOverlayCounts, videoCompilations, videoGenerations, videoOverlays, videoProjects, videoScreens } from '@/db/schema.pg';
import { MAX_COMPILATION_CLIPS, MIN_COMPILATION_CLIPS } from '@/lib/compilation-versions';
import { dropBrokenOverlays, overlaysEnabled, snapshotOverlaysForCompilation } from '@/lib/overlays/service';
import { isDeletedProject } from '@/lib/project-deletion';
import { exportStrategy } from '@/lib/export-strategy';
import { getSilenceEditSkill, planSilenceEdits, trimsFor } from '@/services/silence-edits';
import { autoEditEnabled, dialogueState } from '@/services/auto-edit-gate';
import { buildSnapshot, markStaleCompilations } from '@/services/compilation-snapshot';

export class CutError extends Error { constructor(message: string, public readonly status = 409, public readonly code = 'not_ready') { super(message); } }

/** Character B-roll normally takes a few minutes. One that has not moved for this long no longer holds the video; it stays an option when it arrives. */
const BROLL_WAIT_MS = 20 * 60_000;

/** Whether B-roll for the first cut is still on its way: the scenes are being planned (the skill runs then), or a character video is still generating. */
async function brollStillComing(tx: Tx, projectId: number): Promise<boolean> {
  const planning = await tx.select({ id: promptGenerationTasks.id }).from(promptGenerationTasks)
    .where(and(eq(promptGenerationTasks.videoProjectId, projectId), inArray(promptGenerationTasks.taskType, ['plan_remaining', 'recommend_broll']), inArray(promptGenerationTasks.status, ['pending', 'processing']))).limit(1);
  if (planning.length) return true;
  // Every character B-roll that was asked for, by the skill or by a person, until it has settled (completed or failed).
  const making = await tx.select({ id: brollRecommendations.id }).from(brollRecommendations)
    .where(and(eq(brollRecommendations.videoProjectId, projectId), eq(brollRecommendations.status, 'generating'), gt(brollRecommendations.updatedAt, Date.now() - BROLL_WAIT_MS))).limit(1);
  return making.length > 0;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockProject(tx: Tx, projectId: number) {
  const [p] = await tx.select().from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
  if (!p || isDeletedProject(p)) throw new CutError('Not found', 404, 'not_found');
  if (p.workflow !== 'v1') throw new CutError('This project uses the earlier workflow.', 409, 'wrong_workflow');
  return p;
}

const activeScenes = (tx: Tx, projectId: number) =>
  tx.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));

export type NotificationType = 'first_cut_ready' | 'cut_ready' | 'cut_failed' | 'take_ready' | 'export_ready' | 'export_failed' | 'take_failed' | 'scene1_ready' | 'analysis_complete' | 'production_started' | 'broll_failed';
export async function notify(h: Pick<typeof db, 'insert'>, projectId: number, type: NotificationType, subjectId: number, message: string): Promise<void> {
  await h.insert(notifications).values({ videoProjectId: projectId, type, subjectId, message, createdAt: Date.now() }).onConflictDoNothing();
}

/**
 * A take finished. The scene gets it as its selected take only if it has none; a newer take never replaces a selection. Scene 1 is left alone: a person
 * chooses it. Only a replacement take is announced.
 */
export async function onTakeCompleted(generationId: number): Promise<void> {
  const [row] = await db.select({ screenId: videoScreens.id, projectId: videoScreens.videoProjectId, number: videoScreens.screenNumber, position: videoScreens.position, workflow: videoProjects.workflow, started: videoProjects.productionStartedAt, params: videoGenerations.params })
    .from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
    .where(and(eq(videoGenerations.id, generationId), eq(videoGenerations.status, 'completed'))).limit(1);
  if (!row || row.workflow !== 'v1' || !row.started) return;
  if ((row.params as { adopt?: string } | null)?.adopt === 'pending') return;   // asked for: the worker checks it and puts it in the video
  // Scene 1 is the person's choice: until they have approved a take, none is chosen for them.
  if (row.number === 1) {
    const [one] = await db.select({ approved: videoScreens.approvedGenerationId }).from(videoScreens).where(eq(videoScreens.id, row.screenId)).limit(1);
    if (!one?.approved) return;
  }
  const chosen = await db.update(videoScreens).set({ selectedGenerationId: generationId, updatedAt: Date.now() })
    .where(and(eq(videoScreens.id, row.screenId), isNull(videoScreens.selectedGenerationId), isNull(videoScreens.approvedGenerationId))).returning({ id: videoScreens.id });
  if (!chosen.length) await notify(db, row.projectId, 'take_ready', generationId, `A new take of scene ${row.number} is ready to review.`);
}

/** A person's choice of take. Earlier takes and cuts are kept; cuts made from a different selection become stale. */
export async function selectTake(projectId: number, screenId: number, generationId: number): Promise<{ changed: boolean }> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [screen] = await tx.select().from(videoScreens).where(and(eq(videoScreens.id, screenId), eq(videoScreens.videoProjectId, projectId))).limit(1);
    if (!screen) throw new CutError('Scene not found.', 404, 'not_found');
    const [g] = await tx.select().from(videoGenerations).where(and(eq(videoGenerations.id, generationId), eq(videoGenerations.videoScreenId, screenId))).limit(1);
    if (!g) throw new CutError('Take not found for this scene.', 404, 'not_found');
    if (g.status !== 'completed') throw new CutError('Only a finished video can be selected.', 409, 'not_finished');
    if ((screen.selectedGenerationId ?? screen.approvedGenerationId) === generationId) return { changed: false };
    await tx.update(videoScreens).set({ selectedGenerationId: generationId, updatedAt: Date.now() }).where(eq(videoScreens.id, screenId));
    await markStaleCompilations(tx, projectId, 'The selected takes changed after this video was made.');
    return { changed: true };
  });
}

async function selections(tx: Tx, projectId: number): Promise<Array<{ screenId: number; sceneNumber: number; generationId: number }> | { missing: number[] }> {
  const scenes = await activeScenes(tx, projectId);
  const ids = scenes.map((s) => s.selectedGenerationId ?? s.approvedGenerationId).filter((x): x is number => !!x);
  const done = ids.length ? await tx.select({ id: videoGenerations.id, screenId: videoGenerations.videoScreenId }).from(videoGenerations)
    .where(and(inArray(videoGenerations.id, ids), eq(videoGenerations.status, 'completed'))) : [];
  const finished = new Set(done.map((g) => `${g.screenId}:${g.id}`));
  const missing = scenes.filter((s) => !finished.has(`${s.id}:${s.selectedGenerationId ?? s.approvedGenerationId}`)).map((s) => s.screenNumber);
  if (scenes.length === 0 || missing.length) return { missing };
  return scenes.map((s) => ({ screenId: s.id, sceneNumber: s.screenNumber, generationId: (s.selectedGenerationId ?? s.approvedGenerationId)! }));
}

/** Whether a cut was made from the B-roll exactly as it is placed now. */
export async function sameBroll(tx: Pick<Tx, 'execute'>, projectId: number, compilationId: number): Promise<boolean> {
  if (!overlaysEnabled()) return true;
  const now = await tx.execute(sql`select concat_ws('|', id, anchor_screen_id, start_offset_ms, duration_ms, source_start_ms, asset_storage_path) as k from video_overlays where video_project_id = ${projectId} and status = 'ready' order by 1`);
  const then = await tx.execute(sql`select concat_ws('|', overlay_id, anchor_screen_id, start_offset_ms, duration_ms, source_start_ms, asset_storage_path) as k from video_compilation_overlays where compilation_id = ${compilationId} order by 1`);
  const keys = (r: unknown) => JSON.stringify(((Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as Array<{ k: string }>).map((x) => x.k));
  return keys(now) === keys(then);
}

/** B-roll that cannot be prepared is left out, and said so: it never keeps a video from being made. */
async function leaveOutBroken(tx: Tx, projectId: number): Promise<void> {
  const gone = overlaysEnabled() ? await dropBrokenOverlays(tx as never, projectId) : [];
  if (gone.length) await notify(tx, projectId, 'broll_failed', gone[0], `${gone.length === 1 ? 'A B-roll clip' : `${gone.length} B-roll clips`} could not be prepared and ${gone.length === 1 ? 'was' : 'were'} left out. You can add B-roll on the B-roll screen.`);
}

async function insertCut(tx: Tx, projectId: number, sel: Array<{ screenId: number; generationId: number }>, kind: 'first_cut' | 'revision'): Promise<{ compilationId: number; created: boolean }> {
  if (sel.length < MIN_COMPILATION_CLIPS || sel.length > MAX_COMPILATION_CLIPS) throw new CutError(`A video needs ${MIN_COMPILATION_CLIPS} to ${MAX_COMPILATION_CLIPS} scenes (this one has ${sel.length}).`, 422, 'scene_count');
  // A cut is made from the 720p takes: nothing is upscaled before approval.
  const built = await buildSnapshot(projectId, sel, tx);
  const trims = await trimsFor(sel.map((s) => s.generationId), tx);
  const snapshot = { ...built, upscaling: false, scenes: built.scenes.map((s) => { const t = trims.get(s.generationId); return { ...s, upscaleId: null, upscaleMediaGenerationId: null, upscaleStoragePath: null, ...(t && (t.trimStartMs || t.trimEndMs) ? { trimStartMs: t.trimStartMs, trimEndMs: t.trimEndMs } : {}) }; }) };
  const trimKey = (s: unknown) => JSON.stringify(((s as { scenes?: Array<{ generationId: number; trimStartMs?: number; trimEndMs?: number }> } | null)?.scenes ?? []).map((x) => [x.generationId, x.trimStartMs ?? 0, x.trimEndMs ?? 0]));
  const [same] = await tx.select({ id: videoCompilations.id, snapshot: videoCompilations.snapshot }).from(videoCompilations)
    .where(and(eq(videoCompilations.videoProjectId, projectId), eq(videoCompilations.selectionKey, snapshot.selectionKey), isNull(videoCompilations.staleAt), ne(videoCompilations.status, 'failed'), or(isNull(videoCompilations.kind), ne(videoCompilations.kind, 'export'))))
    .orderBy(desc(videoCompilations.id)).limit(1);
  // The same takes AND the same B-roll never make a second video, however often "apply" is pressed.
  if (same && (kind === 'first_cut' || (trimKey(same.snapshot) === trimKey(snapshot) && await sameBroll(tx, projectId, same.id)))) return { compilationId: same.id, created: false };
  const [running] = await tx.select({ id: videoCompilations.id, key: videoCompilations.selectionKey }).from(videoCompilations)
    .where(and(eq(videoCompilations.videoProjectId, projectId), inArray(videoCompilations.status, ['pending', 'processing']), or(isNull(videoCompilations.kind), ne(videoCompilations.kind, 'export')))).limit(1);
  if (running) {
    if (running.key === snapshot.selectionKey && await sameBroll(tx, projectId, running.id)) return { compilationId: running.id, created: false };
    throw new CutError('A video is still being made. Apply these changes when it finishes.', 409, 'cut_running');
  }
  const now = Date.now();
  const [row] = await tx.insert(videoCompilations).values({ videoProjectId: projectId, status: 'pending', kind, selectionKey: snapshot.selectionKey, snapshot, createdAt: now, updatedAt: now }).returning({ id: videoCompilations.id });
  await tx.insert(compilationSceneSelections).values(sel.map((s) => ({ compilationId: row.id, videoScreenId: s.screenId, videoGenerationId: s.generationId, createdAt: now })));
  if (overlaysEnabled()) {
    const overlays = await snapshotOverlaysForCompilation(tx as never, projectId, row.id, sel.map((s) => s.screenId));
    if ('blocked' in overlays) throw new CutError(overlays.blocked, 409, 'broll_blocked');
    if (overlays.count > 0) await tx.update(videoCompilationOverlayCounts).set({ overlayCount: overlays.count }).where(eq(videoCompilationOverlayCounts.id, row.id));
  }
  return { compilationId: row.id, created: true };
}

/** Queues the ONE automatic first cut when every scene has a finished selected take. No approval of the other scenes is needed. */
export async function maybeFirstCut(projectId: number): Promise<{ queued: boolean; reason?: string; compilationId?: number }> {
  // Edit decisions are a model call, so they are made before any lock; with no editing skill this does nothing.
  if (getSilenceEditSkill()) await planSilenceEdits(projectId);
  try {
    return await db.transaction(async (tx) => {
      const p = await lockProject(tx, projectId);
      if (!p.productionStartedAt) return { queued: false, reason: 'scene_1_not_approved' };
      if (p.autoCompileQueuedAt) return { queued: false, reason: 'already_queued' };
      const sel = await selections(tx, projectId);
      if ('missing' in sel) return { queued: false, reason: 'scene_videos' };
      if (autoEditEnabled() && !(await dialogueState(sel, tx)).ready) return { queued: false, reason: 'dialogue' };
      if (await brollStillComing(tx, projectId)) return { queued: false, reason: 'broll' };
      await leaveOutBroken(tx, projectId);
      const cut = await insertCut(tx, projectId, sel, 'first_cut');
      await tx.update(videoProjects).set({ autoCompileQueuedAt: Date.now() }).where(eq(videoProjects.id, projectId));
      return { queued: cut.created, compilationId: cut.compilationId };
    });
  } catch (err) {
    if (err instanceof CutError) {
      // Waiting will not change this, so the person is told instead of left watching.
      if (err.code === 'scene_count') await notify(db, projectId, 'cut_failed', -projectId, err.message);
      return { queued: false, reason: err.code };
    }
    throw err;
  }
}

export type ApplyResult = { compilationId: number | null; created: boolean; waitingForScenes?: number[]; waiting?: boolean };
const IN_FLIGHT = ['queued', 'submitting', 'pending', 'processing', 'downloading'];

/**
 * "Apply changes": one revision of the current selection and B-roll. When something it needs is still being made (a scene without a finished selected
 * take that has a video in flight, B-roll being prepared, or an earlier video still being assembled) the request is REMEMBERED and carried out by the
 * worker when ready; nothing finished is redone. When a scene cannot become ready by itself (failed, unconfirmed, nothing queued), it says which.
 */
export async function applyChanges(projectId: number): Promise<ApplyResult> {
  if (getSilenceEditSkill()) await planSilenceEdits(projectId);
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const remember = async (waitingForScenes: number[]): Promise<ApplyResult> => {
      await tx.update(videoProjects).set({ applyRequestedAt: sql`coalesce(${videoProjects.applyRequestedAt}, ${Date.now()})` }).where(eq(videoProjects.id, projectId));
      return { compilationId: null, created: false, waiting: true, ...(waitingForScenes.length ? { waitingForScenes } : {}) };
    };
    const done = async (r: { compilationId: number; created: boolean }): Promise<ApplyResult> => {
      await tx.update(videoProjects).set({ applyRequestedAt: null }).where(eq(videoProjects.id, projectId));
      return r;
    };
    const sel = await selections(tx, projectId);
    if ('missing' in sel) {
      const scenes = (await activeScenes(tx, projectId)).filter((s) => sel.missing.includes(s.screenNumber));
      const busy = scenes.length ? await tx.select({ screenId: videoGenerations.videoScreenId }).from(videoGenerations).where(and(inArray(videoGenerations.videoScreenId, scenes.map((s) => s.id)), inArray(videoGenerations.status, IN_FLIGHT))) : [];
      const stuck = scenes.filter((s) => !busy.some((b) => b.screenId === s.id)).map((s) => s.screenNumber);
      if (scenes.length === 0 || stuck.length) throw new CutError(`Scene ${(stuck.length ? stuck : sel.missing).join(', ')} needs a finished take that is selected.`, 409, 'scene_videos');
      return remember(sel.missing);
    }
    if (autoEditEnabled()) {
      const spoken = await dialogueState(sel, tx);
      if (spoken.stopped.length) throw new CutError(spoken.stopped.join(' '), 409, 'dialogue');
      if (!spoken.ready) return remember([]);
    }
    // Everything already asked for is in the video: takes being made to replace a scene's, and character B-roll on its way.
    const [take] = await tx.select({ id: videoGenerations.id }).from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId))
      .where(and(eq(videoScreens.videoProjectId, projectId), sql`${videoGenerations.params}->>'adopt' = 'pending'`)).limit(1);
    if (take || await brollStillComing(tx, projectId)) return remember([]);
    await leaveOutBroken(tx, projectId);
    try { return await done(await insertCut(tx, projectId, sel, 'revision')); }
    catch (err) {
      // Both of these resolve by themselves. (insertCut refuses before writing anything, except for B-roll, which is checked first below.)
      if (err instanceof CutError && err.code === 'cut_running') return remember([]);
      throw err;
    }
  }).catch(async (err) => {
    // B-roll still being prepared rolls the attempt back; the request itself is then remembered. A failed B-roll needs the person.
    if (!(err instanceof CutError) || err.code !== 'broll_blocked') throw err;
    const preparing = await db.select({ id: videoOverlays.id }).from(videoOverlays).where(and(eq(videoOverlays.videoProjectId, projectId), eq(videoOverlays.status, 'preparing'))).limit(1);
    if (!preparing.length) throw err;
    await db.update(videoProjects).set({ applyRequestedAt: Date.now() }).where(eq(videoProjects.id, projectId));
    return { compilationId: null, created: false, waiting: true };
  });
}

/** Carries out remembered "apply changes" requests. One that can no longer happen by itself is dropped and said so. */
export async function applySweep(): Promise<void> {
  const open = await db.select({ id: videoProjects.id, at: videoProjects.applyRequestedAt }).from(videoProjects)
    .where(and(eq(videoProjects.workflow, 'v1'), gt(videoProjects.applyRequestedAt, 0), or(isNull(videoProjects.archivedAt), gt(videoProjects.archivedAt, 0))));
  for (const p of open) {
    try { await applyChanges(p.id); }
    catch (err) {
      if (!(err instanceof CutError)) throw err;
      await db.update(videoProjects).set({ applyRequestedAt: null }).where(eq(videoProjects.id, p.id));
      await notify(db, p.id, 'cut_failed', -Math.floor(p.at! / 1000), `The updated video could not start. ${err.message}`);
    }
  }
}

/** Records the final approval of one finished, current cut and queues its export. A repeat returns the same export; a failed export is retried. */
export async function approveCut(projectId: number, compilationId: number, userId: string): Promise<{ exportId: number | null; status: string }> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [cut] = await tx.select().from(videoCompilations).where(and(eq(videoCompilations.id, compilationId), eq(videoCompilations.videoProjectId, projectId))).limit(1);
    if (!cut || cut.kind === 'export') throw new CutError('Video not found.', 404, 'not_found');
    if (cut.status !== 'completed') throw new CutError('Only a finished video can be approved.', 409, 'not_finished');
    const [existing] = await tx.select().from(videoCompilations).where(and(eq(videoCompilations.parentCompilationId, cut.id), eq(videoCompilations.kind, 'export'))).limit(1);
    // A video approved earlier stays downloadable after later edits; only a NEW approval of an outdated video is refused.
    if (!existing && !cut.approvedAt && cut.staleAt) throw new CutError('The takes changed after this video was made. Apply the changes first.', 409, 'stale');
    const now = Date.now();
    if (!cut.approvedAt) await tx.update(videoCompilations).set({ approvedAt: now, approvedBy: userId }).where(eq(videoCompilations.id, cut.id));
    // V1: the export is the approved file itself. Nothing is queued, so there is nothing to recompile or to pay for; a failed download is just requested again.
    if (exportStrategy() === 'original') {
      if (!cut.outputStoragePath) throw new CutError('The video file is missing.', 409, 'no_file');
      await notify(tx, projectId, 'export_ready', cut.id, 'Your export is ready to download.');
      return { exportId: cut.id, status: 'ready' };
    }
    const clips = await tx.select().from(compilationSceneSelections).where(eq(compilationSceneSelections.compilationId, cut.id));
    let exportId = existing?.id;
    let status = existing?.status ?? 'pending';
    if (!existing) {
      const [row] = await tx.insert(videoCompilations).values({ videoProjectId: projectId, status: 'pending', kind: 'export', parentCompilationId: cut.id, selectionKey: cut.selectionKey, createdAt: now, updatedAt: now }).returning({ id: videoCompilations.id });
      exportId = row.id;
      await tx.insert(compilationSceneSelections).values(clips.map((c) => ({ compilationId: row.id, videoScreenId: c.videoScreenId, videoGenerationId: c.videoGenerationId, createdAt: now })));
      // The approved cut's B-roll placements, unchanged.
      await tx.execute(sql`insert into video_compilation_overlays (compilation_id, overlay_id, kind, track, anchor_screen_id, start_offset_ms, duration_ms, source_start_ms, asset_storage_path, asset_width, asset_height, asset_duration_ms, resolved_start_ms, resolved_end_ms, created_at)
        select ${row.id}, overlay_id, kind, track, anchor_screen_id, start_offset_ms, duration_ms, source_start_ms, asset_storage_path, asset_width, asset_height, asset_duration_ms, resolved_start_ms, resolved_end_ms, ${now} from video_compilation_overlays where compilation_id = ${cut.id}`);
      await tx.execute(sql`update video_compilations set overlay_count = (select overlay_count from video_compilations where id = ${cut.id}) where id = ${row.id}`);
    } else if (existing.status === 'failed') {
      await tx.update(videoCompilations).set({ status: 'pending', errorMessage: null, claimedAt: null, updatedAt: now }).where(eq(videoCompilations.id, existing.id));
      status = 'pending';
    }
    // One upscale per take; a finished or running one is kept. A failed one gets a new attempt; an unconfirmed one is never resent without a person confirming.
    if (status === 'pending') {
      for (const c of clips) {
        await tx.insert(generationUpscales).values({ videoGenerationId: c.videoGenerationId, resolution: '1080p', status: 'queued', attempts: 0, createdAt: now, updatedAt: now }).onConflictDoNothing();
      }
    }
    return { exportId: exportId!, status };
  });
}

/** Exports waiting for upscales: ready ones are left for the compile loop; one whose upscale failed is failed (retried by approving again). */
export async function settleExports(): Promise<{ waiting: number[]; ready: number[] }> {
  const open = await db.select().from(videoCompilations).where(and(eq(videoCompilations.kind, 'export'), eq(videoCompilations.status, 'pending')));
  const waiting: number[] = []; const ready: number[] = [];
  for (const e of open) {
    const clips = await db.select({ g: compilationSceneSelections.videoGenerationId }).from(compilationSceneSelections).where(eq(compilationSceneSelections.compilationId, e.id));
    const ups = await db.select().from(generationUpscales).where(inArray(generationUpscales.videoGenerationId, clips.map((c) => c.g))).orderBy(asc(generationUpscales.id));
    const latest = new Map(ups.map((u) => [u.videoGenerationId, u]));
    const done = new Set(ups.filter((u) => u.status === 'completed').map((u) => u.videoGenerationId));
    if (clips.every((c) => done.has(c.g))) { ready.push(e.id); continue; }
    const broken = clips.find((c) => !done.has(c.g) && ['failed', 'cancelled'].includes(latest.get(c.g)?.status ?? ''));
    if (broken) {
      const failed = await db.update(videoCompilations).set({ status: 'failed', errorMessage: 'The export could not be finished: a scene could not be upscaled. Approve again to retry; finished work is kept.', updatedAt: Date.now() })
        .where(and(eq(videoCompilations.id, e.id), eq(videoCompilations.status, 'pending'))).returning({ id: videoCompilations.id });
      if (failed.length) await notify(db, e.videoProjectId, 'export_failed', e.id, 'The export failed. You can retry it.');
    } else waiting.push(e.id);
  }
  return { waiting, ready };
}

/** Catches anything an event missed (a restart between a completion and its follow-up). Safe to run on every pass. */
export async function v1Sweep(): Promise<void> {
  const projects = await db.select({ id: videoProjects.id }).from(videoProjects)
    .where(and(eq(videoProjects.workflow, 'v1'), gt(videoProjects.productionStartedAt, 0), isNull(videoProjects.autoCompileQueuedAt), or(isNull(videoProjects.archivedAt), gt(videoProjects.archivedAt, 0))));
  for (const p of projects) await maybeFirstCut(p.id);
  await applySweep();
}
