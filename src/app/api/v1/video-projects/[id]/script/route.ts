import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { queueScriptChange } from '@/services/script-change';

/** Saves a changed script (V1 flow) and queues the update of the affected scene prompts. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  const body = (await req.json().catch(() => ({}))) as { script?: unknown };
  if (typeof body.script !== 'string' || !body.script.trim()) return NextResponse.json({ error: 'script required' }, { status: 400 });
  const r = await queueScriptChange(projectId, body.script);
  if (r.reason === 'locked') return NextResponse.json({ error: 'The script cannot be changed after Scene 1 is approved. Edit the scene prompts instead.', code: 'script_locked' }, { status: 409 });
  if (r.reason === 'wrong_workflow' || r.reason === 'running') return NextResponse.json({ error: r.reason === 'running' ? 'The last change is still being applied.' : 'This project uses the earlier workflow.' }, { status: 409 });
  return NextResponse.json(r, { status: r.queued ? 202 : 200 });
}
