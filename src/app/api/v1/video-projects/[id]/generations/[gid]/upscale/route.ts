import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { videoGenerations, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { retryUpscale } from '@/services/upscale-jobs';

// A person's retry of a failed or unconfirmed 1080p upscale of a generation (it must be that scene's selected clip; see ensureUpscale). Returns at once.
// For an unconfirmed submission it needs { confirmDuplicate: true }: the first request may have been accepted and charged. Nothing is re-sent otherwise.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; gid: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const { id, gid } = await params;
  const projectId = parseInt(id, 10); const generationId = parseInt(gid, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(generationId)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  const [row] = await db.select({ projectId: videoScreens.videoProjectId }).from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).where(eq(videoGenerations.id, generationId)).limit(1);
  if (!row || row.projectId !== projectId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { confirmDuplicate?: boolean };
  try { const r = await retryUpscale(generationId, body.confirmDuplicate === true); return NextResponse.json({ ...r, status: 'queued' }, { status: r.upscaleId ? 202 : 409 }); }
  catch (err) { const e = err as { message: string; code?: string; status?: number }; return NextResponse.json({ error: e.message, code: e.code }, { status: e.status ?? 500 }); }
}
