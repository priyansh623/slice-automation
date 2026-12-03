/**
 * V1 B-roll. Generic B-roll comes only from the existing library: a named clip that is not there leaves the place empty, never a substitute.
 * Character B-roll uses an existing reference image as its template, the project's character image as the identity, and Omni for the video.
 * It is optional: a failure is reported and never holds back the video.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { and, asc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { db } from '@/db';
import { brollClips, brollRecommendations, characterBrollItems, characterBrollTakes, screenPromptVersions, studioAssets, videoCompilations, videoOverlays, videoProjects, videoScreens } from '@/db/schema.pg';
import { activeBrollLibraryCondition } from '@/lib/broll-visibility';
import { getBrollRecommender, type BrollRecommendation, type BrollSkillInput } from '@/lib/broll-v1/skill';
import { getIdentityReplacer, type IdentityReplacer } from '@/lib/broll-v1/identity';
import { getStorage } from '@/lib/object-store';
import { isDeletedProject } from '@/lib/project-deletion';
import { createGenericOverlay, planningSpans } from '@/lib/overlays/service';
import { checkPlacement } from '@/lib/overlays/timeline';
import { withStillCamera } from '@/lib/video/still-camera';
import { flowModel } from '@/providers/useapi/models';
import type { VideoGenerationProvider } from '@/providers/useapi/interface';
import { SubmissionOutcomeUnknownError, RateLimitError } from '@/providers/useapi/errors';
import { notify } from '@/services/first-cut';
import { prepare, usePrepared } from '@/services/prepared-work';

/** Videos made for one place unless a person asks for more. */
export const CHARACTER_TAKES = 1;
/** The most videos one request for one scene image may ask for (every one is paid). */
export const MAX_CHARACTER_TAKES = 10;
export const MAX_BROLL_ATTEMPTS = 3;
const bySkill = (details: unknown) => (details as { source?: string } | null | undefined)?.source === 'skill';
/** Character moments made without being asked, per project (each is paid). Any beyond this stay as suggestions. */
const autoCharacterLimit = () => { const n = Number(process.env.V1_AUTO_CHARACTER_BROLL ?? 6); return Number.isInteger(n) && n >= 0 ? n : 6; };
const IDENTITY_STUCK_MS = 10 * 60_000;
const clampSeconds = (ms: number) => Math.min(15, Math.max(3, Math.round(ms / 1000)));

