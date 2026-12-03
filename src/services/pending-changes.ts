/**
 * V1 Make Changes: paid scene regenerations wait here until the person approves them. Choosing, changing or removing one costs nothing.
 * Approval names exactly what was shown (scene, prompt version, seconds); if anything differs, nothing is queued and the person looks again.
 */
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { screenPromptVersions, v1PendingChanges, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { isDeletedProject } from '@/lib/project-deletion';
import { queueSceneGeneration } from '@/services/video-jobs';

export class PendingError extends Error { constructor(message: string, public readonly status: number, public readonly code: string) { super(message); } }
export interface PendingChange { screenId: number; sceneNumber: number; promptVersionId: number; promptVersion: number; durationSeconds: number }
export type Approved = Pick<PendingChange, 'screenId' | 'promptVersionId' | 'durationSeconds'>;
type Handle = Pick<typeof db, 'select' | 'insert' | 'delete'>;

/** A take the person asked for goes into the video by itself once it is finished (see adoptNewTakes), unless they choose another one meanwhile. */
export const adoptWhenReady = (over: number | null) => sql`coalesce(${videoGenerations.params}, '{}'::jsonb) || ${JSON.stringify({ adopt: 'pending', adoptOver: over })}::jsonb`;

export async function listPending(projectId: number, h: Handle = db): Promise<PendingChange[]> {
  const rows = await h.select({ screenId: v1PendingChanges.videoScreenId, durationSeconds: v1PendingChanges.durationSeconds, sceneNumber: videoScreens.screenNumber })
    .from(v1PendingChanges).innerJoin(videoScreens, eq(videoScreens.id, v1PendingChanges.videoScreenId))
    .where(eq(v1PendingChanges.videoProjectId, projectId)).orderBy(asc(videoScreens.position));
  const out: PendingChange[] = [];
  for (const r of rows) {
    const [pv] = await h.select({ id: screenPromptVersions.id, version: screenPromptVersions.version }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, r.screenId)).orderBy(desc(screenPromptVersions.version)).limit(1);
    if (pv) out.push({ ...r, promptVersionId: pv.id, promptVersion: pv.version });
  }
  return out;
}

async function lockV1(tx: Pick<typeof db, 'select'>, projectId: number) {
  const [p] = await tx.select().from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
  if (!p || isDeletedProject(p)) throw new PendingError('Project not found.', 404, 'not_found');
  if (p.workflow !== 'v1') throw new PendingError('This project uses the earlier workflow.', 409, 'wrong_workflow');
}

/** One pending regeneration per scene; choosing again replaces it. */
export async function stageRegeneration(projectId: number, screenId: number, durationSeconds: number): Promise<void> {
  if (!Number.isInteger(durationSeconds) || durationSeconds < 3 || durationSeconds > 15) throw new PendingError('Choose a length from 3 to 15 seconds.', 422, 'invalid_duration');
  await db.transaction(async (tx) => {
    await lockV1(tx, projectId);
    const [screen] = await tx.select({ id: videoScreens.id }).from(videoScreens).where(and(eq(videoScreens.id, screenId), eq(videoScreens.videoProjectId, projectId))).limit(1);
    if (!screen) throw new PendingError('Scene not found.', 404, 'not_found');
    await tx.insert(v1PendingChanges).values({ videoProjectId: projectId, videoScreenId: screenId, durationSeconds, createdAt: Date.now() })
      .onConflictDoUpdate({ target: v1PendingChanges.videoScreenId, set: { durationSeconds } });
  });
}

export async function removePending(projectId: number, screenId: number): Promise<void> {
  await db.delete(v1PendingChanges).where(and(eq(v1PendingChanges.videoProjectId, projectId), eq(v1PendingChanges.videoScreenId, screenId)));
}

/** The confirmation: the only place a held regeneration becomes paid work. All or nothing; a repeat finds nothing and queues nothing. */
export async function approvePending(projectId: number, approved: Approved[]): Promise<{ queued: number[] }> {
  return db.transaction(async (tx) => {
    await lockV1(tx, projectId);
    const now = await listPending(projectId, tx);
    const key = (c: Approved) => `${c.screenId}:${c.promptVersionId}:${c.durationSeconds}`;
    if (now.length === 0 || now.map(key).sort().join() !== approved.map(key).sort().join()) throw new PendingError('The pending changes are different now. Check them and approve again.', 409, 'pending_changed');
    const queued: number[] = [];
    for (const c of now) {
      const q = await queueSceneGeneration({ screenId: c.screenId, promptVersionId: c.promptVersionId, durationSeconds: c.durationSeconds, origin: 'make_changes' }, tx as unknown as Parameters<typeof queueSceneGeneration>[1]);
      const [screen] = await tx.select({ selected: videoScreens.selectedGenerationId, approved: videoScreens.approvedGenerationId }).from(videoScreens).where(eq(videoScreens.id, c.screenId));
      await tx.update(videoGenerations).set({ params: adoptWhenReady(screen.selected ?? screen.approved) }).where(eq(videoGenerations.id, q.generationId));
      if (!q.deduped) queued.push(q.generationId);
      await tx.delete(v1PendingChanges).where(eq(v1PendingChanges.videoScreenId, c.screenId));
    }
    return { queued };
  });
}
