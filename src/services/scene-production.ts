/**
 * Scene production for the V1 flow.
 *
 *   breakdown approved ─► task 'scene1_candidates': Scene 1 prompt (UGC skill) and three takes that differ only in duration. None is selected.
 *   a person approves a Scene 1 take ─► task 'plan_remaining': ONE model call re-reads the whole script with the skill and the approved Scene 1, and
 *                                       returns every remaining scene with its duration and prompt; their takes are queued together
 *   a take the provider reports as failed ─► queued again by itself, at most three attempts in all; refusals of the input are not repeated
 */
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { promptGenerationTasks, screenPromptVersions, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { scenePromptOnly, v4TakeDurations } from '@/lib/skills';
import { loadSkill } from '@/lib/skills/store';
import { isDeletedProject } from '@/lib/project-deletion';
import { callClaude, encodeImageFromStorage } from '@/services/anthropic';
import { queueCandidateBatch, queueSceneGeneration } from '@/services/video-jobs';
import { generateScreen1Prompt } from '@/services/video-workflow';
import { prepareBroll } from '@/services/broll-v1';
import { notify } from '@/services/first-cut';
import { prepare, usePrepared } from '@/services/prepared-work';

/** The clip lengths the UGC skill works with. */
export const SKILL_DURATIONS = [4, 6, 8, 10] as const;

/**
 * Three alternatives around the skill's recommendation, using only the skill's own lengths: the recommended one with its neighbours, or at either end the
 * three nearest. The skill recommends ONE length per scene; it does not itself define three.
 */
export function scene1Durations(recommended: number | null, managed = false): number[] {
  if (managed) return v4TakeDurations(recommended ?? 8);
  const list = SKILL_DURATIONS as readonly number[];
  let at = list.indexOf(recommended ?? 8);
  if (at < 0) at = list.reduce((best, d, i) => (Math.abs(d - (recommended ?? 8)) < Math.abs(list[best] - (recommended ?? 8)) ? i : best), 0);
  const start = Math.min(Math.max(at - 1, 0), list.length - 3);
  return list.slice(start, start + 3);
}

async function queueTask(projectId: number, screenId: number | null, taskType: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    if (!p || isDeletedProject(p) || p.workflow !== 'v1') return false;
    const jobs = await tx.select({ status: promptGenerationTasks.status }).from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), eq(promptGenerationTasks.taskType, taskType)));
    if (jobs.some((j) => j.status !== 'failed')) return false;          // queued, running or done: never twice
    const now = Date.now();
    await tx.insert(promptGenerationTasks).values({ videoProjectId: projectId, videoScreenId: screenId, taskType, status: 'pending', createdAt: now, updatedAt: now });
    return true;
  });
}

const skillVersionOf = async (projectId: number) => (await db.select({ v: videoProjects.skillVersion }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1))[0]?.v ?? undefined;
const scenesOf = (projectId: number) => db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));