/** Records one recommendation and acts on it. The same recommendation twice does nothing the second time. */
export async function applyRecommendation(projectId: number, userId: string, r: BrollRecommendation, takeCount: number = CHARACTER_TAKES, opts: { suggestOnly?: boolean } = {}): Promise<{ status: string; recommendationId?: number }> {
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project || isDeletedProject(project)) return { status: 'not_found' };
  const [screen] = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, r.sceneNumber))).limit(1);
  if (!screen) return { status: 'unknown_scene' };
  const now = Date.now();
  // Clamp startMs so it always falls within the scene. The skill works from estimated timings and can overshoot.
  const sceneDurationMs = (screen.durationSeconds ?? 8) * 1000;
  const startMs = Math.min(Math.round(r.startMs), Math.max(0, sceneDurationMs - 1000));
  const durationMs = Math.min(Math.round(r.durationMs), sceneDurationMs - startMs);
  // Character videos are paid: what the skill proposes waits as a suggestion until a person asks for it.
  const suggestion = r.kind === 'character' && !!opts.suggestOnly;
  // Asking for exactly what was suggested replaces the suggestion.
  if (!suggestion) await db.delete(brollRecommendations).where(and(eq(brollRecommendations.videoScreenId, screen.id), eq(brollRecommendations.kind, r.kind), eq(brollRecommendations.assetRef, String(r.assetId)), eq(brollRecommendations.startOffsetMs, startMs), eq(brollRecommendations.status, 'suggested')));
  const [rec] = await db.insert(brollRecommendations).values({ videoProjectId: projectId, videoScreenId: screen.id, kind: r.kind, assetRef: String(r.assetId), startOffsetMs: startMs, durationMs, details: { category: r.category, action: r.action, ...r.details }, status: r.kind === 'generic' ? 'unplaced' : suggestion ? 'suggested' : 'generating', identityStatus: r.kind === 'character' && !suggestion ? 'queued' : null, createdAt: now, updatedAt: now })
    .onConflictDoNothing().returning();
  if (!rec) return { status: 'duplicate' };
  const set = async (status: string, note: string | null, extra: Partial<typeof brollRecommendations.$inferInsert> = {}) => { await db.update(brollRecommendations).set({ status, note, updatedAt: Date.now(), ...extra }).where(eq(brollRecommendations.id, rec.id)); return { status, recommendationId: rec.id }; };

  if (r.kind === 'generic') {
    const [clip] = await db.select({ id: brollClips.id }).from(brollClips).where(and(eq(brollClips.id, r.assetId), activeBrollLibraryCondition())).limit(1);
    if (!clip) return set('missing', 'The recommended clip is not in the library. The place is left empty.');
    try {
      const overlay = await createGenericOverlay(projectId, userId, { brollClipId: clip.id, anchorScreenId: screen.id, startOffsetMs: rec.startOffsetMs, durationMs: rec.durationMs, sourceStartMs: Number((r.details as { sourceStartMs?: number } | undefined)?.sourceStartMs) || 0 } as never);
      // Placed by the skill, not by hand: the editor may move it onto its words. Any edit by a person makes it theirs again.
      if (bySkill(r.details)) await db.update(videoOverlays).set({ placementSource: 'auto' }).where(eq(videoOverlays.id, overlay.id));
      return set('placed', null, { overlayId: overlay.id });
    } catch (err) { return set('unplaced', (err as Error).message.slice(0, 300)); }
  }

  const [template] = await db.select({ id: studioAssets.id, mime: studioAssets.mime, archivedAt: studioAssets.archivedAt }).from(studioAssets).where(eq(studioAssets.id, r.assetId)).limit(1);
  if (!template || template.archivedAt) return set('missing', 'The recommended reference is not in the repository. No new scene is made.', { identityStatus: null });
  if (suggestion) return { status: 'suggested', recommendationId: rec.id };
  const [item] = await db.insert(characterBrollItems).values({ videoProjectId: projectId, studioAssetId: template.id, intendedAction: r.action ?? '', clipProvider: 'v1-omni', createdBy: userId, createdAt: now, updatedAt: now } as never).returning({ id: characterBrollItems.id });
  const seconds = clampSeconds(rec.durationMs);
  const count = Math.min(MAX_CHARACTER_TAKES, Math.max(1, Math.trunc(takeCount) || CHARACTER_TAKES));
  await db.insert(characterBrollTakes).values(Array.from({ length: count }, (_, i) => ({ recommendationId: rec.id, takeNumber: i + 1, durationSeconds: seconds, model: flowModel(), createdAt: now, updatedAt: now })));
  return set('generating', null, { characterItemId: item.id });
}

type SkillScenes = BrollSkillInput['scenes'];
const skillInput = (project: typeof videoProjects.$inferSelect, scenes: SkillScenes): BrollSkillInput => ({
  script: scenes.map((s) => s.dialogue).join(' '), character: project.creatorDescription ?? undefined, characterImagePath: project.baseImagePath, scenes,
});

/** Asks the skill before its answer is needed. Nothing is placed or generated. */
export async function prepareBroll(project: typeof videoProjects.$inferSelect, scenes: SkillScenes): Promise<void> {
  const skill = getBrollRecommender();
  if (!skill) return;
  const input = skillInput(project, scenes);
  await prepare(project.id, 'broll', input, () => skill.recommend(input));
}

