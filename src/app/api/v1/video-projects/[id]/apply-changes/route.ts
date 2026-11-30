import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { applyChanges, CutError } from '@/services/first-cut';

/** Queues one updated video from the current selections (V1 flow). Answers at once; a repeat returns the same job. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  try { const r = await applyChanges(projectId); return NextResponse.json(r, { status: r.created || r.waiting ? 202 : 200 }); }
  catch (err) { if (err instanceof CutError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status }); throw err; }
}