export async function queueScene1(projectId: number): Promise<boolean> {
  const [first] = await scenesOf(projectId);
  return first ? queueTask(projectId, first.id, 'scene1_candidates') : false;
}
/** V1 has no separate breakdown approval: once the script has been read, Scene 1 starts (the person asked for it with "Generate Scene 1"). */
export async function startScene1AfterAnalysis(projectId: number): Promise<boolean> {
  const now = Date.now();
  const [p] = await db.select({ workflow: videoProjects.workflow, approved: videoProjects.breakdownApprovedAt, archivedAt: videoProjects.archivedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (p?.workflow !== 'v1' || isDeletedProject(p)) return false;
  if (!p.approved) await db.update(videoProjects).set({ breakdownApprovedAt: now, updatedAt: now }).where(eq(videoProjects.id, projectId));
  return queueScene1(projectId);
}
export const queueRemainingPlan = (projectId: number): Promise<boolean> => queueTask(projectId, null, 'plan_remaining');
/** Planning ahead while Scene 1 is being reviewed. */
export const queuePreparation = (projectId: number): Promise<boolean> => queueTask(projectId, null, 'prepare_remaining');
/** Choosing B-roll (a model call) is a recorded task like the others: it survives a restart, can be retried, and the video waits for it. */
export const queueBrollChoice = (projectId: number): Promise<boolean> => queueTask(projectId, null, 'recommend_broll');

export async function runScene1Candidates(projectId: number): Promise<{ generationIds: number[] }> {
  const [first] = await scenesOf(projectId);
  if (!first) throw new Error('The project has no scenes yet.');
  const [existing] = await db.select().from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, first.id)).orderBy(desc(screenPromptVersions.version)).limit(1);
  // A retry of this task reuses the prompt already written (no second model call).
  if (!existing) await generateScreen1Prompt(projectId, first.id);
  const [prompt] = await db.select({ id: screenPromptVersions.id }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, first.id)).orderBy(desc(screenPromptVersions.version)).limit(1);
  const done = await db.select({ id: videoGenerations.id }).from(videoGenerations).where(eq(videoGenerations.videoScreenId, first.id));
  if (done.length) return { generationIds: done.map((g) => g.id) };
  const batch = await queueCandidateBatch({ screenId: first.id, promptVersionId: prompt.id, durations: scene1Durations(first.durationSeconds, (await loadSkill(await skillVersionOf(projectId) ?? 'v3')).managed), recommendedSeconds: first.durationSeconds ?? undefined });
  await notify(db, projectId, 'scene1_ready', first.id, 'Scene 1 is generating — pick a take when it finishes.');
  return { generationIds: batch.generationIds };
}

export interface PlannedScene { dialogue: string; durationSeconds: number; prompt: string }
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Checks the model's answer before anything is changed: complete scenes, skill durations, and every spoken word of the script accounted for. */
export function parsePlan(answer: string, script: string, scene1Dialogue: string, seconds?: (dialogue: string) => number): PlannedScene[] {
  const json = answer.match(/\{[\s\S]*\}/);
  if (!json) throw new Error('The scene plan was not valid JSON.');
  const scenes = (JSON.parse(json[0]) as { scenes?: PlannedScene[] }).scenes;
  if (!Array.isArray(scenes)) throw new Error('The scene plan has no scenes.');
  for (const s of scenes) {
    if (!s.dialogue?.trim() || !s.prompt?.trim()) throw new Error('A planned scene is missing its dialogue or prompt.');
    s.prompt = scenePromptOnly(s.prompt);
    if (seconds) s.durationSeconds = seconds(s.dialogue);
    else if (!(SKILL_DURATIONS as readonly number[]).includes(s.durationSeconds)) throw new Error(`A planned scene has a duration the skill does not use (${s.durationSeconds} s).`);
  }
  if (words([scene1Dialogue, ...scenes.map((s) => s.dialogue)].join(' ')) !== words(script)) throw new Error('The scene plan does not cover the script word for word.');
  return scenes;
}

type Project = typeof videoProjects.$inferSelect;
type Screen = typeof videoScreens.$inferSelect;

/** The remaining scenes as the person left them, when they changed the breakdown; null when it is still the one made from the script. */
function editedScenes(project: Project, screens: Screen[]): Array<{ dialogue: string; durationSeconds: number | null }> | null {
  const made = (project.analysis as { scenes?: Array<{ dialogue: string; durationSeconds: number | null }> } | null)?.scenes;
  if (!made?.length) return null;
  const same = made.length === screens.length && screens.every((s, i) => s.dialogue.trim() === made[i].dialogue.trim() && (i === 0 || s.durationSeconds === made[i].durationSeconds));
  if (same) return null;
  // A length the person picked is kept. One that only came with the original line is measured again for the line as it is now.
  return screens.slice(1).map((s, i) => {
    const before = made.find((m) => m.dialogue.trim() === s.dialogue.trim()) ?? made[i + 1];
    return { dialogue: s.dialogue.trim(), durationSeconds: s.durationSeconds !== (before?.durationSeconds ?? null) ? s.durationSeconds : null };
  });
}