/** Asks the registered skill and applies its answer. With no skill registered, nothing is recommended. */
export async function recommendBroll(projectId: number, userId: string): Promise<{ applied: number; skill: boolean }> {
  const skill = getBrollRecommender();
  if (!skill) return { applied: 0, skill: false };
  const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!project || isDeletedProject(project)) return { applied: 0, skill: true };
  const scenes = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
  // Asked once for a project: a retried task does not pay for a second opinion or stack more clips.
  // Only block if the skill actually placed or is generating something — a run that placed nothing (all missing/unplaced) is retryable.
  const earlier = await db.select({ status: brollRecommendations.status, details: brollRecommendations.details }).from(brollRecommendations).where(eq(brollRecommendations.videoProjectId, projectId));
  if (earlier.some((e) => ['placed', 'generating', 'suggested', 'ready'].includes(e.status) && (e.details as { source?: string } | null)?.source === 'skill')) return { applied: 0, skill: true };
  // Each scene's newest prompt: setting, expression and action as they were written for the video.
  const prompts = scenes.length ? await db.select().from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, scenes.map((s) => s.id))).orderBy(asc(screenPromptVersions.version)) : [];
  const context = new Map(prompts.map((v) => [v.videoScreenId, v.promptText]));
  const input = skillInput(project, scenes.map((s) => ({ sceneNumber: s.screenNumber, dialogue: s.dialogue, durationMs: (s.durationSeconds ?? 0) * 1000, context: context.get(s.id) })));
  const list = await usePrepared(projectId, 'broll', input, () => skill.recommend(input));
  // Auto-apply every recommendation — generic and character alike — so the first cut needs no manual step.
  const hasIdentity = !!getIdentityReplacer();
  let applied = 0;
  for (const r of list) {
    const auto = r.kind === 'character' && hasIdentity;
    const { status } = await applyRecommendation(projectId, userId, auto ? { ...r, details: { ...r.details, auto: true } } : r, CHARACTER_TAKES, { suggestOnly: false });
    if (!['duplicate', 'unknown_scene', 'not_found'].includes(status)) applied++;
  }
  return { applied, skill: true };
}

/** Another take, when none of the earlier ones will do. Earlier takes are kept. */
export async function moreTakes(projectId: number, recommendationId: number): Promise<{ added: number }> {
  return db.transaction(async (tx) => {
    const [rec] = await tx.select().from(brollRecommendations).where(and(eq(brollRecommendations.id, recommendationId), eq(brollRecommendations.videoProjectId, projectId))).for('update');
    if (!rec || rec.kind !== 'character' || !rec.characterItemId) return { added: 0 };
    const takes = await tx.select().from(characterBrollTakes).where(eq(characterBrollTakes.recommendationId, rec.id));
    if (takes.some((t) => ['queued', 'submitting', 'pending'].includes(t.status))) return { added: 0 };      // still being made: a repeat adds nothing
    const top = Math.max(0, ...takes.map((t) => t.takeNumber));
    const now = Date.now();
    await tx.insert(characterBrollTakes).values(Array.from({ length: CHARACTER_TAKES }, (_, i) => ({ recommendationId: rec.id, takeNumber: top + i + 1, durationSeconds: clampSeconds(rec.durationMs), model: flowModel(), createdAt: now, updatedAt: now })));
    await tx.update(brollRecommendations).set({ status: rec.selectedTakeId ? rec.status : 'generating', identityStatus: rec.identityImagePath ? 'ready' : 'queued', identityAttempts: 0, updatedAt: now }).where(eq(brollRecommendations.id, rec.id));
    return { added: CHARACTER_TAKES };
  });
}

/**
 * Puts a finished take on the timeline. The B-roll already there stays until this call; choosing another later swaps the clip in the same place.
 * Muted: overlay audio is never used.
 */
