/**
 * The script breakdown (Claude splits the script into scenes). It is started when a project is CREATED, as a queued job the worker runs, so the
 * creator is not held for the model call; the Breakdown screen shows progress and fills in when it finishes. Opening Breakdown again never starts it
 * again: a job that is queued, running or finished is never queued a second time (see queueScriptAnalysis).
 */
import * as crypto from 'node:crypto';
import { and, eq, gt, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { promptGenerationTasks, videoProjects, videoScreens } from '@/db/schema.pg';
import { analyzeScript } from '@/services/video-workflow';
import { notify } from '@/services/first-cut';

/** The script text the analysis is about (the approved script when there is one). */
export const scriptOf = (p: { approvedScript: string | null; originalScript: string }): string => p.approvedScript ?? p.originalScript;
export const scriptHash = (text: string): string => crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 32);
/** True when the script has changed since the persisted analysis was made: the scenes may no longer match it. Nothing is deleted or re-run by this. */
export const analysisOutdated = (p: { approvedScript: string | null; originalScript: string; analysisScriptHash: string | null }): boolean => p.analysisScriptHash != null && p.analysisScriptHash !== scriptHash(scriptOf(p));

export class AnalysisBlocked extends Error { constructor(message: string) { super(message); } }

/** Runs the breakdown now and replaces the project's scenes with its result. Used by the worker, and by the explicit "Analyze again" button. */
export async function runScriptAnalysis(projectId: number) {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project) throw new Error('Project not found');
  // Prevent re-analysis after breakdown has been approved: the scenes would be destructively replaced.
  if (project.breakdownApprovedAt) throw new AnalysisBlocked('Cannot re-analyze after breakdown has been approved');
  const breakdown = await analyzeScript(projectId);
  const now = Date.now();
  await db.delete(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0)));
  await db.update(videoProjects).set({ breakdownApprovedAt: null, updatedAt: now }).where(eq(videoProjects.id, projectId));
  for (const s of breakdown.screens) {
    await db.insert(videoScreens).values({ videoProjectId: projectId, screenNumber: s.screenNumber, dialogue: s.dialogue, position: s.screenNumber, durationSeconds: s.durationSeconds ?? null, durationNote: s.durationNote ?? null, createdAt: now, updatedAt: now });
  }
  // The ONE persisted analysis: the scenes (exact dialogue, duration and why) and the typos, with the script they were made for. Later steps read it from
  // here instead of interpreting the script again; a changed script is recognised by its hash (see analysisOutdated).
  await db.update(videoProjects).set({
    analysis: { version: 1, scenes: breakdown.screens.map((x) => ({ screenNumber: x.screenNumber, dialogue: x.dialogue, durationSeconds: x.durationSeconds ?? null, durationNote: x.durationNote ?? null })), possibleTypos: breakdown.possibleTypos ?? [] },
    analysisScriptHash: scriptHash(scriptOf(project)), analysisAt: Date.now(),
  }).where(eq(videoProjects.id, projectId));
  const screens = (await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0)))).sort((a, b) => a.position - b.position);
  await notify(db, projectId, 'analysis_complete', projectId, `Your script has been broken into ${screens.length} scene${screens.length === 1 ? '' : 's'}. Review and generate Scene 1.`);
  return { screens, possibleTypos: breakdown.possibleTypos };
}

/**
 * Queues the breakdown job for a project, once. Nothing is queued when the project already has scenes, has an approved breakdown, or has an analysis
 * job that is queued, running or completed (a FAILED one may be queued again). Decided under a lock on the project row, so two requests cannot queue two.
 */
export async function queueScriptAnalysis(projectId: number): Promise<{ queued: boolean; reason?: 'has_scenes' | 'approved' | 'job_exists' | 'not_found' }> {
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const [project] = await tx.select({ approved: videoProjects.breakdownApprovedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
    if (!project) return { queued: false, reason: 'not_found' };
    if (project.approved) return { queued: false, reason: 'approved' };
    const scenes = await tx.select({ id: videoScreens.id }).from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).limit(1);
    if (scenes.length) return { queued: false, reason: 'has_scenes' };
    const jobs = await tx.select({ status: promptGenerationTasks.status }).from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), eq(promptGenerationTasks.taskType, 'analyze_script')));
    if (jobs.some((j) => j.status !== 'failed')) return { queued: false, reason: 'job_exists' };
    const now = Date.now();
    await tx.insert(promptGenerationTasks).values({ videoProjectId: projectId, videoScreenId: null, taskType: 'analyze_script', status: 'pending', createdAt: now, updatedAt: now });
    return { queued: true };
  });
}

/**
 * SAFE re-analysis after a project-wide script change. It runs the same single analysis and stores the NEW result (scenes, typos, script hash) on the project,
 * but it never touches the existing scenes, prompts, generations, approvals or files: the existing scenes keep working exactly as they are. The affected
 * scenes are the ones whose words no longer match the new analysis (see GET /production -> analysis.affectedScenes). Replacing the scenes with the new
 * breakdown stays an explicit person's decision (the existing Re-analyse action, which is refused once the breakdown is approved).
 */
export async function runScriptReanalysis(projectId: number) {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project) throw new Error('Project not found');
  const breakdown = await analyzeScript(projectId);
  await db.update(videoProjects).set({
    analysis: { version: 1, scenes: breakdown.screens.map((x) => ({ screenNumber: x.screenNumber, dialogue: x.dialogue, durationSeconds: x.durationSeconds ?? null, durationNote: x.durationNote ?? null })), possibleTypos: breakdown.possibleTypos ?? [] },
    analysisScriptHash: scriptHash(scriptOf(project)), analysisAt: Date.now(),
  }).where(eq(videoProjects.id, projectId));
  return { scenes: breakdown.screens.length };
}

/** Queues the safe re-analysis, once while one is already queued or running. */
export async function queueScriptReanalysis(projectId: number): Promise<{ queued: boolean; reason?: 'job_running' | 'not_outdated' | 'not_found' }> {
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const [project] = await tx.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
    if (!project) return { queued: false, reason: 'not_found' };
    if (!analysisOutdated(project)) return { queued: false, reason: 'not_outdated' };
    const running = await tx.select({ id: promptGenerationTasks.id }).from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), eq(promptGenerationTasks.taskType, 'reanalyse_script'), inArray(promptGenerationTasks.status, ['pending', 'processing']))).limit(1);
    if (running.length) return { queued: false, reason: 'job_running' };
    const now = Date.now();
    await tx.insert(promptGenerationTasks).values({ videoProjectId: projectId, videoScreenId: null, taskType: 'reanalyse_script', status: 'pending', createdAt: now, updatedAt: now });
    return { queued: true };
  });
}