/** The request that plans the remaining scenes, and the call that makes it. `asked` holds everything the answer depends on. */
async function scenePlan(project: Project, screens: Screen[], scene1Prompt: string) {
  const [first] = screens;
  const skill = await loadSkill(project.skillVersion);
  const edited = editedScenes(project, screens);
  // The spoken words, from the breakdown the person saw. The script as pasted can also hold labels nobody says ("Hook -"), which no plan should contain.
  const script = screens.map((s) => s.dialogue.trim()).join(' ');
  const fixed = edited?.map((s) => ({ ...s, durationSeconds: s.durationSeconds ?? (skill.managed ? skill.seconds(s.dialogue) : null) }));
  const message =
    `Using the UGC skill, re-read the whole script now that Scene 1 is approved, and plan every remaining scene in one answer.\n` +
    `Scene 1 is fixed: do not repeat or change it. Preserve the dialogue word for word and cover the rest of the script completely.\n` +
    `For each remaining scene give its dialogue, its duration (${skill.managed ? '3 to 15 seconds, by the character-count guide; prefer fewer, longer scenes' : '4, 6, 8 or 10 seconds, chosen as the skill says'}) and the full Google Flow prompt, self-contained.\n` +
    (fixed ? `The split of the remaining scenes is final. Return exactly these scenes, in this order, with this dialogue, and with the duration where one is given:\n${JSON.stringify(fixed)}\n` : '') +
    `Reply with JSON only: {"scenes":[{"dialogue":"...","durationSeconds":6,"prompt":"..."}]}\n\n` +
    `Full script:\n${script}\n\nScene 1 dialogue (approved):\n${first.dialogue}\n\nScene 1 prompt (approved):\n${scene1Prompt}` +
    (project.creatorDescription ? `\n\nCreator's character notes: ${project.creatorDescription}` : '');
  const ask = async (): Promise<PlannedScene[]> => {
    if (fixed && !fixed.length) return [];
    const image = await encodeImageFromStorage(project.baseImagePath, process.env.SUPABASE_BUCKET_UPLOADS || 'uploads');
    const answer = await callClaude(project.id, message, skill.text, { fresh: true, image, maxTokens: 32_000 });
    const plan = parsePlan(answer, script, first.dialogue, skill.managed ? skill.seconds : undefined);
    if (!fixed) return plan;
    if (plan.length !== fixed.length || plan.some((s, i) => words(s.dialogue) !== words(fixed[i].dialogue))) throw new Error('The scene plan does not keep the edited scenes.');
    return plan.map((s, i) => ({ ...s, dialogue: fixed[i].dialogue, durationSeconds: fixed[i].durationSeconds ?? s.durationSeconds }));
  };
  return { asked: [message, skill.text, project.baseImagePath], ask };
}

/**
 * While a person reviews Scene 1: plans the remaining scenes and chooses B-roll for them, changing nothing. Every Scene 1 take has the same prompt, so it does
 * not matter which one is approved. Only thinking is done here; nothing is generated before the approval.
 */
export async function prepareRemaining(projectId: number): Promise<{ prepared: boolean }> {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const screens = await scenesOf(projectId);
  const [first, ...rest] = screens;
  if (!project || isDeletedProject(project) || !first || first.approvedGenerationId) return { prepared: false };
  const [prompt] = await db.select({ text: screenPromptVersions.promptText }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, first.id)).orderBy(desc(screenPromptVersions.version)).limit(1);
  if (!prompt) return { prepared: false };
  const { asked, ask } = await scenePlan(project, screens, prompt.text);
  const plan = await prepare(projectId, 'plan', asked, ask);
  let extra = Math.max(...screens.map((s) => s.screenNumber));
  await prepareBroll(project, [
    { sceneNumber: first.screenNumber, dialogue: first.dialogue, durationMs: (first.durationSeconds ?? 0) * 1000, context: prompt.text },
    ...plan.map((s, i) => ({ sceneNumber: rest[i]?.screenNumber ?? ++extra, dialogue: s.dialogue, durationMs: s.durationSeconds * 1000, context: s.prompt })),
  ]);
  return { prepared: true };
}

