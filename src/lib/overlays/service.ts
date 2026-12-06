/**
 * B-roll overlays on a video project: create, list, move, trim, replace, remove. All changes happen under the project row lock (the
 * same lock scene add/delete and compilation requests take), so placements, the limit and a compilation's snapshot always see a
 * consistent project. Overlays are positioned relative to a Flow scene; nothing here changes a Flow scene.
 */
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { brollClips, brollRecommendations, characterBrollItems, characterBrollTakes, promptGenerationTasks, videoCompilationOverlays, videoGenerations, videoOverlays, videoProjects, videoScreens } from '@/db/schema.pg';
import { buildSceneSpans, checkPlacement, firstFreePlacement, resolveOverlays, type OverlayTiming, type SceneSpan, type TimelineProblem } from './timeline';

export const overlaysEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => ['1', 'true', 'on', 'yes'].includes((env.BROLL_OVERLAYS_ENABLED ?? '').toLowerCase());
export const overlayLimit = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.BROLL_OVERLAY_LIMIT); return Number.isInteger(n) && n > 0 ? n : 20; };
export const DEFAULT_OVERLAY_MS = 3000;
export const MIN_OVERLAY_MS = 500;
/** Used for a scene whose length is not known yet (before it has a clip). Compilation always uses the real length. */
export const FALLBACK_SCENE_MS = 8000;

export class OverlayError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

type Tx = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;
export type OverlayRow = typeof videoOverlays.$inferSelect;

/** The Flow scenes in the order they are compiled (position order, deleted scenes excluded) with their best known length. */
export async function planningSpans(tx: Tx, projectId: number): Promise<{ spans: SceneSpan[]; sceneNumbers: Map<number, number>; durationsKnown: Map<number, boolean> }> {
  const screens = await tx.select({ id: videoScreens.id, screenNumber: videoScreens.screenNumber, position: videoScreens.position, durationSeconds: videoScreens.durationSeconds, selectedGenerationId: videoScreens.selectedGenerationId })
    .from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
  const ids = screens.map((s) => s.id);
  const gens = ids.length === 0 ? [] : await tx.select({ screenId: videoGenerations.videoScreenId, durationSeconds: videoGenerations.durationSeconds, status: videoGenerations.status, id: videoGenerations.id, params: videoGenerations.params })
    .from(videoGenerations).where(inArray(videoGenerations.videoScreenId, ids)).orderBy(desc(videoGenerations.id));
  const genLen = new Map<number, number>();
  for (const g of gens) if (g.status === 'completed' && g.durationSeconds && !genLen.has(g.screenId)) genLen.set(g.screenId, g.durationSeconds);
  // A chosen take decides the length (V1); a newer take that was not chosen must not change the timeline.
  // If the take was auto-edited, use the actual edited length rather than the requested duration.
  for (const s of screens) {
    const chosen = gens.find((g) => g.id === s.selectedGenerationId);
    if (!chosen) continue;
    const editedMs = (chosen.params as { edit?: { editedMs?: number } } | null)?.edit?.editedMs;
    if (editedMs) { genLen.set(s.id, editedMs / 1000); continue; }
    if (chosen.durationSeconds) genLen.set(s.id, chosen.durationSeconds);
  }
  const known = new Map<number, boolean>();
  const clips = screens.map((s) => { const sec = genLen.get(s.id) ?? s.durationSeconds ?? null; known.set(s.id, sec != null); return { screenId: s.id, durationMs: (sec ?? FALLBACK_SCENE_MS / 1000) * 1000 }; });
  return { spans: buildSceneSpans(clips), sceneNumbers: new Map(screens.map((s) => [s.id, s.screenNumber])), durationsKnown: known };
}

const timing = (o: OverlayRow): OverlayTiming => ({ id: o.id, track: o.track, anchorScreenId: o.anchorScreenId, startOffsetMs: o.startOffsetMs, durationMs: o.durationMs, sourceStartMs: o.sourceStartMs, assetDurationMs: o.assetDurationMs });

export interface OverlayView extends OverlayRow {
  /** The anchor scene was deleted: the overlay is kept, flagged, and never moved to another scene. */
  needsAttention: boolean;
  attentionReason: string | null;
  anchorSceneNumber: number | null;
  /** Placement on the video's clock using the scene lengths known now (the compile uses the real ones). */
  startMs: number | null;
  endMs: number | null;
  problems: TimelineProblem[];
}

