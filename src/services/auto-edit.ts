/**
 * The automatic editor (V1_AUTO_EDIT=true).
 *
 *   every selected take is transcribed and checked against its line ─► failed scenes 2+ are generated again, at most three more times
 *   all selected takes passed ─► the first cut is allowed ─► cut, cleaned, joined, B-roll drawn on, checked, stored, with a report
 *
 * Scene 1 is the person's own approved choice and is never replaced by itself. The result of a check is kept with the take (video_generations.params.edit).
 */
import { autoEditEnabled } from '@/services/auto-edit-gate';
import { selectTake } from '@/services/first-cut';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { brollRecommendations, compilationSceneSelections, videoCompilationOverlays, videoCompilations, videoGenerations, videoOverlays, videoProjects, videoScreens } from '@/db/schema.pg';
import { decodePcm, frameLevels, whisperTranscriber, type Transcriber, type Word } from '@/lib/edit/audio';
import { HOOK_MS, keepSegments, keptMs, coversCut, mapTime, MIN_INSERT_MS, placeOverCuts, snapEnd, type Segment } from '@/lib/edit/pauses';
import { addBroll, checkFinal, joinScenes, renderScene, toWebPreview } from '@/lib/edit/render';
import { clauseEnds, phraseStartMs, verifyDialogue, type Verification } from '@/lib/edit/verify';
import { getStorage } from '@/lib/object-store';
import { queueSceneGeneration } from '@/services/video-jobs';
import { notifications } from '@/db/schema.pg';
import { makeWorkDir } from '@/worker/compilation-overlay';

export const MAX_EDIT_RETRIES = 3;

export interface TakeCheck extends Verification { line: string; words: Word[]; segments: Segment[]; durationMs: number; editedMs: number; terminal?: string; error?: string; cutPath?: string; cutMs?: number }
type Params = { durationSeconds?: number; origin?: string; edit?: TakeCheck; editLine?: string } & Record<string, unknown>;
type Gen = typeof videoGenerations.$inferSelect;

/** A second opinion when the words nearly match: a spelling of speech-to-text, or a real mistake? */
export type Judge = (projectId: number, line: string, check: Verification) => Promise<'passed' | 'failed'>;
const claudeJudge: Judge = async (projectId, line, check) => {
  const { callClaude } = await import('@/services/anthropic');
  const answer = await callClaude(projectId,
    `A speech-to-text system listened to a generated video. Decide whether the speaker said the approved line completely and correctly, allowing only for transcription spelling (brand names, Hinglish, numbers written differently). Any dropped, added or changed meaning is a fail.\nReply with JSON only: {"verdict":"passed"|"failed"}\n\n${JSON.stringify({ line, heard: check.heard, notes: check.issues })}`,
    'You check dialogue completeness. You cannot hear the audio and do not judge pronunciation.', { fresh: true });
  return /"verdict"\s*:\s*"passed"/.test(answer) ? 'passed' : 'failed';
};

export interface EditDeps { transcribe: Transcriber; judge: Judge; download: (p: string) => Promise<Buffer>; levels?: (file: string) => Promise<{ pcm: Float32Array; levels: number[] }> }
export const defaultEditDeps = (): EditDeps => ({ transcribe: whisperTranscriber, judge: claudeJudge, download: (p) => getStorage().download('videos', p) });

const readSound = async (file: string) => { const pcm = decodePcm(file); return { pcm, levels: frameLevels(pcm) }; };
const edit = (g: Gen, line: string): TakeCheck | undefined => { const e = (g.params as Params | null)?.edit; return e && e.line === line ? e : undefined; };

async function save(g: Gen, check: TakeCheck): Promise<void> {
  const [fresh] = await db.select({ params: videoGenerations.params }).from(videoGenerations).where(eq(videoGenerations.id, g.id)).limit(1);
  const params = { ...((fresh.params as object | null) ?? {}), edit: check };
  await db.update(videoGenerations).set({ params }).where(eq(videoGenerations.id, g.id));
  g.params = params;
}

