/** Timeline swapping is all or nothing, and an uploaded B-roll stays findable in the library. In-memory Postgres, fake storage. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const USER = '00000000-0000-0000-0000-000000000001';
const holder = vi.hoisted(() => ({ db: undefined as unknown, picture: Buffer.alloc(0), stored: [] as Array<[string, number]> }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/api-auth', () => ({ requireUser: async () => ({ user: { id: USER } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: USER } } }) } }) }));
vi.mock('@/lib/broll-probe', () => ({ probeVideo: () => ({ durationSeconds: 5, dims: { width: 1080, height: 1920 } }), isPortrait916: () => true }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({
  headR2: async () => ({ size: 10, contentType: 'video/mp4' }),
  hashFromR2: async () => ({ size: 10, sha256: 'a'.repeat(64) }),
  signedReadUrl: async () => 'https://example.test/clip',
  signedReadUrls: async () => new Map(),
  deleteR2: async () => {},
  download: async () => holder.picture,
  put: async (_b: string, key: string, body: Buffer) => { holder.stored.push([key, body.length]); return { provider: 'supabase' }; },
}), brollWriteProvider: () => undefined }));

import { POST as imageUpload } from '@/app/api/v1/broll/upload/image/route';
import { planningSpans, swapOverlays } from '@/lib/overlays/service';
import { pickerPage } from '@/lib/broll-picker';
import { newBrollKey } from '@/lib/broll-direct-upload';
import { POST as completeUpload } from '@/app/api/v1/broll/upload/complete/route';

let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });

async function project() {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: 'p', originalScript: 'x', baseImagePath: 'x.png', workflow: 'v1', createdAt: now, updatedAt: now } as never).returning();
  const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: 1, position: 1, dialogue: 'x', durationSeconds: 10, createdAt: now, updatedAt: now }).returning();
  return { p, s };
}
async function clip(seconds: number) {
  const now = Date.now();
  const [c] = await db.insert(schema.brollClips).values({ userId: USER, title: `c${seconds}`, storagePath: `k/${now}-${Math.random()}`, durationSeconds: seconds, processingStatus: 'completed', reviewStatus: 'unreviewed', createdAt: now, updatedAt: now } as never).returning();
  return c;
}
const overlay = async (projectId: number, screenId: number, clipId: number, start: number, durationMs: number) => {
  const now = Date.now();
  return (await db.insert(schema.videoOverlays).values({ videoProjectId: projectId, kind: 'generic', track: 0, anchorScreenId: screenId, startOffsetMs: start, durationMs, sourceStartMs: 0, brollClipId: clipId, status: 'ready', assetStoragePath: 'a.mp4', createdBy: USER, createdAt: now, updatedAt: now } as never).returning())[0];
};
const shown = async (projectId: number) => (await db.select().from(schema.videoOverlays).where(eq(schema.videoOverlays.videoProjectId, projectId)).orderBy(schema.videoOverlays.id)).map((o) => [o.brollClipId, o.startOffsetMs, o.durationMs, o.status]);

describe('swapping two B-roll clips', () => {
  it('swaps both, and a repeat of the same request changes nothing', async () => {
    const { p, s } = await project(); const long = await clip(8); const short = await clip(2);
    const a = await overlay(p.id, s.id, long.id, 0, 3000); const b = await overlay(p.id, s.id, short.id, 3000, 2000);
    const request = [{ overlayId: a.id, brollClipId: long.id }, { overlayId: b.id, brollClipId: short.id }] as const;
    await swapOverlays(p.id, ...request);
    const after = [[short.id, 0, 2000, 'preparing'], [long.id, 3000, 2000, 'preparing']];
    expect(await shown(p.id)).toEqual(after);
    await expect(swapOverlays(p.id, ...request)).rejects.toMatchObject({ code: 'changed' });
    expect(await shown(p.id)).toEqual(after);
  });
  it('leaves both as they were when the second change cannot be saved', async () => {
    const { p, s } = await project(); const one = await clip(5); const two = await clip(5);
    const a = await overlay(p.id, s.id, one.id, 0, 3000); const b = await overlay(p.id, s.id, two.id, 3000, 3000);
    const before = await shown(p.id);
    // The database refuses the second write.
    await pg.exec(`CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN IF NEW.id = ${b.id} THEN RAISE EXCEPTION 'save failed'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql; CREATE TRIGGER refuse BEFORE UPDATE ON video_overlays FOR EACH ROW EXECUTE FUNCTION refuse();`);
    await expect(swapOverlays(p.id, { overlayId: a.id, brollClipId: one.id }, { overlayId: b.id, brollClipId: two.id })).rejects.toThrow();
    await pg.exec('DROP TRIGGER refuse ON video_overlays; DROP FUNCTION refuse();');
    expect(await shown(p.id)).toEqual(before);
  });
});

describe('the timeline follows the chosen take', () => {
  it('uses its length even when a newer take exists', async () => {
    const { p, s } = await project(); const now = Date.now();
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'x', source: 'initial', createdAt: now }).returning();
    const take = async (seconds: number) => (await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: 'completed', durationSeconds: seconds, createdAt: now, updatedAt: now } as never).returning())[0];
    const chosen = await take(6); await take(8);
    await db.update(schema.videoScreens).set({ selectedGenerationId: chosen.id }).where(eq(schema.videoScreens.id, s.id));
    expect((await planningSpans(db as unknown as Parameters<typeof planningSpans>[0], p.id)).spans[0].durationMs).toBe(6000);
  });
});

describe('a custom B-roll upload', () => {
  const complete = (body: object) => completeUpload(new NextRequest('http://localhost/api/v1/broll/upload/complete', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));
  it('is saved with its category and found in the library later', async () => {
    const { p } = await project(); const now = Date.now();
    const [category] = await db.insert(schema.brollCategories).values({ name: 'Lifestyle', slug: 'lifestyle', createdAt: now, updatedAt: now }).returning();
    const res = await complete({ title: 'My desk', storagePath: newBrollKey(USER, 'mp4'), categoryIds: [category.id], sha256: 'a'.repeat(64) });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const page = await pickerPage(p.id, { page: 1, pageSize: 60, q: '', categoryId: null, screenId: null });
    expect(page.clips.map((c) => c.id)).toContain(id);
  });
});

describe('a picture as custom B-roll', () => {
  it('becomes a stored 5 second clip in the library, once', async () => {
    const { p } = await project(); const now = Date.now();
    const [category] = await db.insert(schema.brollCategories).values({ name: 'Pictures', slug: 'pictures', createdAt: now, updatedAt: now }).returning();
    // A 1x1 PNG.
    holder.picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const send = (path: string) => imageUpload(new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify({ path, title: 'Desk photo', categoryId: category.id }), headers: { 'content-type': 'application/json' } }));
    const path = `${USER}/11111111-1111-4111-8111-111111111111.png`;
    const first = await send(path); expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: number };
    expect((await send(path)).status).toBe(200);
    expect(holder.stored).toHaveLength(1);
    expect(holder.stored[0][1]).toBeGreaterThan(500);
    expect((await pickerPage(p.id, { page: 1, pageSize: 60, q: '', categoryId: category.id, screenId: null })).clips.map((c) => c.id)).toEqual([id]);
    expect((await send('someone-else/11111111-1111-4111-8111-111111111111.png')).status).toBe(403);
  }, 60_000);
});