export async function listOverlays(projectId: number, tx: Tx = db): Promise<{ overlays: OverlayView[]; scenes: Array<SceneSpan & { sceneNumber: number; lengthKnown: boolean }>; totalMs: number; limit: number }> {
  const { spans, sceneNumbers, durationsKnown } = await planningSpans(tx, projectId);
  const rows = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId)).orderBy(asc(videoOverlays.createdAt), asc(videoOverlays.id));
  const { resolved, problems } = resolveOverlays(spans, rows.map(timing));
  const byId = new Map(resolved.map((r) => [r.id, r]));
  const overlays: OverlayView[] = rows.map((o) => {
    const r = byId.get(o.id);
    const mine = problems.filter((p) => p.overlayId === o.id);
    const anchorGone = mine.find((p) => p.code === 'anchor_missing');
    return { ...o, needsAttention: !!anchorGone || o.status === 'failed', attentionReason: anchorGone ? 'Its Flow scene was deleted. Move it to another scene or remove it.' : o.status === 'failed' ? (o.errorMessage ?? 'Preparing this clip failed.') : null,
      anchorSceneNumber: sceneNumbers.get(o.anchorScreenId) ?? null, startMs: r?.startMs ?? null, endMs: r?.endMs ?? null, problems: mine };
  });
  const total = spans.reduce((t, s) => Math.max(t, s.startMs + s.durationMs), 0);
  return { overlays, scenes: spans.map((s) => ({ ...s, sceneNumber: sceneNumbers.get(s.screenId) ?? 0, lengthKnown: durationsKnown.get(s.screenId) ?? false })), totalMs: total, limit: overlayLimit() };
}

async function lockProject(tx: Tx, projectId: number) { await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update'); }
const clipMsFor = (c: { durationSeconds: number | null }): number | null => (c.durationSeconds != null ? c.durationSeconds * 1000 : null);
const clampDuration = (want: number, assetMs: number | null | undefined, sourceStart: number) => { const room = assetMs != null ? Math.max(0, assetMs - sourceStart) : Infinity; return Math.max(0, Math.min(want, room)); };

export interface CreateGeneric { brollClipId: number; anchorScreenId?: number; startOffsetMs?: number; durationMs?: number; sourceStartMs?: number; track?: number }

/** Places a library clip as an overlay. The library original is only referenced; a silent normalised copy is made by the worker. */
export async function createGenericOverlay(projectId: number, userId: string, input: CreateGeneric): Promise<OverlayRow> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [clip] = await tx.select().from(brollClips).where(eq(brollClips.id, input.brollClipId)).limit(1);
    if (!clip) throw new OverlayError(404, 'clip_not_found', 'That clip is not in the B-roll library.');
    const existing = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
    if (existing.length >= overlayLimit()) throw new OverlayError(409, 'overlay_limit', `A video can have at most ${overlayLimit()} B-roll overlays.`);
    const { spans } = await planningSpans(tx, projectId);
    if (spans.length === 0) throw new OverlayError(422, 'no_scenes', 'Add Flow scenes before adding B-roll.');
    const track = input.track ?? 0;
    const sourceStart = Math.max(0, Math.round(input.sourceStartMs ?? 0));
    const assetMs = clip.durationSeconds != null ? clip.durationSeconds * 1000 : null;
    const wanted = Math.round(input.durationMs ?? DEFAULT_OVERLAY_MS);
    const duration = clampDuration(wanted, assetMs, sourceStart);
    if (duration < MIN_OVERLAY_MS) throw new OverlayError(422, 'too_short', `The overlay would be shorter than ${MIN_OVERLAY_MS / 1000} s. Choose an earlier trim point.`);
    let anchor = input.anchorScreenId; let offset = input.startOffsetMs;
    if (anchor == null) {
      const free = firstFreePlacement(spans, existing.map(timing), duration, track);
      if (!free) throw new OverlayError(409, 'no_room', 'There is no free space on the B-roll track for a clip this long.');
      anchor = free.anchorScreenId; offset = free.startOffsetMs;
    }
    const candidate: OverlayTiming = { id: -1, track, anchorScreenId: anchor, startOffsetMs: Math.round(offset ?? 0), durationMs: duration, sourceStartMs: sourceStart, assetDurationMs: assetMs };
    const problems = checkPlacement(spans, existing.map(timing), candidate);
    if (problems.length > 0) throw new OverlayError(409, problems[0].code, problems[0].message);
    const now = Date.now();
    const [row] = await tx.insert(videoOverlays).values({ videoProjectId: projectId, kind: 'generic', track, anchorScreenId: candidate.anchorScreenId, startOffsetMs: candidate.startOffsetMs, durationMs: candidate.durationMs, sourceStartMs: sourceStart, assetDurationMs: assetMs, brollClipId: clip.id, status: 'preparing', createdBy: userId, createdAt: now, updatedAt: now }).returning();
    return row;
  });
}