export async function checkTake(projectId: number, g: Gen, line: string, deps: EditDeps): Promise<TakeCheck> {
  const done = edit(g, line);
  if (done) return done;
  const dir = await makeWorkDir(`check-${g.id}`);
  try {
    const file = path.join(dir, 'take.mp4');
    await fs.writeFile(file, await deps.download(g.videoStoragePath!));
    const { pcm, levels } = await (deps.levels ?? readSound)(file);
    const words = await deps.transcribe(pcm);
    const v = verifyDialogue(line, words, levels);
    let error: string | undefined;
    if (v.verdict === 'unsure') {
      // Without a second opinion an uncertain take is held back, but nothing is paid for on a doubt.
      try { v.verdict = await deps.judge(projectId, line, v); } catch (err) { error = `The second check could not run: ${(err as Error).message.slice(0, 160)}`; }
    }
    const segs = keepSegments(levels);
    const check: TakeCheck = { ...v, line, words, segments: segs, durationMs: levels.length * 20, editedMs: keptMs(segs), ...(error ? { error } : {}) };

    // When the take passes, produce the silence-cut preview and store it so the scenes page can show the edited version.
    if (check.verdict === 'passed' && !error) {
      try {
        const cut = renderScene(file, path.join(dir, `cut-${g.id}.mov`), segs);
        const preview = path.join(dir, `cut-${g.id}.mp4`);
        toWebPreview(cut.file, preview);
        const cutPath = `cuts/${g.id}.mp4`;
        await getStorage().put('videos', cutPath, await fs.readFile(preview), { contentType: 'video/mp4', upsert: true });
        check.cutPath = cutPath;
        check.cutMs = cut.durationMs;
      } catch (cutErr) {
        console.warn(`[edit] cut preview for gen ${g.id} failed:`, (cutErr as Error).message.slice(0, 160));
      }
    }

    await save(g, check);
    return check;
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

const tell = (projectId: number, type: 'take_failed' | 'take_ready', subjectId: number, message: string) =>
  db.insert(notifications).values({ videoProjectId: projectId, type, subjectId, message: message.slice(0, 300), createdAt: Date.now() }).onConflictDoNothing();

const ACTIVE = ['queued', 'submitting', 'pending', 'processing', 'downloading'];

/** One scene: check what is selected; if it failed, use a newer take that passes, wait for one, ask for one, or stop. */
async function settleScene(projectId: number, scene: typeof videoScreens.$inferSelect, deps: EditDeps): Promise<void> {
  const takes = await db.select().from(videoGenerations).where(eq(videoGenerations.videoScreenId, scene.id)).orderBy(asc(videoGenerations.id));
  const selected = takes.find((t) => t.id === (scene.selectedGenerationId ?? scene.approvedGenerationId));
  if (!selected || selected.status !== 'completed' || !selected.videoStoragePath) return;
  const check = await checkTake(projectId, selected, scene.dialogue, deps);
  if (check.verdict === 'passed' || check.terminal) return;

  const stop = async (why: string) => {
    await save(selected, { ...check, terminal: why });
    await tell(projectId, 'take_failed', selected.id, `Scene ${scene.screenNumber} did not pass the dialogue check. ${why}`);
  };
  if (check.verdict === 'unsure') return stop(`${check.issues.join(' ')} Choose or generate another take.`);

  const newer = takes.filter((t) => t.id > selected.id);
  for (const t of newer.filter((x) => x.status === 'completed' && x.videoStoragePath)) {
    if ((await checkTake(projectId, t, scene.dialogue, deps)).verdict !== 'passed') continue;
    await db.update(videoScreens).set({ selectedGenerationId: t.id, updatedAt: Date.now() }).where(eq(videoScreens.id, scene.id));
    await tell(projectId, 'take_ready', t.id, `Scene ${scene.screenNumber} was generated again because the line was incomplete. The new take is in use.`);
    return;
  }
  if (newer.some((t) => ACTIVE.includes(t.status))) return;
  if (scene.screenNumber === 1) return stop(`${check.issues.join(' ')} Scene 1 is your choice: approve another take.`);

  const failedWithReason = newer.find((t) => t.status === 'failed' && t.errorMessage);
  if (failedWithReason) return stop(`${check.issues.join(' ')} The provider rejected a regeneration: ${failedWithReason.errorMessage!.slice(0, 200)}`);

  const retries = takes.filter((t) => (t.params as Params | null)?.origin === 'edit_retry' && (t.params as Params).editLine === scene.dialogue);
  if (retries.length >= MAX_EDIT_RETRIES) return stop(`${check.issues.join(' ')} It was generated ${MAX_EDIT_RETRIES} more times without success.`);
  const last = retries[retries.length - 1] ?? selected;
  const lastCheck = edit(last, scene.dialogue) ?? check;
  const seconds = (last.params as Params | null)?.durationSeconds ?? last.durationSeconds ?? scene.durationSeconds ?? 8;
  // A line that ran out of time gets two more seconds.
  const longer = lastCheck.cutOff || lastCheck.issues.some((i) => i.startsWith('The line does not finish'));
  const q = await queueSceneGeneration({ screenId: scene.id, promptVersionId: selected.promptVersionId, durationSeconds: longer ? Math.min(15, seconds + 2) : seconds, origin: 'edit_retry', dedupe: false });
  const [row] = await db.select({ params: videoGenerations.params }).from(videoGenerations).where(eq(videoGenerations.id, q.generationId));
  await db.update(videoGenerations).set({ params: { ...(row.params as object), editLine: scene.dialogue } }).where(eq(videoGenerations.id, q.generationId));
}

const scenesOf = (projectId: number) => db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));

