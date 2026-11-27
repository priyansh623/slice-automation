import { NextRequest, NextResponse } from 'next/server';
import { and, asc, desc, eq, gt, inArray, isNull, isNotNull } from 'drizzle-orm';
import { db } from '@/db';
import { generationUpscales, promptGenerationTasks, screenPromptVersions, videoCompilations, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { deriveProduction, publicError } from '@/lib/production-state';
import { analysisOutdated } from '@/services/script-analysis';
import { finalUpscaleEnabled } from '@/services/upscale-jobs';
import { getStorage } from '@/lib/object-store';
import { currentSelectionKey } from '@/services/compilation-snapshot';

/**
 * The structured state the two screens need, in one narrow read (no signed links, no provider internals): the project's product-facing state for
 * Screen 1 (project creation + Scene 1 review) and Screen 2 (production + review), each scene's state, upscale progress, the compilation, and whether the
 * script analysis is outdated with the scenes it affects. See lib/production-state.ts for the mapping from internal job states.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const guard = await requireProject(projectId);
  if (guard instanceof NextResponse) return guard;
  const p = guard.project;

  const scenes = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
  const ids = scenes.map((s) => s.id);
  const [gens, prompts, tasks, compiles] = await Promise.all([
    ids.length ? db.select({ id: videoGenerations.id, screenId: videoGenerations.videoScreenId, status: videoGenerations.status, durationSeconds: videoGenerations.durationSeconds, batchId: videoGenerations.batchId, error: videoGenerations.errorMessage, createdAt: videoGenerations.createdAt }).from(videoGenerations).where(inArray(videoGenerations.videoScreenId, ids)) : Promise.resolve([]),
    ids.length ? db.select({ screenId: screenPromptVersions.videoScreenId, id: screenPromptVersions.id, version: screenPromptVersions.version, text: screenPromptVersions.promptText }).from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, ids)).orderBy(desc(screenPromptVersions.version)) : Promise.resolve([]),
    db.select({ screenId: promptGenerationTasks.videoScreenId, type: promptGenerationTasks.taskType, status: promptGenerationTasks.status }).from(promptGenerationTasks).where(eq(promptGenerationTasks.videoProjectId, projectId)),
    db.select().from(videoCompilations).where(and(eq(videoCompilations.videoProjectId, projectId), isNull(videoCompilations.staleAt))).orderBy(desc(videoCompilations.id)).limit(1),
  ]);
  const genIds = gens.map((g) => g.id);
  const ups = genIds.length ? await db.select({ generationId: generationUpscales.videoGenerationId, status: generationUpscales.status, error: generationUpscales.errorMessage }).from(generationUpscales).where(inArray(generationUpscales.videoGenerationId, genIds)) : [];
  const hasPrompt = new Set(prompts.map((x) => x.screenId));
  const taskOf = new Map<number, string>();
  for (const t of tasks) if (t.screenId != null && t.type !== 'extract_brief' && t.type !== 'analyze_script' && (!taskOf.has(t.screenId) || t.status === 'pending' || t.status === 'processing')) taskOf.set(t.screenId, t.status);
  const analysisJob = tasks.filter((t) => t.type === 'analyze_script').map((t) => t.status).sort((a, b) => Number(b === 'pending' || b === 'processing') - Number(a === 'pending' || a === 'processing'))[0] ?? null;
  const c = compiles[0];
  const staleRows = await db.select({ id: videoCompilations.id }).from(videoCompilations).where(and(eq(videoCompilations.videoProjectId, projectId), isNotNull(videoCompilations.staleAt)));
  const selectionKey = await currentSelectionKey(projectId);
  const doneGens = gens.filter((g) => g.status === 'completed');
  const paths = doneGens.length ? await db.select({ id: videoGenerations.id, path: videoGenerations.videoStoragePath, promptVersionId: videoGenerations.promptVersionId }).from(videoGenerations).where(inArray(videoGenerations.id, doneGens.map((g) => g.id))) : [];
  const signed = paths.some((x) => x.path) ? await getStorage().signedReadUrls('videos', paths.filter((x) => x.path).map((x) => x.path as string), 6 * 3600).catch(() => new Map<string, string>()) : new Map<string, string>();
  const pathOf = new Map(paths.map((x) => [x.id, x]));
  const promptOf = new Map<number, { id: number; version: number; text: string }>();
  for (const x of prompts) if (!promptOf.has(x.screenId)) promptOf.set(x.screenId, { id: x.id, version: x.version, text: x.text });
  const state = deriveProduction({
    productionStartedAt: p.productionStartedAt, approvedAll: !!p.approvedAllAt, analysisJob,
    scenes: scenes.map((s) => ({ id: s.id, number: s.screenNumber, position: s.position, approvedGenerationId: s.approvedGenerationId, hasPrompt: hasPrompt.has(s.id), promptTask: taskOf.get(s.id) ?? null })),
    gens, upscales: ups, compile: c ? { id: c.id, status: c.status, version: c.version, error: c.errorMessage, sourceResolution: c.sourceResolution, method: c.method } : null, finalUpscale: finalUpscaleEnabled(),
  });
  // Script analysis: outdated when the script changed since it was made. The scenes it affects are the ones whose words no longer match the analysis.
  const outdated = analysisOutdated(p);
  const analysis = (p.analysis as { scenes?: Array<{ screenNumber: number; dialogue: string }> } | null)?.scenes ?? [];
  const affected = outdated ? scenes.filter((s) => { const a = analysis.find((x) => x.screenNumber === s.screenNumber); return !a || a.dialogue.trim() !== s.dialogue.trim(); }).map((s) => ({ sceneId: s.id, sceneNumber: s.screenNumber, approved: !!s.approvedGenerationId, generations: gens.filter((g) => g.screenId === s.id).length })) : [];
  const refreshJob = tasks.some((t) => t.type === 'reanalyse_script' && (t.status === 'pending' || t.status === 'processing'));
  return NextResponse.json({
    projectId, name: p.name, aspectRatio: '9:16', generationResolution: '720p', deliveryResolution: finalUpscaleEnabled() ? '1080p' : '720p',
    ...state,
    scenes: state.scenes.map((sc) => {
      const scene = scenes.find((x) => x.id === sc.sceneId)!;
      const mine = gens.filter((g) => g.screenId === sc.sceneId).sort((a, b) => b.id - a.id);
      const mediaOf = (id: number) => { const x = pathOf.get(id); return x?.path ? signed.get(x.path) ?? null : null; };
      return {
        ...sc, approvedAt: scene.approvedAt, prompt: promptOf.get(sc.sceneId) ?? null,
        approvedMediaUrl: sc.approvedGenerationId ? mediaOf(sc.approvedGenerationId) : null,
        generations: mine.map((g) => ({ generationId: g.id, status: g.status === 'completed' ? 'ready' : g.status === 'failed' ? 'failed' : g.status === 'submit_unknown' ? 'needs_confirmation' : g.status === 'queued' ? 'queued' : 'generating', durationSeconds: g.durationSeconds, batchId: g.batchId, promptVersionId: pathOf.get(g.id)?.promptVersionId ?? null, approved: g.id === sc.approvedGenerationId, mediaUrl: g.status === 'completed' ? mediaOf(g.id) : null, error: g.status === 'failed' || g.status === 'submit_unknown' ? publicError(g.error) : null, createdAt: g.createdAt })),
      };
    }),
    productionStarted: !!p.productionStartedAt,
    selection: { key: selectionKey, staleCompilations: staleRows.length },       // key = the project's current approved selection (null while any scene is unapproved)
    analysis: { outdated, refreshing: refreshJob, affectedScenes: affected, job: analysisJob },
    error: publicError(c?.status === 'failed' ? c.errorMessage : null),
  });
}
