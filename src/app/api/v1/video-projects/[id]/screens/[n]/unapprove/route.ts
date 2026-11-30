import { NextRequest, NextResponse } from 'next/server';
import { isDeletedProject } from '@/lib/project-deletion';
import { db } from '@/db';
import { videoProjects, videoScreens } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { and, eq } from 'drizzle-orm';
import { invalidateSceneApproval } from '@/services/scene-management';

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; n: string }> },
): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id, n } = await params;
  const projectId = parseInt(id, 10);
  const screenNumber = parseInt(n, 10);
  if (isNaN(projectId) || isNaN(screenNumber)) {
    return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  }

  const projectRows = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const project = projectRows[0];
  if (!project || isDeletedProject(project)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const screenRows = await db
    .select()
    .from(videoScreens)
    .where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber)))
    .limit(1);
  const screen = screenRows[0];
  if (!screen) return NextResponse.json({ error: 'Screen not found' }, { status: 404 });
  if (!screen.approvedGenerationId) {
    return NextResponse.json({ error: 'Screen is not approved' }, { status: 400 });
  }

  // Withdraws THIS scene's selection only (other scenes keep theirs). The project returns to review and its unsent 1080p upscale of this clip is cancelled.
  await invalidateSceneApproval([screen.id]);

  return NextResponse.json({ success: true });
}