export async function checkProject(projectId: number, deps: EditDeps = defaultEditDeps()): Promise<void> {
  for (const scene of await scenesOf(projectId)) {
    try { await settleScene(projectId, scene, deps); }
    catch (err) { console.warn(`[edit] project ${projectId} scene ${scene.screenNumber}:`, (err as Error).message); }
  }
}

/**
 * Takes the person asked for on Make Changes: each finished one is checked and put in the video, which is then made again. One that fails its check, or
 * could not be made, leaves the scene's current take in place; nothing more is generated. A take chosen by hand in the meantime is kept.
 */
export async function adoptNewTakes(deps: EditDeps = defaultEditDeps()): Promise<void> {
  const rows = await db.select({ g: videoGenerations, scene: videoScreens, projectId: videoProjects.id }).from(videoGenerations)
    .innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
    .where(and(sql`${videoGenerations.params}->>'adopt' = 'pending'`, or(isNull(videoProjects.archivedAt), gt(videoProjects.archivedAt, 0)))).orderBy(asc(videoGenerations.id));
  for (const { g, scene, projectId } of rows) {
    const settle = () => db.update(videoGenerations).set({ params: sql`${videoGenerations.params} || '{"adopt":"done"}'::jsonb` }).where(eq(videoGenerations.id, g.id));
    if (rows.some((r) => r.scene.id === scene.id && r.g.id > g.id)) { await settle(); continue; }          // a newer request for the same scene replaces it
    if (ACTIVE.includes(g.status)) continue;
    if (g.status !== 'completed' || !g.videoStoragePath) {
      if (Date.now() - g.updatedAt > 60_000) await settle();                                             // an automatic retry takes the request over first
      continue;
    }
    try {
      const check = autoEditEnabled() ? await checkTake(projectId, g, scene.dialogue, deps) : null;
      const [now] = await db.select({ selected: videoScreens.selectedGenerationId, approved: videoScreens.approvedGenerationId }).from(videoScreens).where(eq(videoScreens.id, scene.id));
      const mine = (now.selected ?? now.approved ?? null) === ((g.params as { adoptOver?: number | null }).adoptOver ?? null);
      if (check && check.verdict !== 'passed') await tell(projectId, 'take_failed', g.id, `The new take of scene ${scene.screenNumber} did not pass the dialogue check, so your earlier take stays in the video. ${check.issues.join(' ')}`);
      else if (mine) await selectTake(projectId, scene.id, g.id);
      await db.update(videoProjects).set({ applyRequestedAt: sql`coalesce(${videoProjects.applyRequestedAt}, ${Date.now()})` }).where(eq(videoProjects.id, projectId));
      await settle();
    } catch (err) { console.warn(`[edit] new take ${g.id}:`, (err as Error).message); }
  }
}