export async function selectCharacterTake(projectId: number, userId: string, takeId: number, opts: { replaceSameSpot?: boolean } = {}): Promise<{ overlayId: number | null; changed: boolean }> {
  return db.transaction(async (tx) => {
    await tx.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).for('update');
    const [take] = await tx.select().from(characterBrollTakes).where(eq(characterBrollTakes.id, takeId)).limit(1);
    const [rec] = take ? await tx.select().from(brollRecommendations).where(and(eq(brollRecommendations.id, take.recommendationId), eq(brollRecommendations.videoProjectId, projectId))).limit(1) : [];
    if (!take || !rec || take.status !== 'completed' || !take.storagePath || take.durationSeconds == null) throw Object.assign(new Error('That take is not a finished video of this project.'), { status: 404 });
    if (rec.selectedTakeId === take.id && rec.overlayId) return { overlayId: rec.overlayId, changed: false };
    const now = Date.now();
    await tx.update(characterBrollItems).set({ clipStatus: 'ready', clipStoragePath: take.storagePath, clipDurationMs: take.durationSeconds * 1000, clipWidth: 720, clipHeight: 1280, updatedAt: now }).where(eq(characterBrollItems.id, rec.characterItemId!));
    let overlayId = rec.overlayId;
    // Another option made for the same spot may be in it: choosing this one takes its place.
    if (!overlayId && opts.replaceSameSpot) {
      const [there] = await tx.select().from(videoOverlays).where(and(eq(videoOverlays.videoProjectId, projectId), eq(videoOverlays.kind, 'character'), eq(videoOverlays.anchorScreenId, rec.videoScreenId), eq(videoOverlays.startOffsetMs, rec.startOffsetMs))).limit(1);
      if (there) {
        overlayId = there.id;
        await tx.update(brollRecommendations).set({ overlayId: null, status: 'ready', updatedAt: now }).where(and(eq(brollRecommendations.videoProjectId, projectId), eq(brollRecommendations.overlayId, there.id)));
        await tx.update(videoOverlays).set({ characterItemId: rec.characterItemId!, durationMs: Math.min(there.durationMs, take.durationSeconds * 1000) }).where(eq(videoOverlays.id, there.id));
      }
    }
    if (overlayId) {
      await tx.update(videoOverlays).set({ status: 'ready', assetStoragePath: take.storagePath, assetDurationMs: take.durationSeconds * 1000, errorMessage: null, claimedAt: null, updatedAt: now }).where(eq(videoOverlays.id, overlayId));
    } else {
      const { spans } = await planningSpans(tx, projectId);
      const existing = await tx.select().from(videoOverlays).where(eq(videoOverlays.videoProjectId, projectId));
      const duration = Math.min(rec.durationMs, take.durationSeconds * 1000);
      const problems = checkPlacement(spans, existing.map((o) => ({ id: o.id, track: o.track, anchorScreenId: o.anchorScreenId, startOffsetMs: o.startOffsetMs, durationMs: o.durationMs, sourceStartMs: o.sourceStartMs, assetDurationMs: o.assetDurationMs })), { id: -1, track: 0, anchorScreenId: rec.videoScreenId, startOffsetMs: rec.startOffsetMs, durationMs: duration, sourceStartMs: 0, assetDurationMs: take.durationSeconds * 1000 });
      if (problems.length === 0) {
        const [o] = await tx.insert(videoOverlays).values({ videoProjectId: projectId, kind: 'character', track: 0, anchorScreenId: rec.videoScreenId, startOffsetMs: rec.startOffsetMs, durationMs: duration, sourceStartMs: 0, assetStoragePath: take.storagePath, assetWidth: 720, assetHeight: 1280, assetDurationMs: take.durationSeconds * 1000, characterItemId: rec.characterItemId!, status: 'ready', placementSource: bySkill(rec.details) ? 'auto' : 'manual', createdBy: userId, createdAt: now, updatedAt: now }).returning({ id: videoOverlays.id });
        overlayId = o.id;
      }
    }
    await tx.update(brollRecommendations).set({ selectedTakeId: take.id, overlayId, status: overlayId ? 'placed' : 'ready', note: overlayId ? null : 'There is no free space at the recommended time.', updatedAt: now }).where(eq(brollRecommendations.id, rec.id));
    return { overlayId, changed: true };
  });
}

