import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { approveCut, CutError } from '@/services/first-cut';

/** Final approval of one video (V1 flow). The export is that exact file: download it from compilations/[exportId]/download, as often as needed. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string; cid: string }> }): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const { id, cid } = await params;
  const projectId = parseInt(id, 10); const compilationId = parseInt(cid, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(compilationId)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  try { return NextResponse.json(await approveCut(projectId, compilationId, auth.user.id), { status: 202 }); }
  catch (err) { if (err instanceof CutError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status }); throw err; }
}
