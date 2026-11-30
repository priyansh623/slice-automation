// A four-scene test project from real takes already on this machine, with library and character B-roll, for the real worker to edit. No paid request.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db';
import * as t from '../src/db/schema.pg';
import { getStorage } from '../src/lib/object-store';
import { applyRecommendation } from '../src/services/broll-v1';

const L1 = 'I started using this card last month and honestly it changed how I pay.';
const L2 = 'Now I just tap, and I can see every rupee I spend.';
const takes = { clipped: ['screen-1/1795813947794-gen-1.mp4', 4], long: ['screen-1/1795813944919-gen-3.mp4', 8], mid: ['screen-1/1795813961782-gen-2.mp4', 6], two: ['screen-2/1795814076196-gen-4.mp4', 4] } as const;

async function finish(projectId: number, _userId: string, ids: number[]) {
  const now = Date.now();
  // The character video made in the earlier validation, placed on scene 4.
  const [old] = await db.select().from(t.videoOverlays).where(and(eq(t.videoOverlays.videoProjectId, 1), eq(t.videoOverlays.kind, 'character')));
  const [item] = await db.select().from(t.characterBrollItems).where(eq(t.characterBrollItems.id, old.characterItemId!));
  await getStorage().download('videos', old.assetStoragePath!);
  const { id: _i, ...itemCopy } = item;
  const [mine] = await db.insert(t.characterBrollItems).values({ ...itemCopy, videoProjectId: projectId, idempotencyKey: null, providerRequestId: null }).returning();
  const { id: _o, ...overlayCopy } = old;
  await db.insert(t.videoOverlays).values({ ...overlayCopy, videoProjectId: projectId, anchorScreenId: ids[3], startOffsetMs: 1500, durationMs: 1500, characterItemId: mine.id, placementSource: 'auto', createdAt: now, updatedAt: now });
  await db.update(t.videoProjects).set({ productionStartedAt: Date.now() }).where(eq(t.videoProjects.id, projectId));
  console.log('PROJECT', projectId);
  process.exit(0);
}

async function main() {
  const now = Date.now();
  const [half] = await db.select().from(t.videoProjects).where(eq(t.videoProjects.name, 'Editor test (4 scenes, run 2)'));
  if (half) { const screens = await db.select().from(t.videoScreens).where(eq(t.videoScreens.videoProjectId, half.id)); await finish(half.id, half.userId, screens.sort((x, y) => x.position - y.position).map((x) => x.id)); }
  const [src] = await db.select().from(t.videoProjects).where(eq(t.videoProjects.id, 1));
  for (const [file] of Object.values(takes)) await getStorage().download('videos', file);   // uploaded by the first run
  const [p] = await db.insert(t.videoProjects).values({ userId: src.userId, name: 'Editor test (4 scenes, run 2)', baseImagePath: src.baseImagePath, originalScript: [L1, L2, L1, L2].join(' '), workflow: 'v1', skillVersion: 'v4', breakdownApprovedAt: now, createdAt: now, updatedAt: now } as never).returning();
  const scenes: Array<[string, Array<keyof typeof takes>]> = [[L1, ['clipped', 'long']], [L2, ['two']], [L1, ['mid']], [L2, ['two']]];
  const ids: number[] = [];
  for (const [i, [line, use]] of scenes.entries()) {
    const [s] = await db.insert(t.videoScreens).values({ videoProjectId: p.id, screenNumber: i + 1, dialogue: line, position: i + 1, durationSeconds: takes[use[use.length - 1]][1], createdAt: now, updatedAt: now }).returning();
    const [pv] = await db.insert(t.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'test', source: 'claude', createdAt: now }).returning();
    let chosen = 0;
    for (const k of use) { const [g] = await db.insert(t.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: 'completed', videoStoragePath: takes[k][0], durationSeconds: takes[k][1], params: { durationSeconds: takes[k][1] }, createdAt: now, updatedAt: now } as never).returning(); chosen = g.id; }
    await db.update(t.videoScreens).set({ selectedGenerationId: chosen, ...(i === 0 ? { approvedGenerationId: chosen, approvedAt: now } : {}) }).where(eq(t.videoScreens.id, s.id));
    ids.push(s.id);
  }
  const picks = [[1, 38, 'this card', 800, 1500, 1000], [2, 69, 'just tap', 200, 1600, 2000], [3, 90, 'this card', 800, 1500, 1500], [3, 55, 'how I pay', 3000, 1200, 500]] as const;
  for (const [scene, clip, phrase, startMs, durationMs, sourceStartMs] of picks) console.log(clip, (await applyRecommendation(p.id, src.userId, { sceneNumber: scene, kind: 'generic', assetId: clip, startMs, durationMs, details: { source: 'skill', dialoguePhrase: phrase, sourceStartMs } })).status);
  await finish(p.id, src.userId, ids);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