export interface BrollDeps { replacer: IdentityReplacer | null; provider: Pick<VideoGenerationProvider, 'uploadReferenceImage' | 'submitGeneration' | 'pollJob' | 'downloadVideo'>; store: (tempPath: string, takeId: number) => Promise<string>; now: () => number }

async function giveUp(recId: number, projectId: number, message: string) {
  await db.update(brollRecommendations).set({ status: 'failed', note: message.slice(0, 300), updatedAt: Date.now() }).where(eq(brollRecommendations.id, recId));
  await notify(db, projectId, 'take_failed', -recId, 'A character B-roll could not be made and was skipped.');
}

/** Step 1: the identity-adjusted image, once per recommendation. */
async function makeIdentityImages(deps: BrollDeps): Promise<void> {
  if (!deps.replacer) return;
  const due = await db.select().from(brollRecommendations).where(and(eq(brollRecommendations.kind, 'character'), eq(brollRecommendations.identityStatus, 'queued'))).limit(1);
  for (const rec of due) {
    const claimed = await db.update(brollRecommendations).set({ identityStatus: 'working', identityAttempts: rec.identityAttempts + 1, updatedAt: deps.now() }).where(and(eq(brollRecommendations.id, rec.id), eq(brollRecommendations.identityStatus, 'queued'))).returning({ id: brollRecommendations.id });
    if (!claimed.length) continue;
    try {
      const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, rec.videoProjectId)).limit(1);
      if (!project || isDeletedProject(project)) continue;
      const [template] = await db.select({ key: studioAssets.storageKey }).from(studioAssets).where(eq(studioAssets.id, Number(rec.assetRef))).limit(1);
      const storage = getStorage();
      const out = await deps.replacer.replace({ template: await storage.download('uploads', template.key), identity: await storage.download('uploads', project.baseImagePath), correlationId: `broll-img-${rec.id}-${rec.identityAttempts + 1}` });
      const key = `broll-v1/${rec.videoProjectId}/${rec.id}-identity.png`;
      await storage.put('uploads', key, out.image, { contentType: out.contentType });
      await db.update(brollRecommendations).set({ identityStatus: 'ready', identityImagePath: key, updatedAt: deps.now() }).where(eq(brollRecommendations.id, rec.id));
    } catch (err) {
      // An unconfirmed paid request is not repeated.
      const final = err instanceof SubmissionOutcomeUnknownError || rec.identityAttempts + 1 >= MAX_BROLL_ATTEMPTS;
      await db.update(brollRecommendations).set({ identityStatus: final ? 'failed' : 'queued', updatedAt: deps.now() }).where(eq(brollRecommendations.id, rec.id));
      if (final) await giveUp(rec.id, rec.videoProjectId, (err as Error).message);
    }
  }
}