export async function planRemaining(projectId: number): Promise<{ scenes: number; queued: number }> {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project || isDeletedProject(project)) throw new Error('Project not found.');
  const screens = await scenesOf(projectId);
  const [first, ...rest] = screens;
  if (!first?.approvedGenerationId) throw new Error('Scene 1 has no approved take.');
  const [approved] = await db.select({ prompt: screenPromptVersions.promptText }).from(videoGenerations).innerJoin(screenPromptVersions, eq(screenPromptVersions.id, videoGenerations.promptVersionId)).where(eq(videoGenerations.id, first.approvedGenerationId)).limit(1);

  const restIds = rest.map((s) => s.id);
  const started = restIds.length ? await db.select({ id: videoGenerations.id }).from(videoGenerations).where(inArray(videoGenerations.videoScreenId, restIds)).limit(1) : [];
  const written = restIds.length ? await db.select({ id: screenPromptVersions.videoScreenId }).from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, restIds)) : [];
  // If a previous run already wrote the prompts (it was interrupted while queueing), finish the queueing without another model call.
  if (!(rest.length && written.length >= rest.length) && !started.length) {
    const { asked, ask } = await scenePlan(project, screens, approved?.prompt ?? '');
    const plan = await usePrepared(projectId, 'plan', asked, ask);
    await db.transaction(async (tx) => {
      await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
      const now = Date.now();
      const [{ top }] = await tx.select({ top: sql<number>`coalesce(max(${videoScreens.screenNumber}), 1)::int` }).from(videoScreens).where(eq(videoScreens.videoProjectId, projectId));
      let extra = Number(top);
      for (const [i, s] of plan.entries()) {
        let screenId = rest[i]?.id;
        const values = { dialogue: s.dialogue, durationSeconds: s.durationSeconds, position: first.position + i + 1, updatedAt: now };
        if (screenId) await tx.update(videoScreens).set(values).where(eq(videoScreens.id, screenId));
        else [{ id: screenId }] = await tx.insert(videoScreens).values({ videoProjectId: projectId, screenNumber: ++extra, createdAt: now, ...values }).returning({ id: videoScreens.id });
        const [v] = await tx.select({ v: sql<number>`coalesce(max(${screenPromptVersions.version}), 0)::int` }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, screenId));
        await tx.insert(screenPromptVersions).values({ videoScreenId: screenId, version: Number(v.v) + 1, promptText: s.prompt, source: 'claude', createdAt: now });
      }
      // Scenes the new breakdown no longer has are put aside the way a deleted scene is (negative number): nothing is destroyed.
      for (const old of rest.slice(plan.length)) await tx.update(videoScreens).set({ screenNumber: -(old.screenNumber * 10_000 + old.id), updatedAt: now }).where(eq(videoScreens.id, old.id));
    });
  }

  let queued = 0;
  for (const s of (await scenesOf(projectId)).slice(1)) {
    const has = await db.select({ id: videoGenerations.id }).from(videoGenerations).where(eq(videoGenerations.videoScreenId, s.id)).limit(1);
    if (has.length) continue;
    const [pv] = await db.select({ id: screenPromptVersions.id }).from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, s.id)).orderBy(desc(screenPromptVersions.version)).limit(1);
    if (!pv) continue;
    const q = await queueSceneGeneration({ screenId: s.id, promptVersionId: pv.id, durationSeconds: s.durationSeconds ?? undefined, origin: 'v1_production' });
    if (!q.deduped) queued++;
  }
  if (queued > 0) await notify(db, projectId, 'production_started', projectId, `Scene 1 approved — ${queued} more scene${queued === 1 ? '' : 's'} now generating.`);
  return { scenes: (await scenesOf(projectId)).length - 1, queued };
}

