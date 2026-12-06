import { NextRequest, NextResponse } from 'next/server';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db';
import { videoGenerations, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { getStorage } from '@/lib/object-store';
import { zip } from '@/lib/zip';

export const maxDuration = 300;

/** Every scene's chosen take as its own file, as it was generated (nothing cut, no B-roll), for editing elsewhere. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid project' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;

  const scenes = await db.select({ number: videoScreens.screenNumber, path: videoGenerations.videoStoragePath }).from(videoScreens)
    .leftJoin(videoGenerations, and(eq(videoGenerations.id, sql`coalesce(${videoScreens.selectedGenerationId}, ${videoScreens.approvedGenerationId})`), eq(videoGenerations.status, 'completed')))
    .where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position), asc(videoScreens.id));
  if (!scenes.length || scenes.some((s) => !s.path)) return NextResponse.json({ error: 'Some scenes do not have a finished video yet.' }, { status: 409 });

  const files = zip(scenes.map((s) => ({ name: `Scene ${String(s.number).padStart(2, '0')}.mp4`, read: () => getStorage().download('videos', s.path!) })));
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try { const { done, value } = await files.next(); if (done) c.close(); else c.enqueue(value); }
      catch (err) { console.error('[scenes download]', (err as Error).message); c.error(err); }
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="scenes-${projectId}.zip"` } });
}
