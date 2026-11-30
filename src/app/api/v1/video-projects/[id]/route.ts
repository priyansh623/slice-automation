import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { isDeletedProject, softDeleteProject } from '@/lib/project-deletion';
import { videoProjects, videoScreens, screenPromptVersions, videoGenerations, promptGenerationTasks } from '@/db/schema.pg';
import { getStorage } from '@/lib/object-store';
import { locate } from '@/lib/object-store/registry';
import { createClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/api-auth';
import { and, desc, eq, gt, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { incompleteScenes } from '@/services/scene-management';
import { analysisOutdated } from '@/services/script-analysis';

// A read that has not answered in a minute will not answer: fail (the page offers Retry) instead of hanging to the platform's 300 s limit.
export const maxDuration = 60;

// A read that has not answered in a minute will not answer: fail (the page offers Retry) instead of hanging to the platform's 300 s limit.
export const maxDuration = 60;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id } = await params;
  const projectId = parseInt(id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

  // ?view=nav is the Scenes screen's read: the project's name and every scene with its status, and nothing else (no script, no brief, no picture link).
  const nav = new URL(req.url).searchParams.get('view') === 'nav';
  const [projectRows, allScreens, [deletedRow]] = await Promise.all([
    nav
      ? db.select({ id: videoProjects.id, name: videoProjects.name, archivedAt: videoProjects.archivedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1)
      : db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1),
    nav
      ? db.select({ id: videoScreens.id, screenNumber: videoScreens.screenNumber, dialogue: videoScreens.dialogue, position: videoScreens.position, approvedGenerationId: videoScreens.approvedGenerationId, durationSeconds: videoScreens.durationSeconds })
          .from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0)))
      : db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))),
    // Only a COUNT of deleted scenes (so the screen can say "Deleted scenes (n)"); their list is read when that section is opened.
    db.select({ n: sql<number>`count(*)::int` }).from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), lt(videoScreens.screenNumber, 1))),
  ]);

  const project = projectRows[0];
  if (!project || isDeletedProject(project)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const screens = allScreens.sort((a, b) => a.position - b.position);
  const screenIds = screens.map((s) => s.id);
  // DB-backed signed URL cache: skip Storage call when the cached URL is still fresh.
  // An image on R2 never uses the cache (signing there is local, and a cached URL may still point at the Supabase copy).
  const ONE_HOUR_MS = 3_600_000;
  const URL_TTL_S = 24 * 3600; // 24-hour TTL; refresh 1 h before expiry
  const nowMs = Date.now();
  let baseImagePreviewUrl: string | null = null;
  if (!nav) {
    const full = project as typeof videoProjects.$inferSelect;
    const onR2 = (await locate('uploads', [full.baseImagePath])).get(full.baseImagePath) === 'r2';
    if (
      !onR2 &&
      full.baseImageSignedUrl &&
      full.baseImageSignedUrlExpiresAt &&
      full.baseImageSignedUrlExpiresAt >= nowMs + ONE_HOUR_MS
    ) {
      baseImagePreviewUrl = full.baseImageSignedUrl;
    } else {
      const signed = await Promise.race([
        getStorage().signedReadUrl('uploads', full.baseImagePath, URL_TTL_S),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
      ]).catch(() => null);
      if (signed) {
        baseImagePreviewUrl = signed;
        if (!onR2) {
          const expiresAt = nowMs + URL_TTL_S * 1000;
          try {
            await db.update(videoProjects)
              .set({ baseImageSignedUrl: baseImagePreviewUrl, baseImageSignedUrlExpiresAt: expiresAt })
              .where(eq(videoProjects.id, projectId));
          } catch (err) {
            console.warn(`[video-projects/${projectId}] signed URL cache write failed:`, err);
          }
        }
      } else if (
        !onR2 &&
        full.baseImageSignedUrl &&
        full.baseImageSignedUrlExpiresAt &&
        full.baseImageSignedUrlExpiresAt > nowMs
      ) {
        // Signing failed but the existing URL has not yet expired — serve it rather than returning null.
        baseImagePreviewUrl = full.baseImageSignedUrl;
      }
    }
  }

  // Fetch only the columns needed by the breakdown view; avoid pulling every generation column.
  // One row per scene, not one per version / generation: the screen only needs "has a prompt", the latest generation and the latest completed one.
  type GenRow = { id: number; videoScreenId: number; status: string; videoStoragePath: string | null; updatedAt: number };
  const genCols = { id: videoGenerations.id, videoScreenId: videoGenerations.videoScreenId, status: videoGenerations.status, videoStoragePath: videoGenerations.videoStoragePath, updatedAt: videoGenerations.updatedAt };
  const [promptRows, latestGens, completedGens, promptTaskRows, incomplete] = await Promise.all([
    screenIds.length > 0
      ? db.selectDistinct({ videoScreenId: screenPromptVersions.videoScreenId }).from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, screenIds))
      : Promise.resolve([] as { videoScreenId: number }[]),
    screenIds.length > 0
      ? db.selectDistinctOn([videoGenerations.videoScreenId], genCols).from(videoGenerations).where(inArray(videoGenerations.videoScreenId, screenIds)).orderBy(videoGenerations.videoScreenId, desc(videoGenerations.updatedAt), desc(videoGenerations.id))
      : Promise.resolve([] as GenRow[]),
    screenIds.length > 0
      ? db.selectDistinctOn([videoGenerations.videoScreenId], { id: videoGenerations.id, videoScreenId: videoGenerations.videoScreenId, videoStoragePath: videoGenerations.videoStoragePath })
          .from(videoGenerations).where(and(inArray(videoGenerations.videoScreenId, screenIds), eq(videoGenerations.status, 'completed'), isNotNull(videoGenerations.videoStoragePath))).orderBy(videoGenerations.videoScreenId, desc(videoGenerations.updatedAt), desc(videoGenerations.id))
      : Promise.resolve([] as { id: number; videoScreenId: number; videoStoragePath: string | null }[]),
    screenIds.length > 0
      ? db.select({ videoScreenId: promptGenerationTasks.videoScreenId, status: promptGenerationTasks.status })
          .from(promptGenerationTasks)
          .where(inArray(promptGenerationTasks.videoScreenId, screenIds))
      : Promise.resolve([] as { videoScreenId: number | null; status: string }[]),
    // Scenes whose prompt is not finished (being written, interrupted, or failed), with the text saved for a retry.
    incompleteScenes(projectId),
  ]);

  const promptPresence = new Map<number, boolean>();
  for (const r of promptRows) promptPresence.set(r.videoScreenId, true);

  // Active prompt task status per screen (pending/processing = in progress, completed/failed = done)
  const promptTaskByScreen = new Map<number, string>();
  for (const t of promptTaskRows) {
    if (t.videoScreenId === null) continue;
    const existing = promptTaskByScreen.get(t.videoScreenId);
    // Prefer active over terminal states
    const isActive = t.status === 'pending' || t.status === 'processing';
    if (!existing || isActive) promptTaskByScreen.set(t.videoScreenId, t.status);
  }

  type GenSummary = { id: number; status: string; videoStoragePath: string | null; updatedAt: number };
  const latestGenByScreen = new Map<number, GenSummary>(latestGens.map((g) => [g.videoScreenId, { id: g.id, status: g.status, videoStoragePath: g.videoStoragePath ?? null, updatedAt: g.updatedAt }]));
  const latestCompletedGenByScreen = new Map<number, { id: number; videoStoragePath: string }>(completedGens.map((g) => [g.videoScreenId, { id: g.id, videoStoragePath: g.videoStoragePath as string }]));

  const enrichedScreens = screens.map((s) => ({
    ...s,
    hasPrompt: promptPresence.get(s.id) ?? false,
    latestGen: latestGenByScreen.get(s.id) ?? null,
    latestCompletedGen: latestCompletedGenByScreen.get(s.id) ?? null,
    promptTaskStatus: promptTaskByScreen.get(s.id) ?? null,
    creationState: incomplete.get(s.id)?.state ?? null,
    creationBrief: incomplete.get(s.id)?.brief ?? null,
  }));

  return NextResponse.json({
    ...project,
    ...(nav ? {} : { baseImagePreviewUrl }),
    deletedSceneCount: deletedRow?.n ?? 0,
    ...(nav ? {} : { analysisOutdated: analysisOutdated(project as typeof videoProjects.$inferSelect) }),
    screens: enrichedScreens,
  });
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const projectId = parseInt(id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

  const authResult = await requireUser();
  if (authResult instanceof NextResponse) return authResult;

  // One transaction, nothing destroyed (see lib/project-deletion.ts). If any step fails the project is exactly as it was.
  try {
    if (!(await softDeleteProject(projectId))) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (err) {
    console.error(`[video-projects/${projectId}] delete failed, nothing was changed:`, err);
    return NextResponse.json({ error: 'The project could not be deleted. Nothing was changed; please try again.' }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