/** Step 2: send queued takes, one image upload per take submission. */
async function submitTakes(deps: BrollDeps, limit = 3): Promise<void> {
  const due = await db.select({ take: characterBrollTakes, rec: brollRecommendations }).from(characterBrollTakes).innerJoin(brollRecommendations, eq(brollRecommendations.id, characterBrollTakes.recommendationId))
    .where(and(eq(characterBrollTakes.status, 'queued'), eq(brollRecommendations.identityStatus, 'ready'))).orderBy(asc(characterBrollTakes.id)).limit(limit);
  for (const { take, rec } of due) {
    const claimed = await db.update(characterBrollTakes).set({ status: 'submitting', claimedAt: deps.now(), attempts: take.attempts + 1, updatedAt: deps.now() }).where(and(eq(characterBrollTakes.id, take.id), eq(characterBrollTakes.status, 'queued'))).returning({ id: characterBrollTakes.id });
    if (!claimed.length) continue;
    const set = (v: Partial<typeof characterBrollTakes.$inferInsert>) => db.update(characterBrollTakes).set({ updatedAt: deps.now(), claimedAt: null, ...v }).where(and(eq(characterBrollTakes.id, take.id), eq(characterBrollTakes.status, 'submitting')));
    const tmp = path.join(os.tmpdir(), `broll-ref-${take.id}-${deps.now()}.png`);
    try {
      const [project] = await db.select().from(videoProjects).where(eq(videoProjects.id, rec.videoProjectId)).limit(1);
      if (!project || isDeletedProject(project)) { await set({ status: 'failed', errorMessage: 'The project was deleted.' }); continue; }
      fs.writeFileSync(tmp, await getStorage().download('uploads', rec.identityImagePath!));
      const ref = await deps.provider.uploadReferenceImage({ imagePath: tmp, contentType: 'image/png', email: process.env.GOOGLE_FLOW_EMAIL! });
      const action = (rec.details as { action?: string } | null)?.action;
      const r = await deps.provider.submitGeneration({ prompt: withStillCamera(`${action || 'The person continues the action shown in the reference image'}. Keep the person, clothing, setting and framing of the reference image. No speech, no on-screen text.`), model: take.model ?? flowModel(), referenceImageMediaId: ref.mediaGenerationId, duration: take.durationSeconds, aspectRatio: 'portrait', resolution: '720p', correlationId: `broll-${take.id}-a${take.attempts + 1}` } as never);
      await set({ status: 'pending', jobId: r.jobId, nextPollAt: deps.now() + 30_000 });
    } catch (err) {
      if (err instanceof RateLimitError) await set({ status: 'queued', attempts: take.attempts });
      else if (err instanceof SubmissionOutcomeUnknownError) await set({ status: 'submit_unknown', errorMessage: (err as Error).message.slice(0, 300) });
      else await set({ status: take.attempts + 1 >= MAX_BROLL_ATTEMPTS ? 'failed' : 'queued', errorMessage: (err as Error).message.slice(0, 300) });
    } finally { fs.rmSync(tmp, { force: true }); }
  }
}

/** Step 3: follow accepted takes; the first finished one fills an empty place. */
async function pollTakes(deps: BrollDeps): Promise<void> {
  const due = await db.select().from(characterBrollTakes).where(and(eq(characterBrollTakes.status, 'pending'), sql`coalesce(${characterBrollTakes.nextPollAt}, 0) <= ${deps.now()}`)).limit(6);
  for (const take of due) {
    const lease = await db.update(characterBrollTakes).set({ nextPollAt: deps.now() + 60_000 }).where(and(eq(characterBrollTakes.id, take.id), sql`coalesce(${characterBrollTakes.nextPollAt}, 0) <= ${deps.now()}`)).returning({ id: characterBrollTakes.id });
    if (!lease.length) continue;
    const set = (v: Partial<typeof characterBrollTakes.$inferInsert>) => db.update(characterBrollTakes).set({ updatedAt: deps.now(), ...v }).where(and(eq(characterBrollTakes.id, take.id), eq(characterBrollTakes.status, 'pending')));
    try {
      const r = await deps.provider.pollJob(take.jobId!);
      if (r.status === 'failed') { await set(take.attempts >= MAX_BROLL_ATTEMPTS ? { status: 'failed', errorMessage: r.errorMessage?.slice(0, 300) ?? 'The provider reported a failure.' } : { status: 'queued', jobId: null }); continue; }
      if (r.status !== 'completed' || !r.videoUrl) { if (deps.now() - take.createdAt > 45 * 60_000) await set({ status: 'failed', errorMessage: 'The video was not ready after 45 minutes.' }); continue; }
      const dl = await deps.provider.downloadVideo({ jobId: take.jobId!, signedUrl: r.videoUrl, outputMediaGenerationId: r.outputMediaGenerationId ?? null, jobCompletedAt: deps.now() });
      await set({ status: 'completed', storagePath: await deps.store(dl.tempPath, take.id), errorMessage: null });
    } catch (err) { console.warn(`[broll] take ${take.id}:`, (err as Error).message); }
  }
}