export interface UpdateOverlay { anchorScreenId?: number; startOffsetMs?: number; durationMs?: number; sourceStartMs?: number; track?: number; replaceWithBrollClipId?: number }

export async function updateOverlay(projectId: number, overlayId: number, patch: UpdateOverlay): Promise<OverlayRow> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const all = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
    const cur = all.find((o) => o.id === overlayId);
    if (!cur) throw new OverlayError(404, 'not_found', 'Overlay not found.');
    const { spans } = await planningSpans(tx, projectId);
    // Any edit by a person makes the placement theirs: the automatic arrangement never moves it again.
    const values: Partial<typeof videoOverlays.$inferInsert> = { updatedAt: Date.now(), placementSource: 'manual' };
    let assetMs = cur.assetDurationMs;
    if (patch.replaceWithBrollClipId != null) {
      if (cur.kind !== 'generic') throw new OverlayError(422, 'not_generic', 'Only a library clip can be replaced this way. Character B-roll is made and changed on the Generation screen.');
      const [clip] = await tx.select().from(brollClips).where(eq(brollClips.id, patch.replaceWithBrollClipId)).limit(1);
      if (!clip) throw new OverlayError(404, 'clip_not_found', 'That clip is not in the B-roll library.');
      Object.assign(values, { brollClipId: clip.id, status: 'preparing', assetStoragePath: null, assetWidth: null, assetHeight: null, assetDurationMs: clipMsFor(clip), errorMessage: null, claimedAt: null, sourceStartMs: 0 });
      assetMs = clip.durationSeconds != null ? clip.durationSeconds * 1000 : null;
    }
    const next: OverlayTiming = {
      id: cur.id, track: patch.track ?? cur.track, anchorScreenId: patch.anchorScreenId ?? cur.anchorScreenId,
      startOffsetMs: Math.max(0, Math.round(patch.startOffsetMs ?? cur.startOffsetMs)),
      sourceStartMs: Math.max(0, Math.round(values.sourceStartMs !== undefined && patch.sourceStartMs === undefined ? 0 : patch.sourceStartMs ?? cur.sourceStartMs)),
      durationMs: Math.round(patch.durationMs ?? cur.durationMs), assetDurationMs: assetMs,
    };
    if (next.durationMs < MIN_OVERLAY_MS) throw new OverlayError(422, 'too_short', `An overlay must be at least ${MIN_OVERLAY_MS / 1000} s long.`);
    if (assetMs != null && next.sourceStartMs + MIN_OVERLAY_MS > assetMs) throw new OverlayError(422, 'trim_beyond_clip', 'The trim point is past the end of the clip.');
    next.durationMs = clampDuration(next.durationMs, assetMs, next.sourceStartMs);
    const problems = checkPlacement(spans, all.map(timing), next);
    if (problems.length > 0) throw new OverlayError(409, problems[0].code, problems[0].message);
    Object.assign(values, { track: next.track, anchorScreenId: next.anchorScreenId, startOffsetMs: next.startOffsetMs, durationMs: next.durationMs, sourceStartMs: next.sourceStartMs });
    const [row] = await tx.update(videoOverlays).set(values).where(eq(videoOverlays.id, overlayId)).returning();
    return row;
  });
}

