import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { queueScriptAnalysis } from '@/services/script-analysis';

// Queues the script breakdown for a project that has not had one (for example a project made before the breakdown started at creation). It returns at
// once; the worker runs it. A breakdown that is queued, running or done is never queued again, so calling this more than once is harmless.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  return NextResponse.json(await queueScriptAnalysis(projectId));
}