/** Projects still waiting for a first cut, or for requested changes. */
export async function editSweep(deps: EditDeps = defaultEditDeps()): Promise<void> {
  await adoptNewTakes(deps);
  if (!autoEditEnabled()) return;
  const open = await db.select({ id: videoProjects.id }).from(videoProjects).where(and(eq(videoProjects.workflow, 'v1'), gt(videoProjects.productionStartedAt, 0),
    or(isNull(videoProjects.autoCompileQueuedAt), gt(videoProjects.applyRequestedAt, 0)), or(isNull(videoProjects.archivedAt), gt(videoProjects.archivedAt, 0))));
  for (const p of open) await checkProject(p.id, deps);
  await checkScene1Takes(deps);
}

/** Before Scene 1 is approved, each finished take is checked so the person sees a fault while choosing. Nothing is generated. */
export async function checkScene1Takes(deps: EditDeps = defaultEditDeps()): Promise<void> {
  const rows = await db.select({ projectId: videoProjects.id, line: videoScreens.dialogue, gen: videoGenerations }).from(videoGenerations)
    .innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
    .where(and(eq(videoProjects.workflow, 'v1'), isNull(videoProjects.productionStartedAt), eq(videoScreens.screenNumber, 1), eq(videoGenerations.status, 'completed'), or(isNull(videoProjects.archivedAt), gt(videoProjects.archivedAt, 0))));
  for (const r of rows) {
    if (!r.gen.videoStoragePath || edit(r.gen, r.line)) continue;
    try { await checkTake(r.projectId, r.gen, r.line, deps); }
    catch (err) { console.warn(`[edit] Scene 1 take ${r.gen.id}:`, (err as Error).message); }
  }
}

export class EditError extends Error {}

async function stage(compilationId: number, name: string): Promise<void> {
  await db.update(videoCompilations).set({ metrics: { stage: name }, updatedAt: Date.now() }).where(eq(videoCompilations.id, compilationId));
}

