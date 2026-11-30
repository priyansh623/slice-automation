import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db';
import { videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { CutError, selectTake } from '@/services/first-cut';

/** Chooses which finished take of a scene is in the video (V1 flow). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; n: string }> }): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const { id, n } = await params;
  const projectId = parseInt(id, 10); const screenNumber = parseInt(n, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  const body = (await req.json().catch(() => ({}))) as { generationId?: unknown };
  if (!Number.isInteger(body.generationId)) return NextResponse.json({ error: 'generationId required' }, { status: 400 });
  const [screen] = await db.select({ id: videoScreens.id }).from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber))).limit(1);
  if (!screen) return NextResponse.json({ error: 'Screen not found' }, { status: 404 });
  try { return NextResponse.json(await selectTake(projectId, screen.id, body.generationId as number)); }
  catch (err) { if (err instanceof CutError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status }); throw err; }
}
