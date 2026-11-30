/**
 * The immutable snapshot of the approved selections a compilation is made from, and the rule that decides whether a compilation is still current.
 *
 *  - selectionKey: hash of the ordered (scene id, approved generation id) pairs. Same approvals -> same key; any change of an approved generation changes it.
 *  - snapshot: what the compilation was made from (scene ids, generation ids, the 1080p upscale of each, resolution mode). Written once, when the
 *    compilation is queued, inside the project lock, and never edited.
 *  - A compilation is STALE once the project's current approvals no longer produce its key. Stale compilations are kept (history) but are never the
 *    project's current final video. Staleness is recorded under the same project row lock that approval changes take (markStaleCompilations).
 */
import crypto from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '@/db';
import { generationUpscales, videoCompilations, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { finalUpscaleEnabled } from '@/services/upscale-jobs';

type H = Pick<typeof db, 'select' | 'update'>;

export interface SnapshotScene {
  sceneId: number; sceneNumber: number; position: number; generationId: number;
  mediaGenerationId: string | null; videoStoragePath: string | null;
  upscaleId: number | null; upscaleMediaGenerationId: string | null; upscaleStoragePath: string | null;
  trimStartMs?: number; trimEndMs?: number;
}
export interface SelectionSnapshot { projectId: number; selectionKey: string; upscaling: boolean; scenes: SnapshotScene[] }

export const selectionKeyOf = (pairs: Array<{ sceneId: number; generationId: number }>): string =>
  crypto.createHash('sha256').update(JSON.stringify(pairs.map((p) => [p.sceneId, p.generationId]))).digest('hex').slice(0, 32);

/** The key of the project's CURRENT approvals, or null while any active scene has no approved generation. */
export async function currentSelectionKey(projectId: number, h: H = db): Promise<string | null> {
  const [p] = await h.select({ workflow: videoProjects.workflow }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const rows = await h.select({ id: videoScreens.id, approved: videoScreens.approvedGenerationId, selected: videoScreens.selectedGenerationId }).from(videoScreens)
    .where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));
  // In the V1 flow what counts is the take selected for the cut; the earlier flow counts approvals.
  const scenes = rows.map((r) => ({ id: r.id, approved: p?.workflow === 'v1' ? (r.selected ?? r.approved) : r.approved }));
  if (scenes.length === 0 || scenes.some((s) => !s.approved)) return null;
  return selectionKeyOf(scenes.map((s) => ({ sceneId: s.id, generationId: s.approved as number })));
}

/** Builds the snapshot for the given selections (any order; stored in script order). Reads through the caller's transaction handle. */
export async function buildSnapshot(projectId: number, selections: Array<{ screenId: number; generationId: number }>, h: H = db): Promise<SelectionSnapshot> {
  const screens = await h.select().from(videoScreens).where(inArray(videoScreens.id, selections.map((s) => s.screenId)));
  const gens = await h.select().from(videoGenerations).where(inArray(videoGenerations.id, selections.map((s) => s.generationId)));
  const ups = await h.select().from(generationUpscales).where(and(inArray(generationUpscales.videoGenerationId, selections.map((s) => s.generationId)), eq(generationUpscales.status, 'completed'))).orderBy(sql`${generationUpscales.id} desc`);
  const upscaling = finalUpscaleEnabled();
  const scenes: SnapshotScene[] = screens.sort((a, b) => a.position - b.position || a.id - b.id).map((sc) => {
    const sel = selections.find((x) => x.screenId === sc.id)!;
    const g = gens.find((x) => x.id === sel.generationId);
    const up = upscaling ? ups.find((u) => u.videoGenerationId === sel.generationId && u.mediaGenerationId && u.storagePath) : undefined;
    return { sceneId: sc.id, sceneNumber: sc.screenNumber, position: sc.position, generationId: sel.generationId, mediaGenerationId: g?.mediaGenerationId ?? null, videoStoragePath: g?.videoStoragePath ?? null,
      upscaleId: up?.id ?? null, upscaleMediaGenerationId: up?.mediaGenerationId ?? null, upscaleStoragePath: up?.storagePath ?? null };
  });
  return { projectId, selectionKey: selectionKeyOf(scenes.map((s) => ({ sceneId: s.sceneId, generationId: s.generationId }))), upscaling, scenes };
}

/**
 * Marks every non-stale compilation of a project whose snapshot no longer matches the current approvals. Call it inside the transaction that holds the
 * project row lock and changed an approval. Only projects in the approval-gated flow (production started) are affected; compilations without a
 * snapshot (made before migration 0033) are never marked. Returns how many were marked.
 */
export async function markStaleCompilations(h: H, projectId: number, reason = 'The approved clips changed after this compilation was queued.'): Promise<number> {
  const [p] = await h.select({ started: videoProjects.productionStartedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!p?.started) return 0;
  const current = await currentSelectionKey(projectId, h);
  const now = Date.now();
  const rows = await h.update(videoCompilations).set({ staleAt: now, staleReason: reason, updatedAt: now })
    .where(and(eq(videoCompilations.videoProjectId, projectId), isNull(videoCompilations.staleAt), sql`${videoCompilations.selectionKey} is not null`,
      sql`${videoCompilations.kind} is distinct from 'export'`,   // an export is of an approved video and stays that
      current ? ne(videoCompilations.selectionKey, current) : sql`true`)).returning({ id: videoCompilations.id });
  return rows.length;
}
