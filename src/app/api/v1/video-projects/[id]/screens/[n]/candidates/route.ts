import { NextRequest, NextResponse } from 'next/server';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { generationBatches, generationUpscales, screenPromptVersions, videoGenerations, videoScreens } from '@/db/schema.pg';
import { getStorage } from '@/lib/object-store';
import { isActiveStatus } from '@/lib/generation-status';
import { publicError } from '@/lib/production-state';
import { requireProject, requireUser } from '@/lib/api-auth';
import { planCandidateDurations } from '@/lib/video/candidates';
import { QueueError, queueCandidateBatch } from '@/services/video-jobs';

// Queues a candidate batch for a scene: several generations of the SAME prompt version and master image that differ only in duration. Returns at once
// with the batch and generation ids; the worker does the rest. Body: { promptVersionId, durations?: number[], recommendedSeconds?: number }.
// Without `durations`, the (provisional) planner derives them from `recommendedSeconds` (default: the scene's own duration).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; n: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const { id, n } = await params;
  const projectId = parseInt(id, 10); const screenNumber = parseInt(n, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  const [screen] = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber))).limit(1);
  if (!screen) return NextResponse.json({ error: 'Screen not found' }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { promptVersionId?: unknown; durations?: unknown; recommendedSeconds?: unknown };
  if (!Number.isInteger(body.promptVersionId)) return NextResponse.json({ error: 'promptVersionId required' }, { status: 400 });
  let durations: number[];
  if (Array.isArray(body.durations)) {
    if (!body.durations.every((d) => Number.isInteger(d))) return NextResponse.json({ error: 'durations must be whole numbers of seconds' }, { status: 400 });
    durations = body.durations as number[];
  } else {
    const rec = Number.isInteger(body.recommendedSeconds) ? (body.recommendedSeconds as number) : screen.durationSeconds;
    if (rec == null) return NextResponse.json({ error: 'No recommended duration is known for this scene: pass durations or recommendedSeconds.' }, { status: 422 });
    durations = planCandidateDurations(rec);
  }
  try {
    const r = await queueCandidateBatch({ screenId: screen.id, promptVersionId: body.promptVersionId as number, durations, userId: auth.user.id, recommendedSeconds: Number.isInteger(body.recommendedSeconds) ? (body.recommendedSeconds as number) : undefined });
    return NextResponse.json({ ...r, status: 'queued' }, { status: r.deduped ? 200 : 202 });
  } catch (err) {
    if (err instanceof QueueError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    throw err;
  }
}

const CANDIDATE_URL_TTL_S = 6 * 3600;
const productStatus = (s: string): 'queued' | 'generating' | 'ready' | 'failed' | 'needs_confirmation' => (s === 'completed' ? 'ready' : s === 'failed' ? 'failed' : s === 'submit_unknown' ? 'needs_confirmation' : s === 'queued' ? 'queued' : 'generating');

// The candidate review read for a scene (Scene 1 uses it for the candidate review screen): every generation of the scene, newest batch first, with the
// exact prompt each one used, its duration, its product-facing status, the media link of the ones that are ready, and the failure reason of the ones that
// failed. Nothing is hidden or deleted: earlier batches and previous prompt versions are all returned, so the screen can go back to them.
// A candidate's id IS its generation id (one candidate = one generation). Failed candidates are returned (so their reason can be shown) but are flagged
// `comparable: false`: only ready ones take part in the comparison. Links are made for the ready ones only.
/** What the person sees for a clip's 1080p upscale: done if any attempt finished, else the newest attempt (so a retry replaces an old failure). */
function upscaleStatusOf(rows: Array<{ id: number; status: string }>): string | null {
  if (rows.length === 0) return null;
  if (rows.some((u) => u.status === 'completed')) return 'completed';
  return [...rows].sort((a, b) => b.id - a.id)[0].status;
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string; n: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const { id, n } = await params;
  const projectId = parseInt(id, 10); const screenNumber = parseInt(n, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;
  const [screen] = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber))).limit(1);
  if (!screen) return NextResponse.json({ error: 'Screen not found' }, { status: 404 });

  const [gens, versions, batches] = await Promise.all([
    db.select().from(videoGenerations).where(eq(videoGenerations.videoScreenId, screen.id)).orderBy(desc(videoGenerations.id)),
    db.select().from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, screen.id)).orderBy(desc(screenPromptVersions.version)),
    db.select().from(generationBatches).where(eq(generationBatches.videoScreenId, screen.id)).orderBy(desc(generationBatches.id)),
  ]);
  const ups = gens.length ? await db.select({ id: generationUpscales.id, generationId: generationUpscales.videoGenerationId, status: generationUpscales.status }).from(generationUpscales).where(inArray(generationUpscales.videoGenerationId, gens.map((g) => g.id))) : [];
  // A take is shown as it goes into the video: its silence-cut copy when the editor made one.
  const shown = (g: typeof gens[number]) => (g.params as { edit?: { cutPath?: string } } | null)?.edit?.cutPath ?? g.videoStoragePath;
  const keys = gens.filter((g) => g.status === 'completed' && shown(g)).map((g) => shown(g) as string);
  const signed = keys.length ? await getStorage().signedReadUrls('videos', keys, CANDIDATE_URL_TTL_S).catch(() => new Map<string, string>()) : new Map<string, string>();
  const textOf = new Map(versions.map((v) => [v.id, v]));
  const candidates = gens.map((g) => {
    const pv = textOf.get(g.promptVersionId);
    const params = (g.params as { durationSeconds?: number } | null) ?? null;
    return {
      candidateId: g.id, generationId: g.id, batchId: g.batchId, sceneId: screen.id, sceneNumber: screen.screenNumber,
      durationSeconds: params?.durationSeconds ?? g.durationSeconds ?? null,
      promptVersionId: g.promptVersionId, promptVersion: pv?.version ?? null, prompt: pv?.promptText ?? null,
      status: productStatus(g.status), active: isActiveStatus(g.status), comparable: g.status === 'completed',
      mediaUrl: shown(g) ? signed.get(shown(g) as string) ?? null : null,
      resolution: '720p' as const, upscale: upscaleStatusOf(ups.filter((u) => u.generationId === g.id)),
      // The automatic editor's dialogue check of this take, when it has run (words only, not pronunciation).
      dialogueCheck: (g.params as { edit?: { verdict: string; issues: string[] } } | null)?.edit ? { verdict: (g.params as { edit: { verdict: string } }).edit.verdict, issues: (g.params as { edit: { issues: string[] } }).edit.issues } : null,
      approved: screen.approvedGenerationId === g.id, error: g.status === 'failed' || g.status === 'submit_unknown' ? publicError(g.errorMessage) : null,
      createdAt: g.createdAt, finishedAt: g.finishedAt,
    };
  });
  return NextResponse.json({
    sceneId: screen.id, sceneNumber: screen.screenNumber, approvedGenerationId: screen.approvedGenerationId, approvedAt: screen.approvedAt,
    batches: batches.map((b) => ({ batchId: b.id, kind: b.kind, createdAt: b.createdAt, promptVersionId: b.promptVersionId, durations: (b.params as { durations?: number[] } | null)?.durations ?? [], candidateIds: candidates.filter((c) => c.batchId === b.id).map((c) => c.candidateId) })),
    candidates,
    promptVersions: versions.map((v) => ({ promptVersionId: v.id, version: v.version, source: v.source, prompt: v.promptText, createdAt: v.createdAt })),
  });
}