/** Makes the finished video of one queued compilation and the report of how it was made. */
export async function renderEdited(projectId: number, compilationId: number, crf: number, deps: EditDeps = defaultEditDeps()): Promise<{ video: Buffer; report: Record<string, unknown> }> {
  const selections = await db.select({ screenId: videoScreens.id, number: videoScreens.screenNumber, line: videoScreens.dialogue, gen: videoGenerations })
    .from(compilationSceneSelections).innerJoin(videoScreens, eq(videoScreens.id, compilationSceneSelections.videoScreenId)).innerJoin(videoGenerations, eq(videoGenerations.id, compilationSceneSelections.videoGenerationId))
    .where(eq(compilationSceneSelections.compilationId, compilationId)).orderBy(asc(videoScreens.position));
  const dir = await makeWorkDir(`edit-${compilationId}`);
  try {
    await stage(compilationId, 'Preparing scenes');
    const scenes: Array<{ screenId: number; line: string; number: number; check: TakeCheck; file: string; startMs: number; durationMs: number; inputLufs: number | null; retries: number }> = [];
    let at = 0;
    for (const [i, s] of selections.entries()) {
      const check = await checkTake(projectId, s.gen, s.line, deps);
      if (check.verdict !== 'passed') throw new EditError(`Scene ${s.number} has not passed the dialogue check: ${check.issues.join(' ')}`);
      await stage(compilationId, `Editing scene ${i + 1} of ${selections.length}`);
      const input = path.join(dir, `in-${i}.mp4`);
      await fs.writeFile(input, await deps.download(s.gen.videoStoragePath!));
      const out = renderScene(input, path.join(dir, `scene-${i}.mov`), check.segments);
      await fs.rm(input, { force: true });
      const retries = (await db.select({ params: videoGenerations.params }).from(videoGenerations).where(eq(videoGenerations.videoScreenId, s.screenId))).filter((g) => (g.params as Params | null)?.origin === 'edit_retry').length;
      scenes.push({ screenId: s.screenId, line: s.line, number: s.number, check, file: out.file, startMs: at, durationMs: out.durationMs, inputLufs: out.inputLufs, retries });
      at += out.durationMs;
    }
    await stage(compilationId, 'Joining and cleaning audio');
    const base = path.join(dir, 'base.mp4');
    joinScenes(scenes.map((s) => s.file), base);

    await stage(compilationId, 'Adding B-roll');
    const rows = await db.select({ row: videoCompilationOverlays, source: videoOverlays.placementSource }).from(videoCompilationOverlays)
      .leftJoin(videoOverlays, eq(videoOverlays.id, videoCompilationOverlays.overlayId)).where(eq(videoCompilationOverlays.compilationId, compilationId));
    const recs = await db.select({ overlayId: brollRecommendations.overlayId, details: brollRecommendations.details }).from(brollRecommendations).where(eq(brollRecommendations.videoProjectId, projectId));
    const inserts = rows.flatMap(({ row, source }) => {
      const scene = scenes.find((s) => s.screenId === row.anchorScreenId);
      if (!scene) return [];
      const auto = source === 'auto';
      // B-roll the skill placed follows its words; a position the person set stays at the same moment of the scene.
      const phrase = auto ? (recs.find((r) => r.overlayId === row.overlayId)?.details as { dialoguePhrase?: string } | null)?.dialoguePhrase : undefined;
      const spoken = phrase ? phraseStartMs(phrase, scene.check.words) : null;
      const sceneEnd = scene.startMs + scene.durationMs;
      let startMs = scene.startMs + mapTime(scene.check.segments, spoken ?? row.startOffsetMs);
      let durationMs = row.durationMs;
      const maxMs = row.assetDurationMs != null ? row.assetDurationMs - row.sourceStartMs : row.durationMs;   // never rewound before the chosen moment
      if (auto) {
        // The opening stays on the face; an insert never starts so late in its scene that it cannot be seen.
        startMs = Math.min(Math.max(startMs, HOOK_MS), sceneEnd - MIN_INSERT_MS);
        // It ends where a clause ends (or with the scene), so the face comes back as a new thought starts.
        const breaks = [...clauseEnds(scene.line, scene.check.words).map((ms) => scene.startMs + mapTime(scene.check.segments, ms)), sceneEnd];
        durationMs = Math.min(snapEnd(startMs, row.durationMs, Math.min(maxMs, sceneEnd - startMs), breaks) - startMs, sceneEnd - startMs);
      }
      return [{ id: row.id, row, onPhrase: spoken !== null, startMs, durationMs, maxMs: auto ? maxMs : durationMs, fixed: !auto }];
    });
    const sceneChanges = scenes.slice(1).map((x) => x.startMs);
    const speechBreaks = scenes.flatMap((x) => clauseEnds(x.line, x.check.words).map((ms) => x.startMs + mapTime(x.check.segments, ms)));
    const placed = placeOverCuts(inserts, at, sceneChanges, speechBreaks);
    const composite = [] as Parameters<typeof addBroll>[2];
    for (const p of placed) {
      const file = path.join(dir, `broll-${p.id}.mp4`);
      await fs.writeFile(file, await deps.download(p.row.assetStoragePath));
      composite.push({ id: p.id, track: p.row.track, startMs: p.startMs, endMs: p.startMs + p.durationMs, sourceStartMs: p.row.sourceStartMs, file, hold: true });
    }
    await stage(compilationId, 'Rendering final video');
    const final = path.join(dir, 'final.mp4');
    addBroll(base, final, composite, crf);
    for (const p of placed) await db.update(videoCompilationOverlays).set({ resolvedStartMs: p.startMs, resolvedEndMs: p.startMs + p.durationMs }).where(eq(videoCompilationOverlays.id, p.id));

    await stage(compilationId, 'Checking the finished video');
    const quality = checkFinal(final, at);
    const report = {
      projectId, sceneCount: scenes.length, durationMs: at,
      scenes: scenes.map((s) => ({ scene: s.number, verdict: s.check.verdict, issues: s.check.issues, heard: s.check.heard, regenerations: s.retries, originalMs: s.check.durationMs, editedMs: s.durationMs, startsAtMs: s.startMs, inputLufs: s.inputLufs })),
      broll: placed.map((p) => ({ overlayId: p.row.overlayId, kind: p.row.kind, startMs: p.startMs, durationMs: p.durationMs, followsPhrase: p.onPhrase })),
      brollLeftOut: inserts.filter((i) => !placed.some((p) => p.id === i.id)).map((i) => i.row.overlayId),
      sceneChangesShown: sceneChanges.filter((c) => !coversCut(placed, c)),
      quality,
    };
    if (!quality.ok) {
      console.error(`[edit] compilation ${compilationId} failed its checks:`, JSON.stringify(report));
      throw new EditError(`The finished video failed its checks: ${quality.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join('; ')}.`);
    }
    return { video: await fs.readFile(final), report };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