export const MAX_TAKE_ATTEMPTS = 3;
/** The provider refused what was asked. Repeating it would fail the same way: the person must change the prompt or image. */
// AUDIO_GENERATION_FILTERED / PUBLIC_ERROR_AUDIO_FILTERED are Veo's transient content-filter codes — they pass on retry
// and must NOT be treated as input problems, otherwise the auto-retry is suppressed and the scene stays stuck.
export const isInputProblem = (message: string): boolean => /polic|safety|prohibit|blocked|violat|prominent|minor|sexual|invalid|too long|unsupported/i.test(message) && !/AUDIO_GENERATION_FILTERED|PUBLIC_ERROR_AUDIO/i.test(message);

/**
 * The provider definitively failed a take. In the V1 flow it is queued again (same prompt, same length) until three attempts have been made. Never used
 * for an unconfirmed or timed-out job: those may exist and be charged.
 */
export async function onTakeFailed(generationId: number): Promise<{ retried: boolean; reason?: string; generationId?: number }> {
  const [row] = await db.select({ g: videoGenerations, projectId: videoScreens.videoProjectId, number: videoScreens.screenNumber, workflow: videoProjects.workflow })
    .from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
    .where(eq(videoGenerations.id, generationId)).limit(1);
  if (!row || row.workflow !== 'v1' || row.g.status !== 'failed') return { retried: false, reason: 'not_applicable' };
  const params = (row.g.params ?? {}) as { attempt?: number; durationSeconds?: number; retriedAs?: number; adopt?: string; adoptOver?: number | null };
  if (params.retriedAs) return { retried: false, reason: 'already_retried' };
  const message = row.g.errorMessage ?? '';
  if (isInputProblem(message)) {
    await notify(db, row.projectId, 'take_failed', row.g.id, `Scene ${row.number} needs a change to its prompt or image: ${message.slice(0, 160)}`);
    return { retried: false, reason: 'input' };
  }
  const attempt = params.attempt ?? 1;
  if (attempt >= MAX_TAKE_ATTEMPTS) {
    await notify(db, row.projectId, 'take_failed', row.g.id, `Scene ${row.number} failed ${MAX_TAKE_ATTEMPTS} times. You can try again.`);
    return { retried: false, reason: 'attempts_used' };
  }
  return db.transaction(async (tx) => {
    // The row lock makes the decision once, whoever asks.
    const [fresh] = await tx.select().from(videoGenerations).where(eq(videoGenerations.id, generationId)).for('update');
    if ((fresh.params as { retriedAs?: number } | null)?.retriedAs) return { retried: false, reason: 'already_retried' };
    const q = await queueSceneGeneration({ screenId: fresh.videoScreenId, promptVersionId: fresh.promptVersionId, durationSeconds: params.durationSeconds ?? fresh.durationSeconds ?? undefined, origin: 'auto_retry', dedupe: false }, tx as never);
    const [next] = await tx.select({ params: videoGenerations.params }).from(videoGenerations).where(eq(videoGenerations.id, q.generationId));
    await tx.update(videoGenerations).set({ params: { ...(next.params as object), attempt: attempt + 1, ...(params.adopt ? { adopt: 'pending', adoptOver: params.adoptOver ?? null } : {}) }, batchId: fresh.batchId }).where(eq(videoGenerations.id, q.generationId));
    await tx.update(videoGenerations).set({ params: { ...(fresh.params as object | null), retriedAs: q.generationId } }).where(eq(videoGenerations.id, generationId));
    return { retried: true, generationId: q.generationId };
  });
}

/** Failures an event missed (a restart between the failure and its follow-up). */
export async function retrySweep(): Promise<void> {
  const rows = await db.select({ id: videoGenerations.id }).from(videoGenerations)
    .innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
    .where(and(eq(videoProjects.workflow, 'v1'), eq(videoGenerations.status, 'failed'), sql`${videoGenerations.params}->>'providerFailed' = 'true'`, sql`${videoGenerations.params}->>'retriedAs' is null`, sql`${videoProjects.archivedAt} is null`));
  for (const r of rows) await onTakeFailed(r.id);
}
