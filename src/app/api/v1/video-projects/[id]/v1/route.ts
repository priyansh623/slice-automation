import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { characterImageUrl, generateAffected, retryTask, v1State } from '@/services/v1-view';

async function guard(params: Promise<{ id: string }>) {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  if (project.project.workflow !== 'v1') return NextResponse.json({ error: 'This project uses the earlier workflow.', code: 'wrong_workflow' }, { status: 409 });
  return { projectId };
}

/** The V1 screens' state: project, scenes and videos. No media links. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  // ?image=1 answers with a link to the project's character reference only.
  if (new URL(req.url).searchParams.get('image')) return NextResponse.json({ url: await characterImageUrl(g.projectId) });
  return NextResponse.json(await v1State(g.projectId));
}

/** { generateScenes: [screenId] } confirms paid takes after a script change; { retryTask: key } runs a failed background task again. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  const body = (await req.json().catch(() => ({}))) as { generateScenes?: unknown; retryTask?: unknown };
  if (Array.isArray(body.generateScenes)) return NextResponse.json(await generateAffected(g.projectId, body.generateScenes.filter((x): x is number => Number.isInteger(x))), { status: 202 });
  if (typeof body.retryTask === 'string') return NextResponse.json(await retryTask(g.projectId, body.retryTask), { status: 202 });
  return NextResponse.json({ error: 'generateScenes or retryTask required' }, { status: 400 });
}
