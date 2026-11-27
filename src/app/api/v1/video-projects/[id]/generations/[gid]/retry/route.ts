import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { videoGenerations, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { QueueError, retryUnknownGeneration } from '@/services/video-jobs';

// A person's decision to generate again after a failed or unconfirmed submission. For an unconfirmed one it needs { confirmDuplicate: true }, because the
// first request may have been accepted and be charged. It queues a NEW generation (the old row stays as history). Returns at once.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; gid: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const { id, gid } = await params;
  const projectId = parseInt(id, 10); const generationId = parseInt(gid, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(generationId)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  // the generation must belong to THIS project (ownership of the data, not just the id)
  const [row] = await db.select({ projectId: videoScreens.videoProjectId }).from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).where(eq(videoGenerations.id, generationId)).limit(1);
  if (!row || row.projectId !== projectId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { confirmDuplicate?: boolean };
  try { return NextResponse.json({ ...(await retryUnknownGeneration(generationId, body.confirmDuplicate === true)), status: 'queued' }, { status: 202 }); }
  catch (err) { if (err instanceof QueueError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status }); throw err; }
}
