import { NextRequest, NextResponse } from 'next/server';
import { isDeletedProject } from '@/lib/project-deletion';
import { queueScene1 } from '@/services/scene-production';
import { db } from '@/db';
import { videoProjects } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { eq } from 'drizzle-orm';

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id } = await params;
  const projectId = parseInt(id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

  const projectRows = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const project = projectRows[0];
  if (!project || isDeletedProject(project)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const now = Date.now();
  await db
    .update(videoProjects)
    .set({ breakdownApprovedAt: now, updatedAt: now })
    .where(eq(videoProjects.id, projectId));

  // V1: Scene 1's prompt and its three takes start now, in the background (a repeat queues nothing).
  if (project.workflow === 'v1') await queueScene1(projectId);

  return NextResponse.json({ breakdownApprovedAt: now });
}
