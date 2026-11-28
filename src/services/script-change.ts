/**
 * A changed script (V1 flow). The skill re-reads the whole script; only scenes whose words changed get a new prompt version. Scenes with the same words
 * are not touched at all. No take, approval or selection is removed, and nothing paid is queued: the person generates the changed scenes when ready.
 * A scene the new breakdown no longer has is set aside (restorable), never deleted.
 */
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db';
import { promptGenerationTasks, screenPromptVersions, videoProjects, videoScreens } from '@/db/schema.pg';
import { getSkill, v4Seconds } from '@/lib/skills';
import { isDeletedProject } from '@/lib/project-deletion';
import { callClaude, encodeImageFromStorage } from '@/services/anthropic';
import { SKILL_DURATIONS } from '@/services/scene-production';
import { scriptHash } from '@/services/script-analysis';

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export async function queueScriptChange(projectId: number, script: string): Promise<{ queued: boolean; reason?: 'unchanged' | 'running' | 'wrong_workflow' | 'not_found' | 'locked' }> {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    if (!p || isDeletedProject(p)) return { queued: false, reason: 'not_found' };
    if (p.workflow !== 'v1') return { queued: false, reason: 'wrong_workflow' };
    // Once Scene 1 is approved the script is fixed; only scene prompts can be edited.
    if (p.productionStartedAt) return { queued: false, reason: 'locked' };
    if (script.trim() === (p.approvedScript ?? p.originalScript).trim()) return { queued: false, reason: 'unchanged' };
    const running = await tx.select({ id: promptGenerationTasks.id }).from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), eq(promptGenerationTasks.taskType, 'script_change'), sql`${promptGenerationTasks.status} in ('pending','processing')`)).limit(1);
    if (running.length) return { queued: false, reason: 'running' };
    const now = Date.now();
    await tx.update(videoProjects).set({ approvedScript: script, updatedAt: now }).where(eq(videoProjects.id, projectId));
    await tx.insert(promptGenerationTasks).values({ videoProjectId: projectId, videoScreenId: null, taskType: 'script_change', status: 'pending', createdAt: now, updatedAt: now });
    return { queued: true };
  });
}

interface Planned { dialogue: string; durationSeconds: number; prompt?: string }

export async function applyScriptChange(projectId: number): Promise<{ unchanged: number; rewritten: number; added: number; setAside: number }> {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project || isDeletedProject(project)) throw new Error('Project not found.');
  const script = project.approvedScript ?? project.originalScript;
  const scenesNow = () => db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));
  const current = await scenesNow();
  const image = await encodeImageFromStorage(project.baseImagePath, process.env.SUPABASE_BUCKET_UPLOADS || 'uploads');
  const answer = await callClaude(projectId,
    `Using the UGC skill, re-read the whole changed script and give the full scene breakdown.\n` +
    `Keep a scene's dialogue exactly as it is where the script did not change it. For every scene give dialogue, duration (${project.skillVersion === 'v4' ? '3 to 15 seconds by the character-count guide' : '4, 6, 8 or 10'}) and the full self-contained Google Flow prompt.\n` +
    `Cover the script word for word. Reply with JSON only: {"scenes":[{"dialogue":"...","durationSeconds":6,"prompt":"..."}]}\n\n` +
    `Changed script:\n${script}\n\nCurrent scenes:\n${JSON.stringify(current.map((s) => ({ dialogue: s.dialogue, durationSeconds: s.durationSeconds })))}`,
    getSkill(project.skillVersion), { fresh: true, image });
  const json = answer.match(/\{[\s\S]*\}/);
  const plan = json ? (JSON.parse(json[0]) as { scenes?: Planned[] }).scenes : undefined;
  if (project.skillVersion === 'v4') for (const x of plan ?? []) x.durationSeconds = v4Seconds(x.dialogue ?? '');
  if (!plan?.length || plan.some((s) => !s.dialogue?.trim() || !s.prompt?.trim() || (project.skillVersion !== 'v4' && !(SKILL_DURATIONS as readonly number[]).includes(s.durationSeconds)))) throw new Error('The new breakdown was incomplete.');
  if (words(plan.map((s) => s.dialogue).join(' ')) !== words(script)) throw new Error('The new breakdown does not cover the script word for word.');

  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const now = Date.now();
    // Match by words first (an unchanged scene stays itself even if scenes were inserted before it), then reuse leftovers in order.
    const free = [...current];
    const matched = plan.map((s) => { const i = free.findIndex((c) => words(c.dialogue) === words(s.dialogue)); return i < 0 ? null : free.splice(i, 1)[0]; });
    const [{ top }] = await tx.select({ top: sql<number>`coalesce(max(${videoScreens.screenNumber}), 0)::int` }).from(videoScreens).where(eq(videoScreens.videoProjectId, projectId));
    let extra = Number(top);
    const result = { unchanged: 0, rewritten: 0, added: 0, setAside: 0 };
    for (const [i, s] of plan.entries()) {
      const same = matched[i];
      if (same) { result.unchanged++; if (same.position !== i + 1) await tx.update(videoScreens).set({ position: i + 1, updatedAt: now }).where(eq(videoScreens.id, same.id)); continue; }
      const reuse = free.shift();
      let screenId = reuse?.id;
      const values = { dialogue: s.dialogue, durationSeconds: s.durationSeconds, position: i + 1, updatedAt: now };
      if (screenId) { result.rewritten++; await tx.update(videoScreens).set(values).where(eq(videoScreens.id, screenId)); }
      else { result.added++; [{ id: screenId }] = await tx.insert(videoScreens).values({ videoProjectId: projectId, screenNumber: ++extra, createdAt: now, ...values }).returning({ id: videoScreens.id }); }
      const [v] = await tx.select({ v: sql<number>`coalesce(max(${screenPromptVersions.version}), 0)::int` }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, screenId));
      await tx.insert(screenPromptVersions).values({ videoScreenId: screenId, version: Number(v.v) + 1, promptText: s.prompt!, source: 'script_change', createdAt: now });   // marks the scene until a take is made for it
    }
    for (const old of free) { result.setAside++; await tx.update(videoScreens).set({ screenNumber: -(old.screenNumber * 10_000 + old.id), updatedAt: now }).where(eq(videoScreens.id, old.id)); }
    await tx.update(videoProjects).set({ analysisScriptHash: scriptHash(script), analysisAt: now }).where(eq(videoProjects.id, projectId));
    return result;
  });
}
