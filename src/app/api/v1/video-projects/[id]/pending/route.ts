import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { approvePending, listPending, PendingError, removePending, stageRegeneration, type Approved } from '@/services/pending-changes';

async function guard(params: Promise<{ id: string }>) {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  return { projectId };
}
const failed = (err: unknown) => { if (err instanceof PendingError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status }); throw err; };

/** Scene regenerations waiting for approval (V1 flow). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  return NextResponse.json({ changes: await listPending(g.projectId) });
}

/** { stage: { screenId, durationSeconds } } holds one (free); { remove: screenId } drops it; { approve: [...] } queues exactly what was shown (paid). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  const body = (await req.json().catch(() => ({}))) as { stage?: { screenId?: number; durationSeconds?: number }; remove?: unknown; approve?: Approved[] };
  try {
    if (Array.isArray(body.approve)) return NextResponse.json(await approvePending(g.projectId, body.approve), { status: 202 });
    if (body.stage && Number.isInteger(body.stage.screenId)) await stageRegeneration(g.projectId, body.stage.screenId!, body.stage.durationSeconds!);
    else if (Number.isInteger(body.remove)) await removePending(g.projectId, body.remove as number);
    else return NextResponse.json({ error: 'stage, remove or approve required' }, { status: 400 });
    return NextResponse.json({ changes: await listPending(g.projectId) });
  } catch (err) { return failed(err); }
}
