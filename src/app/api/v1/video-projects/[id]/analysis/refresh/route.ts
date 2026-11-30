import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { queueScriptReanalysis } from '@/services/script-analysis';

// The explicit, safe workflow after a project-wide script change: queues a NEW analysis that is stored beside the existing scenes. It deletes and
// overwrites nothing (scenes, prompts, generations, approvals and files stay); GET /production reports `analysis.affectedScenes`. Returns at once.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  return NextResponse.json(await queueScriptReanalysis(projectId), { status: 202 });
}