/** Fills empty places with the first finished take, and reports places where every take failed. */
async function settleRecommendations(): Promise<void> {
  const open = await db.select().from(brollRecommendations).where(and(eq(brollRecommendations.kind, 'character'), eq(brollRecommendations.status, 'generating')));
  for (const rec of open) {
    const takes = await db.select().from(characterBrollTakes).where(eq(characterBrollTakes.recommendationId, rec.id)).orderBy(asc(characterBrollTakes.takeNumber));
    const done = takes.find((t) => t.status === 'completed');
    // Made automatically but finished after the first cut had to go without it: it stays an option, and is not slipped into the timeline.
    // A first cut that failed is not a video: the retry should have this in it.
    const [cut] = await db.select({ id: videoCompilations.id }).from(videoCompilations).where(and(eq(videoCompilations.videoProjectId, rec.videoProjectId), ne(videoCompilations.status, 'failed'))).limit(1);
    if (done && cut && (rec.details as { auto?: boolean } | null)?.auto) {
      await db.update(brollRecommendations).set({ status: 'ready', note: 'Finished after the first video was made.', updatedAt: Date.now() }).where(eq(brollRecommendations.id, rec.id));
    } else if (done && !rec.selectedTakeId) {
      const [item] = await db.select({ by: characterBrollItems.createdBy }).from(characterBrollItems).where(eq(characterBrollItems.id, rec.characterItemId!)).limit(1);
      await selectCharacterTake(rec.videoProjectId, item.by, done.id);
    } else if (takes.length && takes.every((t) => ['failed', 'submit_unknown'].includes(t.status))) await giveUp(rec.id, rec.videoProjectId, takes[0].errorMessage ?? 'Every take failed.');
  }
}

export async function runCharacterTakePass(deps: BrollDeps): Promise<void> {
  // A request cut off by a restart may have been accepted: it is not sent again.
  await db.update(characterBrollTakes).set({ status: 'submit_unknown', errorMessage: 'The worker stopped while this was being sent.', updatedAt: deps.now() })
    .where(and(inArray(characterBrollTakes.status, ['submitting']), sql`coalesce(${characterBrollTakes.claimedAt}, 0) < ${deps.now() - 5 * 60_000}`));
  // An image request cut off by a restart may have been charged: it is not sent again, and nothing keeps waiting for it.
  const stuck = await db.update(brollRecommendations).set({ identityStatus: 'failed', updatedAt: deps.now() })
    .where(and(eq(brollRecommendations.identityStatus, 'working'), sql`${brollRecommendations.updatedAt} < ${deps.now() - IDENTITY_STUCK_MS}`)).returning({ id: brollRecommendations.id, projectId: brollRecommendations.videoProjectId });
  for (const r of stuck) await giveUp(r.id, r.projectId, 'The worker stopped while the character image was being made.');
  await makeIdentityImages(deps);
  if (deps.replacer) await submitTakes(deps);
  await pollTakes(deps);
  await settleRecommendations();
}

export const defaultBrollDeps = (provider: BrollDeps['provider']): BrollDeps => ({
  replacer: getIdentityReplacer(), provider, now: () => Date.now(),
  store: async (tmp, takeId) => { const key = `broll-v1/take-${takeId}.mp4`; await getStorage().put('videos', key, fs.readFileSync(tmp), { contentType: 'video/mp4' }); fs.rmSync(tmp, { force: true }); return key; },
});