/** Removes the overlay. Compilations that already used it keep their frozen copy; the stored clip is left in place for them. */
export async function deleteOverlay(projectId: number, overlayId: number): Promise<void> {
  await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const [cur] = await tx.select({ id: videoOverlays.id }).from(videoOverlays).where(and(eq(videoOverlays.id, overlayId), eq(videoOverlays.videoProjectId, projectId))).limit(1);
    if (!cur) throw new OverlayError(404, 'not_found', 'Overlay not found.');
    await tx.update(videoCompilationOverlays).set({ overlayId: null }).where(eq(videoCompilationOverlays.overlayId, overlayId));
    await tx.delete(videoOverlays).where(eq(videoOverlays.id, overlayId));
  });
}

/** Puts a failed generic overlay back in the queue for the worker. */
export async function retryOverlay(projectId: number, overlayId: number): Promise<OverlayRow> {
  const [row] = await db.update(videoOverlays).set({ status: 'preparing', errorMessage: null, claimedAt: null, updatedAt: Date.now() })
    .where(and(eq(videoOverlays.id, overlayId), eq(videoOverlays.videoProjectId, projectId), eq(videoOverlays.status, 'failed'), eq(videoOverlays.kind, 'generic'))).returning();
  if (!row) throw new OverlayError(409, 'not_retryable', 'Only a failed library clip can be retried.');
  return row;
}

/** A clip that is still being prepared after this long is not coming (one that nobody has started on yet is given longer). */
const PREPARING_LIMIT_MS = 20 * 60_000;

/** Takes B-roll that can never be in the video off the timeline (it failed to prepare, or its scene is gone), so it cannot hold the video back. */
export async function dropBrokenOverlays(tx: Tx, projectId: number): Promise<number[]> {
  const rows = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
  if (!rows.length) return [];
  const active = new Set((await planningSpans(tx, projectId)).spans.map((s) => s.screenId));
  const broken = rows.filter((o) => !active.has(o.anchorScreenId) || o.status === 'failed' || (o.status === 'preparing' && o.updatedAt < Date.now() - PREPARING_LIMIT_MS * (o.claimedAt ? 1 : 2))).map((o) => o.id);
  await removeOverlays(tx, broken);
  return broken;
}

async function removeOverlays(tx: Tx, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await tx.update(videoCompilationOverlays).set({ overlayId: null }).where(inArray(videoCompilationOverlays.overlayId, ids));
  await tx.delete(videoOverlays).where(inArray(videoOverlays.id, ids));
}

/**
 * Removes all B-roll from the timeline. Character B-roll that has not been sent yet is not made (nothing is paid for); one already being made is kept as an
 * option and no longer placed by itself.
 */
export async function removeAllBroll(projectId: number): Promise<{ removed: number }> {
  return db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const choosing = await tx.select({ id: promptGenerationTasks.id }).from(promptGenerationTasks)
      .where(and(eq(promptGenerationTasks.videoProjectId, projectId), inArray(promptGenerationTasks.taskType, ['plan_remaining', 'recommend_broll']), inArray(promptGenerationTasks.status, ['pending', 'processing']))).limit(1);
    if (choosing.length) throw new OverlayError(409, 'choosing', 'B-roll is still being chosen for this video. Try again in a minute.');
    const rows = await tx.select({ id: videoOverlays.id }).from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
    await removeOverlays(tx, rows.map((r) => r.id));
    const now = Date.now();
    const making = (await tx.update(brollRecommendations).set({ status: 'unplaced', note: 'All B-roll was removed.', updatedAt: now })
      .where(and(eq(brollRecommendations.videoProjectId, projectId), eq(brollRecommendations.status, 'generating'))).returning({ id: brollRecommendations.id })).map((r) => r.id);
    if (making.length) {
      await tx.update(brollRecommendations).set({ identityStatus: null }).where(and(inArray(brollRecommendations.id, making), eq(brollRecommendations.identityStatus, 'queued')));
      await tx.update(characterBrollTakes).set({ status: 'failed', errorMessage: 'All B-roll was removed.', updatedAt: now }).where(and(inArray(characterBrollTakes.recommendationId, making), eq(characterBrollTakes.status, 'queued')));
    }
    return { removed: rows.length };
  });
}

/**
 * Freezes the project's overlays for a compilation being requested. Runs INSIDE the compilation request's transaction (which already
 * holds the project lock). Refuses, with a message the page can show, if any overlay cannot be compiled: still preparing, failed, or
 * on a scene that no longer exists (never silently moved). Overlays on scenes that are not part of this compilation are refused too,
 * so a compilation of a subset of scenes cannot lose B-roll without anyone noticing.
 */
