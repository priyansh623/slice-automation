import { NextRequest, NextResponse } from 'next/server';
import { requireProject, requireUser } from '@/lib/api-auth';
import { generateAllScenes } from '@/services/video-workflow';

// "Generate all": write the prompts of every scene that has none and start each scene's V1 video as soon as its prompt is ready (no approval of the prompt
// needed), in bulk. Safe to press twice, to repeat after a refresh or a dropped connection: what is already running or done is left alone, and a scene
// that cannot start is reported as blocked with the reason. See generateAllScenes (it decides under a lock on the project).
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  const r = await generateAllScenes(projectId, auth.user.id);
  return NextResponse.json({ ...r, enqueued: r.videosQueued, skipped: r.running + r.alreadyHaveVideo });
}
