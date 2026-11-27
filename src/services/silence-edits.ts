/**
 * Silence removal: Claude with the owner's editing skill DECIDES; the provider's join APPLIES (trimStart / trimEnd). Nothing here edits a file, and
 * FFmpeg is never used for it.
 *
 * Claude receives text and still images, not sound. So a decision is only asked for when there is real timing evidence about the audio, supplied by a
 * `SpeechTimingSource`. None exists today, and neither does the skill, so nothing is trimmed: guessed cut points would clip words.
 * Only the start and end of a clip can be trimmed by the join; pauses inside a clip are not handled.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { mediaEditPlans, videoGenerations, videoScreens } from '@/db/schema.pg';
import { callClaude } from '@/services/anthropic';

export interface ClipForEdit { generationId: number; dialogue: string; durationMs: number }
export interface Trim { generationId: number; trimStartMs: number; trimEndMs: number }
/** Where speech actually is in a clip (for example word timestamps). Returns null when it cannot tell. */
export interface SpeechTimingSource { timing(clip: ClipForEdit): Promise<unknown | null> }
export interface SilenceEditSkill { name: string; plan(projectId: number, clips: ClipForEdit[]): Promise<Trim[]> }

let skill: SilenceEditSkill | null = null;
export const setSilenceEditSkill = (s: SilenceEditSkill | null): void => { skill = s; };
export const getSilenceEditSkill = (): SilenceEditSkill | null => skill;

export const MIN_KEPT_MS = 1_000;
/** The join accepts 0-60 s at each end and something must be left. A trim that breaks that is dropped, never adjusted into a different cut. */
export const validTrim = (t: Trim, durationMs: number): boolean =>
  Number.isInteger(t.trimStartMs) && Number.isInteger(t.trimEndMs) && t.trimStartMs >= 0 && t.trimEndMs >= 0 && t.trimStartMs <= 60_000 && t.trimEndMs <= 60_000
  && durationMs - t.trimStartMs - t.trimEndMs >= MIN_KEPT_MS;

/** The skill carried out by Claude. Clips without timing evidence are not sent at all. */
export function claudeSilenceSkill(skillText: string, evidence: SpeechTimingSource): SilenceEditSkill {
  return {
    name: 'claude',
    async plan(projectId, clips) {
      const known: Array<ClipForEdit & { timing: unknown }> = [];
      for (const c of clips) { const t = await evidence.timing(c); if (t != null) known.push({ ...c, timing: t }); }
      if (known.length === 0) return [];
      const answer = await callClaude(projectId,
        `Using the editing skill, decide how much silence to cut from the START and END of each clip, from the timing given. Never cut speech.\n` +
        `Reply with JSON only: {"trims":[{"generationId":1,"trimStartMs":0,"trimEndMs":0}]}\n\n${JSON.stringify(known)}`, skillText, { fresh: true });
      const json = answer.match(/\{[\s\S]*\}/);
      if (!json) throw new Error('The editing answer was not valid JSON.');
      const asked = new Set(known.map((c) => c.generationId));
      return ((JSON.parse(json[0]) as { trims?: Trim[] }).trims ?? []).filter((t) => asked.has(t.generationId));
    },
  };
}

/** The newest decision for each take. */
export async function trimsFor(generationIds: number[], h: Pick<typeof db, 'select'> = db): Promise<Map<number, Trim>> {
  if (generationIds.length === 0) return new Map();
  const rows = await h.select().from(mediaEditPlans).where(inArray(mediaEditPlans.videoGenerationId, generationIds)).orderBy(desc(mediaEditPlans.id));
  const out = new Map<number, Trim>();
  for (const r of rows) if (!out.has(r.videoGenerationId)) out.set(r.videoGenerationId, { generationId: r.videoGenerationId, trimStartMs: r.trimStartMs, trimEndMs: r.trimEndMs });
  return out;
}

/**
 * Asks the skill about the selected takes that have no decision yet. Called before a cut is queued, outside any lock (it is a model call). A failure
 * leaves the takes untrimmed and never stops the video.
 */
export async function planSilenceEdits(projectId: number): Promise<{ planned: number }> {
  if (!skill) return { planned: 0 };
  const rows = await db.select({ id: videoGenerations.id, dialogue: videoScreens.dialogue, seconds: videoGenerations.durationSeconds, selected: videoScreens.selectedGenerationId, approved: videoScreens.approvedGenerationId })
    .from(videoScreens).innerJoin(videoGenerations, eq(videoGenerations.videoScreenId, videoScreens.id))
    .where(and(eq(videoScreens.videoProjectId, projectId), eq(videoGenerations.status, 'completed')));
  const chosen = rows.filter((r) => r.id === (r.selected ?? r.approved));
  const have = await trimsFor(chosen.map((c) => c.id));
  const clips = chosen.filter((c) => !have.has(c.id) && c.seconds).map((c) => ({ generationId: c.id, dialogue: c.dialogue, durationMs: c.seconds! * 1000 }));
  if (clips.length === 0) return { planned: 0 };
  try {
    const trims = (await skill.plan(projectId, clips)).filter((t) => { const c = clips.find((x) => x.generationId === t.generationId); return c && validTrim(t, c.durationMs); });
    if (trims.length) await db.insert(mediaEditPlans).values(trims.map((t) => ({ videoGenerationId: t.generationId, trimStartMs: t.trimStartMs, trimEndMs: t.trimEndMs, source: skill!.name, createdAt: Date.now() })));
    return { planned: trims.length };
  } catch (err) {
    console.warn(`[silence] no edit decision for project ${projectId}:`, (err as Error).message);
    return { planned: 0 };
  }
}
