/** The one read the V1 screens start from, and the two actions no other route offered. No media links are made here: players ask when they need one. */
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { compilationSceneSelections, promptGenerationTasks, screenPromptVersions, videoCompilations, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { getStorage } from '@/lib/object-store';
import { publicError } from '@/lib/production-state';
import { sameBroll } from '@/services/first-cut';
import { queueSceneGeneration } from '@/services/video-jobs';

export const SCRIPT_CHANGE_SOURCE = 'script_change';

export async function v1State(projectId: number) {
  const [p] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const screens = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(videoScreens.position);
  const ids = screens.map((s) => s.id);
  const [versions, gens, cuts] = await Promise.all([
    ids.length ? db.select().from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, ids)).orderBy(desc(screenPromptVersions.version)) : Promise.resolve([]),
    ids.length ? db.select().from(videoGenerations).where(inArray(videoGenerations.videoScreenId, ids)).orderBy(desc(videoGenerations.id)) : Promise.resolve([]),
    db.select().from(videoCompilations).where(eq(videoCompilations.videoProjectId, projectId)).orderBy(desc(videoCompilations.id)),
  ]);
  const videos = cuts.filter((c) => c.kind !== 'export');
  const latestDone = videos.find((c) => c.status === 'completed');
  const inCut = latestDone ? await db.select().from(compilationSceneSelections).where(eq(compilationSceneSelections.compilationId, latestDone.id)) : [];
  const cutTake = new Map(inCut.map((x) => [x.videoScreenId, x.videoGenerationId]));
  return {
    project: { id: p.id, name: p.name, workflow: p.workflow, script: p.approvedScript ?? p.originalScript, breakdownApproved: !!p.breakdownApprovedAt, productionStarted: !!p.productionStartedAt },
    scenes: screens.map((s) => {
      const mine = gens.filter((g) => g.videoScreenId === s.id);
      const prompt = versions.find((v) => v.videoScreenId === s.id);
      const selected = s.selectedGenerationId ?? s.approvedGenerationId;
      return {
        id: s.id, number: s.screenNumber, dialogue: s.dialogue, duration: s.durationSeconds,
        // How long the scene plays once its silences are cut (the editor's copy), else its generated length. `duration` stays the length to generate.
        playSeconds: (() => { const e = (mine.find((g) => g.id === selected)?.params as { edit?: { cutPath?: string; cutMs?: number; editedMs?: number } } | null)?.edit; return e?.cutPath ? Math.round((e.cutMs ?? e.editedMs ?? 0) / 100) / 10 || s.durationSeconds : s.durationSeconds; })(),
        prompt: prompt ? { id: prompt.id, version: prompt.version, text: prompt.promptText } : null,
        selectedGenerationId: selected, approvedGenerationId: s.approvedGenerationId,
        takes: mine.length, latestError: mine[0]?.status === 'failed' || mine[0]?.status === 'submit_unknown' ? publicError(mine[0].errorMessage) : null,
        latestGeneration: mine[0] ? { id: mine[0].id, status: mine[0].status } : null,
        // The script changed this scene's words and no take has been made for the new prompt yet. Making one costs money: it is asked, never assumed.
        needsRegeneration: prompt?.source === SCRIPT_CHANGE_SOURCE && !mine.some((g) => g.promptVersionId === prompt.id),
        // The take chosen now is not the one in the latest video.
        pendingInVideo: !!latestDone && cutTake.get(s.id) !== selected,
      };
    }),
    videos: videos.map((c) => ({ id: c.id, kind: c.kind, status: c.status, version: c.version, stale: !!c.staleAt, approvedAt: c.approvedAt, createdAt: c.createdAt, sceneCount: null as number | null, brollCount: 0, error: c.status === 'failed' ? c.errorMessage : null })),
    // B-roll can change without a click here: a finished character clip places itself, or the edit was made in another browser.
    latest: latestDone ? { id: latestDone.id, brollChanged: !(await sameBroll(db, projectId, latestDone.id)), sceneCount: inCut.length, brollCount: Number((await db.select({ n: sql<number>`coalesce(max(overlay_count), 0)::int` }).from(videoCompilations).where(eq(videoCompilations.id, latestDone.id)))[0].n) } : null,
  };
}
export async function characterImageUrl(projectId: number): Promise<string | null> {
  const [p] = await db.select({ path: videoProjects.baseImagePath }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  return p?.path ? getStorage().signedReadUrl('uploads', p.path, 3600).catch(() => null) : null;
}
export type V1State = Awaited<ReturnType<typeof v1State>>;

/** The person's confirmation: one take for each named scene that the script change left without one. A repeat queues nothing more. */
export async function generateAffected(projectId: number, screenIds: number[]): Promise<{ queued: number[] }> {
  const state = await v1State(projectId);
  const queued: number[] = [];
  for (const s of state.scenes.filter((x) => screenIds.includes(x.id) && x.needsRegeneration && x.prompt)) {
    const q = await queueSceneGeneration({ screenId: s.id, promptVersionId: s.prompt!.id, durationSeconds: s.duration ?? undefined, origin: 'script_change' });
    if (!q.deduped) queued.push(q.generationId);
  }
  return { queued };
}

/** Runs a failed background task again (script breakdown, Scene 1 prompt, scene planning, script update, scene prompt). */
export async function retryTask(projectId: number, key: string): Promise<{ queued: boolean }> {
  const [type, screen] = key.replace(/^task:/, '').split(':');
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const rows = (await tx.select().from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), eq(promptGenerationTasks.taskType, type))).orderBy(desc(promptGenerationTasks.id)))
      .filter((t) => String(t.videoScreenId ?? '') === (screen ?? ''));
    if (rows[0]?.status !== 'failed') return { queued: false };
    const now = Date.now();
    await tx.insert(promptGenerationTasks).values({ videoProjectId: projectId, videoScreenId: rows[0].videoScreenId, taskType: type, status: 'pending', createdAt: now, updatedAt: now });
    return { queued: true };
  });
}
