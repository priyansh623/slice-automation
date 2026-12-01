import { NextRequest, NextResponse } from 'next/server';
import { requireUser, requireProject } from '@/lib/api-auth';
import { deleteScene, SceneError } from '@/services/scene-management';
import { db } from '@/db';
import { videoScreens } from '@/db/schema.pg';
import { and, eq } from 'drizzle-orm';

// Edit a scene's dialogue and/or duration before it has been approved.
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; n: string }> },
): Promise<NextResponse> {
  const authResult = await requireUser();
  if (authResult instanceof NextResponse) return authResult;

  const { id, n } = await params;
  const projectId = parseInt(id, 10);
  const screenNumber = parseInt(n, 10);
  if (isNaN(projectId) || isNaN(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const projectResult = await requireProject(projectId);
  if (projectResult instanceof NextResponse) return projectResult;

  const body = (await req.json().catch(() => ({}))) as { screenId?: unknown; dialogue?: unknown; durationSeconds?: unknown };
  const screenId = typeof body.screenId === 'number' ? body.screenId : NaN;
  if (isNaN(screenId)) return NextResponse.json({ error: 'screenId is required' }, { status: 400 });

  const patch: { dialogue?: string; durationSeconds?: number; updatedAt: number } = { updatedAt: Date.now() };

  if (typeof body.dialogue === 'string') {
    const dialogue = body.dialogue.trim();
    if (!dialogue) return NextResponse.json({ error: 'Dialogue cannot be empty.' }, { status: 400 });
    if (dialogue.length > 2000) return NextResponse.json({ error: 'Dialogue is too long (max 2000 characters).' }, { status: 400 });
    patch.dialogue = dialogue;
  }

  if (body.durationSeconds !== undefined) {
    const d = typeof body.durationSeconds === 'number' ? body.durationSeconds : NaN;
    if (isNaN(d) || d < 3 || d > 15 || !Number.isInteger(d)) return NextResponse.json({ error: 'Duration must be a whole number between 3 and 15.' }, { status: 400 });
    patch.durationSeconds = d;
  }

  if (!patch.dialogue && patch.durationSeconds === undefined) return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });

  const [updated] = await db.update(videoScreens)
    .set(patch)
    .where(and(eq(videoScreens.id, screenId), eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber)))
    .returning({ id: videoScreens.id });

  if (!updated) return NextResponse.json({ error: 'Scene not found.' }, { status: 404 });
  return NextResponse.json({ ok: true });
}

// Takes the scene out of the sequence and renumbers the rest. The scene's prompts, videos and stored files are kept
// (nothing is deleted from storage); it just no longer appears or compiles. The scene is identified by `screenId`
// as well as its number, so a page showing out-of-date numbers can never delete the wrong scene.
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; n: string }> },
): Promise<NextResponse> {
  const authResult = await requireUser();
  if (authResult instanceof NextResponse) return authResult;

  const { id, n } = await params;
  const projectId = parseInt(id, 10);
  const screenNumber = parseInt(n, 10);
  if (isNaN(projectId) || isNaN(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const projectResult = await requireProject(projectId);
  if (projectResult instanceof NextResponse) return projectResult;

  const screenId = parseInt(req.nextUrl.searchParams.get('screenId') ?? '', 10);
  if (isNaN(screenId)) return NextResponse.json({ error: 'screenId is required' }, { status: 400 });

  try {
    const result = await deleteScene(projectId, screenId, screenNumber);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SceneError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    throw err;
  }
}
