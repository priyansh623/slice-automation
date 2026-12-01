/**
 * The production pipeline, with ONE approval-gated transition:
 *
 *   approve Scene 1 ─► startProductionOnce (atomic, exactly once) ─► brief + prompts + 720p videos for the other scenes (generateAllScenes). NO upscale.
 *   a person approves a generation of each scene (approveScene)   ─► after every approval, evaluateApprovalGate runs under the project lock:
 *        every active scene has an explicitly approved, completed generation ─► approved_all_at is set and ONE 1080p upscale is queued per approved generation
 *        otherwise                                                              ─► approved_all_at stays cleared, the project stays in scene review
 *   every approved generation has a completed upscale ─► maybeAutoCompile queues ONE compilation, in script order
 *
 * Nothing else creates upscales or compilations: a finished generation never does, and the "latest" generation is never used as a substitute for an approval.
 * Every step can be repeated safely: each one decides under the project row lock or with a compare-and-set, so a second call (a double approval, two people
 * approving at once, a worker pass that saw the same state, a restart) starts nothing twice.
 */
import { and, asc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { db } from '@/db';
import { compilationSceneSelections, generationUpscales, videoCompilationOverlayCounts, videoCompilations, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { MAX_COMPILATION_CLIPS, MIN_COMPILATION_CLIPS } from '@/lib/compilation-versions';
import { overlaysEnabled, snapshotOverlaysForCompilation } from '@/lib/overlays/service';
import { queueRemainingPlan } from '@/services/scene-production';
import { generateAllScenes, type GenerateAllResult } from '@/services/video-workflow';
import { withdrawApprovalsTx } from '@/services/scene-management';
import { buildSnapshot, currentSelectionKey, markStaleCompilations } from '@/services/compilation-snapshot';
import { isVideoProjectDeleted } from '@/lib/project-deletion';
import { ensureUpscale, finalUpscaleEnabled, selectedGenerationId } from '@/services/upscale-jobs';
import { recommendBroll } from '@/services/broll-v1';

/** Only the first call per project wins; it starts the remaining production. Returns what it started, or { started: false } for every later call. */
export async function startProductionOnce(projectId: number, userId: string): Promise<{ started: boolean; production?: GenerateAllResult }> {
  if (await isVideoProjectDeleted(projectId)) return { started: false };
  const now = Date.now();
  const won = await db.update(videoProjects).set({ productionStartedAt: now, updatedAt: now }).where(and(eq(videoProjects.id, projectId), isNull(videoProjects.productionStartedAt))).returning({ id: videoProjects.id });
  if (won.length === 0) return { started: false };
  // V1: the whole script is re-read once and every remaining scene is planned and queued from that one answer.
  const [flow] = await db.select({ workflow: videoProjects.workflow }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (flow?.workflow === 'v1') {
    const queued = await queueRemainingPlan(projectId);
    // Run B-roll matching in the background — it only needs the script, not the generated scenes.
    recommendBroll(projectId, userId).then(({ applied, skill }) => {
      console.log(`[production] B-roll recommendations: ${applied} applied (skill=${skill})`);
    }).catch((err) => {
      console.warn('[production] B-roll recommendation failed (non-fatal):', (err as Error).message);
    });
    return { started: true, production: { promptsQueued: queued ? 1 : 0, videosQueued: 0, running: 0, alreadyHaveVideo: 0, blocked: [] } };
  }
  const production = await generateAllScenes(projectId, userId);
  return { started: true, production };
}

export interface SceneSelection { screenId: number; screenNumber: number; position: number; approved: boolean; generationId: number | null; completed: boolean; upscale: string | null }

/** The EXPLICITLY APPROVED generation of every active scene, in script order (null = not approved), with whether it (and its 1080p upscale) is ready. */
export async function sceneSelections(projectId: number, h: Pick<typeof db, 'select'> = db): Promise<SceneSelection[]> {
  const scenes = await h.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
  const out: SceneSelection[] = [];
  for (const s of scenes) {
    const generationId = await selectedGenerationId(s.id, h);
    let completed = false; let upscale: string | null = null;
    if (generationId) {
      const [g] = await h.select({ status: videoGenerations.status, path: videoGenerations.videoStoragePath, media: videoGenerations.mediaGenerationId }).from(videoGenerations).where(eq(videoGenerations.id, generationId)).limit(1);
      completed = g?.status === 'completed' && !!(g.path || g.media);
      const ups = await h.select({ status: generationUpscales.status }).from(generationUpscales).where(eq(generationUpscales.videoGenerationId, generationId)).orderBy(generationUpscales.id);
      upscale = ups.length ? (ups.find((u) => u.status === 'completed') ? 'completed' : ups[ups.length - 1].status) : null;
    }
    out.push({ screenId: s.id, screenNumber: s.screenNumber, position: s.position, approved: !!s.approvedGenerationId && generationId === s.approvedGenerationId, generationId, completed, upscale });
  }
  return out;
}

/** Whether the final compilation can start now, and if not, what it is waiting for. */
export function readiness(sel: SceneSelection[], upscaling = finalUpscaleEnabled()): { ready: boolean; waitingFor: string | null } {
  if (sel.length < MIN_COMPILATION_CLIPS) return { ready: false, waitingFor: 'scenes' };
  if (sel.length > MAX_COMPILATION_CLIPS) return { ready: false, waitingFor: 'too_many_scenes' };
  if (sel.some((s) => !s.approved)) return { ready: false, waitingFor: 'approvals' };                // every scene must be explicitly approved first
  if (sel.some((s) => !s.generationId || !s.completed)) return { ready: false, waitingFor: 'scene_videos' };
  if (upscaling && sel.some((s) => s.upscale !== 'completed')) return { ready: false, waitingFor: sel.some((s) => s.upscale === 'failed') ? 'upscale_failed' : 'upscaling' };
  return { ready: true, waitingFor: null };
}

class OverlayBlocked extends Error {}
/**
 * Queues the ONE automatic compilation of a project when every selected scene is ready. The marker (video_projects.auto_compile_queued_at) is set in
 * the same transaction as the compilation row, so a repeat call (or two workers) finds it set and does nothing. A later re-compile is a person's action.
 */
export async function maybeAutoCompile(projectId: number): Promise<{ queued: boolean; reason?: string; compilationId?: number }> {
  if (await isVideoProjectDeleted(projectId)) return { queued: false, reason: 'project_deleted' };
  const [flow] = await db.select({ workflow: videoProjects.workflow }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (flow?.workflow === 'v1') return { queued: false, reason: 'v1_flow' };          // services/first-cut.ts decides
  const [p] = await db.select({ started: videoProjects.productionStartedAt, queued: videoProjects.autoCompileQueuedAt, gate: videoProjects.approvedAllAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!p?.started) return { queued: false, reason: 'production_not_started' };
  if (p.queued) return { queued: false, reason: 'already_queued' };
  if (!p.gate) return { queued: false, reason: 'approvals' };
  const sel = await sceneSelections(projectId);
  const ready = readiness(sel);
  if (!ready.ready) return { queued: false, reason: ready.waitingFor ?? 'not_ready' };
  try {
    return await db.transaction(async (tx) => {
      await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
      const [again] = await tx.select({ queued: videoProjects.autoCompileQueuedAt, gate: videoProjects.approvedAllAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
      if (again?.queued) return { queued: false, reason: 'already_queued' };
      // Re-checked under the lock: an approval changed (or withdrawn) since the first look takes the same lock, so what is compiled is what is approved NOW.
      if (!again?.gate || !readiness(await sceneSelections(projectId, tx)).ready) return { queued: false, reason: 'approvals' };
      const active = await tx.select({ id: videoCompilations.id }).from(videoCompilations).where(and(eq(videoCompilations.videoProjectId, projectId), inArray(videoCompilations.status, ['pending', 'processing']))).limit(1);
      if (active[0]) return { queued: false, reason: 'compilation_running' };
      // The snapshot of what is approved RIGHT NOW (we hold the project lock, so it cannot change under us). A compilation of exactly this selection that is
      // not stale (queued, running or finished) means there is nothing to do: the same approvals never produce a second compilation.
      const snapshot = await buildSnapshot(projectId, sel.map((x) => ({ screenId: x.screenId, generationId: x.generationId! })), tx);
      if (snapshot.selectionKey !== (await currentSelectionKey(projectId, tx))) return { queued: false, reason: 'approvals' };
      const same = await tx.select({ id: videoCompilations.id }).from(videoCompilations).where(and(eq(videoCompilations.videoProjectId, projectId), eq(videoCompilations.selectionKey, snapshot.selectionKey), isNull(videoCompilations.staleAt), ne(videoCompilations.status, 'failed'))).limit(1);
      if (same[0]) return { queued: false, reason: 'already_queued' };
      const now = Date.now();
      const [created] = await tx.insert(videoCompilations).values({ videoProjectId: projectId, status: 'pending', selectionKey: snapshot.selectionKey, snapshot, createdAt: now, updatedAt: now }).returning();
      await tx.insert(compilationSceneSelections).values(sel.map((s) => ({ compilationId: created.id, videoScreenId: s.screenId, videoGenerationId: s.generationId!, createdAt: now })));
      if (overlaysEnabled()) {
        const snap = await snapshotOverlaysForCompilation(tx as never, projectId, created.id, sel.map((s) => s.screenId));
        if ('blocked' in snap) throw new OverlayBlocked(snap.blocked);
        if (snap.count > 0) await tx.update(videoCompilationOverlayCounts).set({ overlayCount: snap.count }).where(eq(videoCompilationOverlayCounts.id, created.id));
      }
      await tx.update(videoProjects).set({ autoCompileQueuedAt: now, updatedAt: now }).where(eq(videoProjects.id, projectId));
      return { queued: true, compilationId: created.id };
    });
  } catch (err) {
    // Not queued: a B-roll problem must be fixed by a person (it is shown on the Composition screen); the project stays "ready to compile".
    if (err instanceof OverlayBlocked) return { queued: false, reason: `overlay_blocked: ${err.message}` };
    throw err;
  }
}

export interface GateResult { open: boolean; reason?: 'production_not_started' | 'no_scenes' | 'approvals'; unapprovedSceneNumbers: number[]; upscalesQueued: number }

/**
 * THE approval gate. Under the project row lock it decides whether every active scene has an explicitly approved, completed generation:
 *   yes ─► approved_all_at is set (compare-and-set: only the first evaluation sets it) and one 1080p upscale is queued per approved generation;
 *   no  ─► approved_all_at stays (or is) cleared; nothing is queued.
 * Idempotent (a repeat finds the same state; the database allows one live upscale per generation) and safe when people approve at the same time
 * (each approval commits first, then evaluates under the lock, so the last one sees all of them). The worker sweep calls it too, so a restart between an
 * approval and its follow-up loses nothing.
 */
export async function evaluateApprovalGate(projectId: number): Promise<GateResult> {
  // The V1 flow has no every-scene approval gate and upscales only at final approval.
  const [flow] = await db.select({ workflow: videoProjects.workflow }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (flow?.workflow === 'v1') return { open: false, reason: 'approvals', unapprovedSceneNumbers: [], upscalesQueued: 0 };
  const decided = await db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const [p] = await tx.select({ started: videoProjects.productionStartedAt, gate: videoProjects.approvedAllAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
    if (!p?.started) return { open: false as const, reason: 'production_not_started' as const, missing: [], ids: [] as number[] };
    const scenes = await tx.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
    if (scenes.length === 0) return { open: false as const, reason: 'no_scenes' as const, missing: [], ids: [] as number[] };
    const approvedIds = scenes.map((s) => s.approvedGenerationId).filter((x): x is number => !!x);
    const gens = approvedIds.length ? await tx.select({ id: videoGenerations.id, screenId: videoGenerations.videoScreenId, status: videoGenerations.status, path: videoGenerations.videoStoragePath, media: videoGenerations.mediaGenerationId }).from(videoGenerations).where(inArray(videoGenerations.id, approvedIds)) : [];
    const valid = new Set(gens.filter((g) => g.status === 'completed' && (g.path || g.media)).map((g) => `${g.screenId}:${g.id}`));
    const missing = scenes.filter((s) => !s.approvedGenerationId || !valid.has(`${s.id}:${s.approvedGenerationId}`)).map((s) => s.screenNumber);
    if (missing.length > 0) {
      if (p.gate) await tx.update(videoProjects).set({ approvedAllAt: null, updatedAt: Date.now() }).where(eq(videoProjects.id, projectId));
      return { open: false as const, reason: 'approvals' as const, missing, ids: [] as number[] };
    }
    if (!p.gate) await tx.update(videoProjects).set({ approvedAllAt: Date.now(), updatedAt: Date.now() }).where(and(eq(videoProjects.id, projectId), isNull(videoProjects.approvedAllAt)));
    return { open: true as const, reason: undefined, missing: [], ids: approvedIds };
  });
  if (!decided.open) return { open: false, reason: decided.reason, unapprovedSceneNumbers: decided.missing, upscalesQueued: 0 };
  let queued = 0;
  if (finalUpscaleEnabled()) for (const id of decided.ids) { const r = await ensureUpscale(id); if (r.upscaleId && !r.reason) queued++; }
  return { open: true, unapprovedSceneNumbers: [], upscalesQueued: queued };
}

export type ApproveResult = { ok: true; changed: boolean; replacedGenerationId: number | null } | { ok: false; status: number; error: string };

/**
 * A person's explicit approval of one generation for one scene. Atomic under the project lock: only a finished clip OF THAT SCENE can be approved; approving
 * a different clip than the current one withdraws the old selection (its queued, unsent upscale is cancelled and the project returns to review); approving
 * the same clip again changes nothing. Previous generations and prompt versions are never touched. The caller then runs evaluateApprovalGate.
 */
export async function approveScene(projectId: number, screenId: number, generationId: number): Promise<ApproveResult> {
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    if (await isVideoProjectDeleted(projectId, tx)) return { ok: false as const, status: 404, error: 'Not found' };
    const [screen] = await tx.select().from(videoScreens).where(and(eq(videoScreens.id, screenId), eq(videoScreens.videoProjectId, projectId))).limit(1);
    if (!screen) return { ok: false as const, status: 404, error: 'Screen not found' };
    const [g] = await tx.select().from(videoGenerations).where(and(eq(videoGenerations.id, generationId), eq(videoGenerations.videoScreenId, screenId))).limit(1);
    if (!g) return { ok: false as const, status: 404, error: 'Generation not found for this screen' };
    if (g.status !== 'completed') return { ok: false as const, status: 409, error: 'Only a finished video can be approved.' };
    const prev = screen.approvedGenerationId;
    if (prev === generationId) return { ok: true as const, changed: false, replacedGenerationId: null };
    if (prev) await withdrawApprovalsTx(tx, [screenId]);
    const now = Date.now();
    // Approving a take also puts it in the video.
    await tx.update(videoScreens).set({ approvedGenerationId: generationId, selectedGenerationId: generationId, approvedAt: now, updatedAt: now }).where(eq(videoScreens.id, screenId));
    await markStaleCompilations(tx, projectId);                                                    // the selection changed: any compilation of the old one is stale
    return { ok: true as const, changed: true, replacedGenerationId: prev };
  });
}

export async function onUpscaleCompleted(generationId: number): Promise<void> {
  const [g] = await db.select({ screenId: videoGenerations.videoScreenId }).from(videoGenerations).where(eq(videoGenerations.id, generationId)).limit(1);
  const [s] = g ? await db.select({ projectId: videoScreens.videoProjectId }).from(videoScreens).where(eq(videoScreens.id, g.screenId)).limit(1) : [];
  if (s) await maybeAutoCompile(s.projectId);
}

/** Catches anything an event missed (a restart between a completion and its follow-up): started projects that have not been compiled yet. */
export async function productionSweep(): Promise<number> {
  const open = await db.select({ id: videoProjects.id }).from(videoProjects).where(and(gt(videoProjects.productionStartedAt, 0), isNull(videoProjects.autoCompileQueuedAt)));
  let queued = 0;
  for (const p of open) { await evaluateApprovalGate(p.id); if ((await maybeAutoCompile(p.id)).queued) queued++; }
  return queued;
}
