import { NextRequest, NextResponse, after } from 'next/server';
import { db } from '@/db';
import { adminSettings, videoProjects, videoScreens, videoCompilations } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { getStorage } from '@/lib/object-store';
import { locate } from '@/lib/object-store/registry';
import { and, desc, eq, ilike, sql, type SQL } from 'drizzle-orm';
import { ensureThumbnail, thumbnailKeyFor } from '@/lib/project-thumbnail';
import { queueScriptAnalysis } from '@/services/script-analysis';
import { v1ReadyScenes, v1Status, V1_IN_PRODUCTION, V1_NEEDS_ATTENTION } from '@/lib/v1/project-list';
import { notDeleted } from '@/lib/project-deletion';
import { ownerEmails } from '@/lib/owner-emails';

// A read that has not answered in a minute will not answer: fail (the page offers Retry) instead of hanging to the platform's 300 s limit.
export const maxDuration = 60;

const PROJECTS_PAGE_SIZE = 10;
type ProjectFilter = 'all' | 'needs-attention' | 'in-production' | 'compiled';

// The Projects list: ONE page at a time, newest first, searched and filtered by the database. It returns only what a project card shows (no scripts,
// no prompt versions, no generations). Ordering is (created_at DESC, id DESC) so a page never repeats or skips a project between requests.
export async function GET(req: NextRequest): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const url = new URL(req.url);
  const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const pageSize = Math.min(50, Math.max(1, parseInt(url.searchParams.get('pageSize') ?? String(PROJECTS_PAGE_SIZE), 10) || PROJECTS_PAGE_SIZE));
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
  const filterParam = url.searchParams.get('filter') ?? 'all';
  const filter: ProjectFilter = (['all', 'needs-attention', 'in-production', 'compiled'] as const).includes(filterParam as ProjectFilter) ? (filterParam as ProjectFilter) : 'all';

  // Counts of scenes come from the same database read (the unique (project, screen number) index serves them); nothing is loaded per project in code.
  // The condition is its own fragment on purpose: columns written directly into a selected expression lose their table name ("video_project_id" = "id").
  const ownScenes = sql`${videoScreens.videoProjectId} = ${videoProjects.id} and ${videoScreens.screenNumber} > 0`;
  const totalScenes = sql<number>`(select count(*)::int from ${videoScreens} where ${ownScenes})`;
  const approvedScenes = sql<number>`(select count(*)::int from ${videoScreens} where ${ownScenes} and ${sql`${videoScreens.approvedGenerationId} is not null`})`;
  const approved = sql`${videoProjects.breakdownApprovedAt} is not null`;
  const readyToCompile = sql`(${approved} and ${totalScenes} > 0 and ${approvedScenes} = ${totalScenes})`;
  // V1 projects have their own states (lib/v1/project-list.ts); the earlier rules apply to every other project.
  const isV1 = sql`${videoProjects.workflow} is not distinct from 'v1'`;
  const oneOf = (list: string[]) => sql`${v1Status} in (${sql.join(list.map((x) => sql`${x}`), sql`, `)})`;
  const needsAttention = sql`(case when ${isV1} then ${oneOf(V1_NEEDS_ATTENTION)} else (not ${approved} or ${readyToCompile}) end)`;
  const inProduction = sql`(case when ${isV1} then ${oneOf(V1_IN_PRODUCTION)} else (${approved} and not ${readyToCompile}) end)`;
  const earlierCompiled = sql`exists (select 1 from ${videoCompilations} where ${videoCompilations.videoProjectId} = ${videoProjects.id} and ${videoCompilations.status} = 'completed' and ${videoCompilations.staleAt} is null)`;
  const compiled = sql`(case when ${isV1} then ${oneOf(['exported', 'export_outdated', 'video_review'])} else ${earlierCompiled} end)`;

  // Name search only (case-insensitive, `%` and `_` in what was typed are matched literally).
  const nameMatch: SQL | undefined = q ? ilike(videoProjects.name, `%${q.replace(/[\\%_]/g, '\\$&')}%`) : undefined;
  const byFilter: SQL | undefined = filter === 'needs-attention' ? needsAttention : filter === 'in-production' ? inProduction : filter === 'compiled' ? compiled : undefined;
  const where = and(notDeleted(), nameMatch, byFilter);

  const [countResult, rows] = await Promise.all([
    db.select({
      all: sql<number>`count(*)::int`,
      needs: sql<number>`(count(*) filter (where ${needsAttention}))::int`,
      prod: sql<number>`(count(*) filter (where ${inProduction}))::int`,
      comp: sql<number>`(count(*) filter (where ${compiled}))::int`,
    }).from(videoProjects).where(and(notDeleted(), nameMatch)),
    db.select({
      id: videoProjects.id, userId: videoProjects.userId, name: videoProjects.name, createdAt: videoProjects.createdAt, breakdownApprovedAt: videoProjects.breakdownApprovedAt,
      baseImagePath: videoProjects.baseImagePath, baseImageSignedUrl: videoProjects.baseImageSignedUrl, baseImageSignedUrlExpiresAt: videoProjects.baseImageSignedUrlExpiresAt,
      totalScenes, approvedScenes,
      workflow: videoProjects.workflow, v1Status, v1ReadyScenes,
    }).from(videoProjects).where(where).orderBy(desc(videoProjects.createdAt), desc(videoProjects.id)).limit(pageSize).offset((page - 1) * pageSize),
  ]);
  const countRow = countResult[0];
  const counts = { all: countRow?.all ?? 0, 'needs-attention': countRow?.needs ?? 0, 'in-production': countRow?.prod ?? 0, compiled: countRow?.comp ?? 0 };
  const total = counts[filter];

  // DB-backed signed URL cache: only call Storage for projects whose cached URL has expired.
  // Projects whose image is on R2 never use the cache: signing there is a local computation, and a cached URL could
  // still point at the old Supabase copy.
  const storage = getStorage();

  // The tab shows each image at about 34x50 px, so it asks for the small thumbnail made when the project was created
  // (see project-thumbnail.ts). Signing is batched and only returns URLs for thumbnails that exist. Projects without
  // one (made before thumbnails, or a failed generation) fall back to the original below, exactly as before.
  const THUMB_TTL_S = 24 * 3600;
  const ONE_HOUR_MS = 3_600_000;
  const URL_TTL_S = 24 * 3600;
  const now = Date.now();
  const thumbKeyById = new Map<number, string>();
  for (const p of rows) { const k = thumbnailKeyFor(p.baseImagePath); if (k) thumbKeyById.set(p.id, k); }

  const [thumbUrls, emails] = await Promise.all([
    storage.signedReadUrls('uploads', [...thumbKeyById.values()], THUMB_TTL_S).catch((err) => {
      console.warn('[video-projects] thumbnail signing failed, using the original images:', (err as Error).message.slice(0, 120));
      return new Map<string, string>();
    }),
    ownerEmails(rows.map((p) => p.userId), user),
  ]);
  const thumbUrlById = new Map<number, string>();
  for (const [id, key] of thumbKeyById) { const u = thumbUrls.get(key); if (u) thumbUrlById.set(id, u); }
  const needOriginal = rows.filter((p) => !thumbUrlById.has(p.id));

  const locations = await locate('uploads', needOriginal.map((p) => p.baseImagePath).filter(Boolean));
  const onR2 = new Set(needOriginal.filter((p) => locations.get(p.baseImagePath) === 'r2').map((p) => p.id));

  const needsRefresh = needOriginal.filter(
    (p) => onR2.has(p.id) || !p.baseImageSignedUrlExpiresAt || p.baseImageSignedUrlExpiresAt < now + ONE_HOUR_MS,
  );
  const refreshPaths = needsRefresh.map((p) => p.baseImagePath).filter(Boolean) as string[];
  const refreshedUrlMap = new Map<string, string>();

  if (refreshPaths.length > 0) {
    // An image that cannot be signed is only a missing picture. It must never cost the person their project list.
    const freshUrls = await storage.signedReadUrls('uploads', refreshPaths, URL_TTL_S).catch((err) => {
      console.warn('[video-projects] image signing failed, listing projects without those images:', (err as Error).message.slice(0, 120));
      return new Map<string, string>();
    });
    const expiresAt = now + URL_TTL_S * 1000;
    const writeResults = await Promise.allSettled(
      [...freshUrls.entries()].map(([path, url]) => {
        refreshedUrlMap.set(path, url);
        const proj = needsRefresh.find((p) => p.baseImagePath === path);
        if (!proj || onR2.has(proj.id)) return Promise.resolve();
        return db.update(videoProjects)
          .set({ baseImageSignedUrl: url, baseImageSignedUrlExpiresAt: expiresAt })
          .where(eq(videoProjects.id, proj.id));
      }),
    );
    for (const r of writeResults) {
      if (r.status === 'rejected') {
        console.warn('[video-projects] signed URL cache write failed:', r.reason);
      }
    }
  }

  const signedUrlById = new Map<number, string | null>(
    needOriginal.map((p) => {
      if (!onR2.has(p.id) && p.baseImageSignedUrl && p.baseImageSignedUrlExpiresAt && p.baseImageSignedUrlExpiresAt >= now + ONE_HOUR_MS) {
        return [p.id, p.baseImageSignedUrl];
      }
      const refreshed = refreshedUrlMap.get(p.baseImagePath) ?? null;
      if (refreshed) return [p.id, refreshed];
      // Signing failed: serve existing URL if it has not actually expired yet (still within safety buffer).
      if (!onR2.has(p.id) && p.baseImageSignedUrl && p.baseImageSignedUrlExpiresAt && p.baseImageSignedUrlExpiresAt > now) {
        return [p.id, p.baseImageSignedUrl];
      }
      return [p.id, null];
    }),
  );

  return NextResponse.json({
    projects: rows.map((p) => ({
      id: p.id, name: p.name, createdAt: p.createdAt, breakdownApprovedAt: p.breakdownApprovedAt,
      approvedSceneCount: p.approvedScenes, totalSceneCount: p.totalScenes,
      ...(p.workflow === 'v1' ? { v1: { status: p.v1Status, readyScenes: p.v1ReadyScenes } } : {}),
      ownerEmail: emails.get(p.userId) ?? null,
      baseImagePreviewUrl: thumbUrlById.get(p.id) ?? signedUrlById.get(p.id) ?? null,
      baseImageIsThumbnail: thumbUrlById.has(p.id),
    })),
    page, pageSize, total, hasMore: page * pageSize < total, counts,
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const startedAt = Date.now();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: { name: string; originalScript: string; baseImagePath: string; skillVersion?: string; creatorDescription?: string; workflow?: string };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.name || !body.originalScript) {
    return NextResponse.json({ error: 'name and originalScript are required' }, { status: 400 });
  }
  if (!body.baseImagePath) {
    return NextResponse.json({ error: 'baseImagePath is required' }, { status: 400 });
  }

  try {
    const settingsRows = await db.select().from(adminSettings).where(eq(adminSettings.id, 1)).limit(1);
    const scene1HookSnapshot = settingsRows[0]?.scene1HookInstruction ?? null;

    const now = Date.now();
    const inserted = await db
      .insert(videoProjects)
      .values({
        userId: user.id,
        name: body.name,
        baseImagePath: body.baseImagePath,
        originalScript: body.originalScript,
        skillVersion: body.skillVersion ?? 'v3',
        creatorDescription: body.creatorDescription?.trim() || null,
        scene1HookSnapshot,
        workflow: body.workflow === 'v1' ? 'v1' : null,   // only the New flow tab asks for it; everything else keeps the earlier workflow
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    // Make the thumbnail once, right after the project exists, without making the creator wait for it. It only reads the
    // original and writes a separate object; if it fails the project is unaffected and the tab uses the original.
    const makeThumb = () => ensureThumbnail(getStorage(), body.baseImagePath).then((r) => {
      if (r.status === 'created') console.log(`[thumbnail] ${body.baseImagePath}: ${r.originalBytes} -> ${r.bytes} bytes`);
    });
    try { after(makeThumb); } catch { void makeThumb(); } // outside a request (tests, scripts) there is no after()

    // The script breakdown starts now, as a queued job (the worker runs it); the creator goes straight to Breakdown, which shows its progress. A failure to
    // queue it never fails project creation: Breakdown queues it itself when it finds none.
    try { await queueScriptAnalysis(inserted[0].id); } catch (err) { console.warn('[POST /api/v1/video-projects] could not queue the breakdown:', (err as Error).message); }

    console.log(JSON.stringify({ metric: 'project_create', ms: Date.now() - startedAt, projectId: inserted[0].id }));
    return NextResponse.json(inserted[0], { status: 201 });
  } catch (err) {
    console.error('[POST /api/v1/video-projects]', err);
    return NextResponse.json({ error: 'Failed to create project' }, { status: 500 });
  }
}
