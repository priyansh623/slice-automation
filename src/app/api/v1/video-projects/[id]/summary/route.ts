import { NextRequest, NextResponse } from 'next/server';
import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from '@/db';
import { videoProjects, videoScreens } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';
import { isVideoProjectDeleted } from '@/lib/project-deletion';

// A narrow read for screens that only need the project's name and its scenes' identity and approval (Compile, Review, B-roll header): two
// small queries, no signed URLs, no generations, no prompt versions. The full project route is for screens that show generation state.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  // A deleted project answers like one that never existed: nothing can be read from it or queued for it.
  if (await isVideoProjectDeleted(projectId)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const [[project], scenes] = await Promise.all([
    db.select({ id: videoProjects.id, name: videoProjects.name }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1),
    db.select({ id: videoScreens.id, screenNumber: videoScreens.screenNumber, position: videoScreens.position, dialogue: videoScreens.dialogue, durationSeconds: videoScreens.durationSeconds, approvedGenerationId: videoScreens.approvedGenerationId })
      .from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position)),
  ]);
  if (!project) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ id: project.id, name: project.name, sceneCount: scenes.length, screens: scenes });
}
