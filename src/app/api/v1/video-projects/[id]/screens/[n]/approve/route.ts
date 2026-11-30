import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { videoProjects, videoScreens } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { and, eq } from 'drizzle-orm';
import { approveScene, evaluateApprovalGate, startProductionOnce } from '@/services/production-pipeline';
import { isVideoProjectDeleted } from '@/lib/project-deletion';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; n: string }> },
): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id, n } = await params;
  const projectId = parseInt(id, 10);
  const screenNumber = parseInt(n, 10);
  if (isNaN(projectId) || isNaN(screenNumber)) {
    return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  }

  // A deleted project answers like one that never existed: nothing can be read from it or queued for it.
  if (await isVideoProjectDeleted(projectId)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const projectRows = await db.select().from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  const project = projectRows[0];
  if (!project) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const screenRows = await db
    .select()
    .from(videoScreens)
    .where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber)))
    .limit(1);
  const screen = screenRows[0];
  if (!screen) return NextResponse.json({ error: 'Screen not found' }, { status: 404 });

  const body = (await req.json()) as { generationId: number };
  if (!body.generationId) {
    return NextResponse.json({ error: 'generationId required' }, { status: 400 });
  }

  // THE approval transition (services/production-pipeline.ts). Order matters and each step is idempotent:
  //  1. approveScene: atomically records THIS generation as the scene's approved one (replacing a previous choice withdraws it and returns the project to review).
  //  2. Scene 1 only: startProductionOnce starts the remaining scenes' prompts and 720p videos, exactly once per project. It never starts an upscale.
  //  3. evaluateApprovalGate: only when EVERY active scene is explicitly approved does the project open the gate and queue the 1080p upscales (one per approved clip).
  const approved = await approveScene(projectId, screen.id, body.generationId);
  if (!approved.ok) return NextResponse.json({ error: approved.error }, { status: approved.status });

  let tasksQueued = 0; let productionStarted = false;
  if (screenNumber === 1) {
    const r = await startProductionOnce(projectId, user.id);
    productionStarted = r.started;
    if (r.production) tasksQueued = r.production.promptsQueued + r.production.videosQueued;
  }
  const gate = await evaluateApprovalGate(projectId);

  return NextResponse.json({
    approvedGenerationId: body.generationId, tasksQueued, productionStarted,
    replacedGenerationId: approved.replacedGenerationId,
    gate: { open: gate.open, waitingForSceneNumbers: gate.unapprovedSceneNumbers, upscalesQueued: gate.upscalesQueued },
  });
}