export async function snapshotOverlaysForCompilation(tx: Tx, projectId: number, compilationId: number, compiledScreenIds: readonly number[]): Promise<{ count: number } | { blocked: string; code: string }> {
  const rows = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId)).orderBy(asc(videoOverlays.id));
  if (rows.length === 0) return { count: 0 };
  const active = new Set((await planningSpans(tx, projectId)).spans.map((s) => s.screenId));
  const compiled = new Set(compiledScreenIds);
  const gone = rows.filter((o) => !active.has(o.anchorScreenId));
  if (gone.length > 0) return { code: 'overlay_scene_deleted', blocked: 'A B-roll overlay is attached to a scene that was deleted. Move it to another scene or remove it, then compile again.' };
  const notReady = rows.filter((o) => o.status !== 'ready' || !o.assetStoragePath);
  if (notReady.length > 0) return { code: 'overlay_not_ready', blocked: notReady.some((o) => o.status === 'failed') ? 'A B-roll clip failed to prepare. Retry or remove it, then compile again.' : 'A B-roll clip is still being prepared. Try again in a moment.' };
  const outside = rows.filter((o) => !compiled.has(o.anchorScreenId));
  if (outside.length > 0) return { code: 'overlay_scene_not_compiled', blocked: 'A B-roll overlay is attached to a scene that is not part of this compilation. Include that scene or remove the overlay.' };
  const now = Date.now();
  await tx.insert(videoCompilationOverlays).values(rows.map((o) => ({ compilationId, overlayId: o.id, kind: o.kind, track: o.track, anchorScreenId: o.anchorScreenId, startOffsetMs: o.startOffsetMs, durationMs: o.durationMs, sourceStartMs: o.sourceStartMs, assetStoragePath: o.assetStoragePath!, assetWidth: o.assetWidth, assetHeight: o.assetHeight, assetDurationMs: o.assetDurationMs, createdAt: now })));
  return { count: rows.length };
}

// The character item table is read by the Character B-roll service; re-exported here so callers have one import for overlay data.
export { characterBrollItems };

/**
 * Two library clips change places in ONE transaction: both slots change or neither does. The caller says which clip it saw in each slot, so a repeat
 * (or a change made elsewhere meanwhile) is refused and never swaps back or leaves the same clip twice.
 */
export async function swapOverlays(projectId: number, a: { overlayId: number; brollClipId: number }, b: { overlayId: number; brollClipId: number }): Promise<void> {
  await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    const all = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
    const rows = [a, b].map((x) => {
      const o = all.find((r) => r.id === x.overlayId);
      if (!o) throw new OverlayError(404, 'not_found', 'Overlay not found.');
      if (o.kind !== 'generic') throw new OverlayError(422, 'not_generic', 'Only two library clips can change places.');
      if (o.brollClipId !== x.brollClipId) throw new OverlayError(409, 'changed', 'The timeline has changed. Check it and try again.');
      return o;
    });
    if (rows[0].id === rows[1].id) throw new OverlayError(422, 'same_overlay', 'Choose two different clips.');
    for (const [slot, incoming] of [[rows[0], b.brollClipId], [rows[1], a.brollClipId]] as const) {
      const [clip] = await tx.select().from(brollClips).where(eq(brollClips.id, incoming)).limit(1);
      if (!clip) throw new OverlayError(404, 'clip_not_found', 'That clip is not in the B-roll library.');
      const assetMs = clipMsFor(clip);
      // A shorter clip shortens its slot; it never grows into a neighbour.
      const durationMs = clampDuration(slot.durationMs, assetMs, 0);
      if (durationMs < MIN_OVERLAY_MS) throw new OverlayError(422, 'too_short', 'One of the clips is too short for the other place.');
      await tx.update(videoOverlays).set({ brollClipId: clip.id, durationMs, sourceStartMs: 0, status: 'preparing', assetStoragePath: null, assetWidth: null, assetHeight: null, assetDurationMs: assetMs, errorMessage: null, claimedAt: null, placementSource: 'manual', updatedAt: Date.now() })
        .where(eq(videoOverlays.id, slot.id));
    }
  });
}
