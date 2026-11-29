import { NextRequest, NextResponse } from 'next/server';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { brollRecommendations, characterBrollTakes, studioAssets } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { getStorage } from '@/lib/object-store';
import { applyRecommendation, moreTakes, selectCharacterTake } from '@/services/broll-v1';

async function guard(params: Promise<{ id: string }>) {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  return { projectId, userId: auth.user.id };
}

/** The project's B-roll recommendations and their takes (V1 flow). Media links are asked for separately. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  // ?take=ID answers with a link to play that one take.
  const wanted = parseInt(new URL(req.url).searchParams.get('take') ?? '', 10);
  if (Number.isInteger(wanted)) {
    const [row] = await db.select({ path: characterBrollTakes.storagePath }).from(characterBrollTakes).innerJoin(brollRecommendations, eq(brollRecommendations.id, characterBrollTakes.recommendationId))
      .where(and(eq(characterBrollTakes.id, wanted), eq(brollRecommendations.videoProjectId, g.projectId))).limit(1);
    if (!row?.path) return NextResponse.json({ error: 'Take not found' }, { status: 404 });
    return NextResponse.json({ url: await getStorage().signedReadUrl('videos', row.path, 3600) });
  }
  const recs = await db.select().from(brollRecommendations).where(eq(brollRecommendations.videoProjectId, g.projectId)).orderBy(asc(brollRecommendations.id));
  const takes = recs.length ? await db.select().from(characterBrollTakes).where(inArray(characterBrollTakes.recommendationId, recs.map((r) => r.id))).orderBy(asc(characterBrollTakes.takeNumber)) : [];
  // Suggested character B-roll: pictures of the proposed scene image and its alternatives, to choose from.
  const suggested = recs.filter((r) => r.status === 'suggested');
  const proposed = new Map(suggested.map((r) => [r.id, [Number(r.assetRef), ...((r.details as { alternativeAssetIds?: number[] } | null)?.alternativeAssetIds ?? [])]]));
  const wantedIds = [...new Set([...proposed.values()].flat())];
  const assets = wantedIds.length ? await db.select({ id: studioAssets.id, key: studioAssets.thumbKey }).from(studioAssets).where(inArray(studioAssets.id, wantedIds)) : [];
  const thumbs = new Map(await Promise.all(assets.map(async (a) => [a.id, a.key ? await getStorage().signedReadUrl('uploads', a.key, 3600) : null] as const)));
  const images = (id: number) => (proposed.get(id) ?? []).filter((a) => thumbs.has(a)).map((a) => ({ id: a, thumbUrl: thumbs.get(a) ?? null }));
  return NextResponse.json({ characterAvailable: process.env.IDENTITY_PROVIDER === 'useapi-nano-banana-pro', recommendations: recs.map((r) => ({ id: r.id, sceneId: r.videoScreenId, kind: r.kind, status: r.status, note: r.note, selectedTakeId: r.selectedTakeId, startMs: r.startOffsetMs, durationMs: r.durationMs, reason: (r.details as { reason?: string } | null)?.reason ?? null, images: images(r.id), takes: takes.filter((t) => t.recommendationId === r.id).map((t) => ({ id: t.id, number: t.takeNumber, status: t.status, durationSeconds: t.durationSeconds })) })) });
}

/** { select: takeId } puts that take on the timeline; { more: recommendationId } asks for three more. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await guard(params); if (g instanceof NextResponse) return g;
  const body = (await req.json().catch(() => ({}))) as { select?: unknown; more?: unknown; create?: { sceneNumber?: number; assetId?: number; startMs?: number; durationMs?: number; action?: string; takes?: number } };
  try {
    if (Number.isInteger(body.select)) {
      // A person choosing a take: it replaces another option in the same spot.
      const chosen = await selectCharacterTake(g.projectId, g.userId, body.select as number, { replaceSameSpot: true });
      if (!chosen.overlayId) return NextResponse.json({ error: 'There is no free space where this take was made to go. Remove the clip there first.' }, { status: 409 });
      return NextResponse.json(chosen);
    }
    // A person adding character B-roll: the same record a skill recommendation makes (reference image as template).
    const c = body.create;
    if (c && Number.isInteger(c.sceneNumber) && Number.isInteger(c.assetId)) {
      return NextResponse.json(await applyRecommendation(g.projectId, g.userId, { kind: 'character', sceneNumber: c.sceneNumber!, assetId: c.assetId!, startMs: c.startMs ?? 0, durationMs: c.durationMs ?? 4000, action: c.action }, c.takes), { status: 202 });
    }
    if (Number.isInteger(body.more)) return NextResponse.json(await moreTakes(g.projectId, body.more as number), { status: 202 });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status) return NextResponse.json({ error: (err as Error).message }, { status });
    throw err;
  }
  return NextResponse.json({ error: 'select or more required' }, { status: 400 });
}
