import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { videoProjects, videoScreens, videoGenerations, screenPromptVersions } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { and, eq } from 'drizzle-orm';
import { submitVideoGeneration } from '@/services/video-workflow';
import { QueueError } from '@/services/video-jobs';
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

  const body = (await req.json()) as { promptVersionId: number; creatorFeedback?: string; durationOverride?: number };
  if (!body.promptVersionId) {
    return NextResponse.json({ error: 'promptVersionId required' }, { status: 400 });
  }

  // Stale-prompt guard: reject if the prompt version was created before the last dialogue change
  const pvRows = await db
    .select()
    .from(screenPromptVersions)
    .where(eq(screenPromptVersions.id, body.promptVersionId))
    .limit(1);
  const pv = pvRows[0];
  if (!pv) return NextResponse.json({ error: 'Prompt version not found' }, { status: 404 });
  if (pv.isStale) {
    return NextResponse.json(
      { error: 'Prompt version is stale — the scene dialogue has changed since this prompt was written. Regenerate the prompt before submitting.' },
      { status: 422 },
    );
  }

  // QUEUE ONLY. The request never talks to the video provider and never waits for a download: it records the job and answers at once with its ids
  // (202). The worker submits it, follows it and stores the video, so closing the page or refreshing changes nothing. See services/video-jobs.ts.
  let result: { generationId: number; deduped?: boolean };
  try {
    result = await submitVideoGeneration(projectId, screen.id, body.promptVersionId, body.durationOverride);
  } catch (err) {
    if (err instanceof QueueError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[generate] Could not queue the generation:', msg);
    return NextResponse.json({ error: `Video generation could not be queued: ${msg.slice(0, 300)}` }, { status: 500 });
  }

  // Regenerating NEVER touches the scene's approval: the approved clip stays selected (and upscaled, and in the final video) until a person explicitly
  // approves the new candidate, or a different one. A failed regeneration therefore costs nothing. See approveScene (services/production-pipeline.ts).

  if (body.creatorFeedback && !result.deduped) {
    await db
      .update(videoGenerations)
      .set({ creatorFeedback: body.creatorFeedback, updatedAt: Date.now() })
      .where(eq(videoGenerations.id, result.generationId));
  }

  return NextResponse.json({ generationId: result.generationId, status: 'queued', deduped: result.deduped === true }, { status: result.deduped ? 200 : 202 });
}
