/** The Projects list shows where a V1 project really is, and leaves earlier-workflow projects as they were. In-memory Postgres. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const USER = '00000000-0000-0000-0000-000000000001';
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: USER, email: 'a@b.test' } } }) } }) }));
vi.mock('@/lib/owner-emails', () => ({ ownerEmails: async () => new Map() }));
vi.mock('@/lib/object-store', () => ({ getStorage: () => ({ signedReadUrls: async () => new Map() }) }));
vi.mock('@/lib/object-store/registry', () => ({ locate: async () => new Map() }));

import { GET } from '@/app/api/v1/video-projects/route';

let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });

async function project(name: string, workflow: string | null, o: { started?: boolean; take?: string; chosen?: number; video?: string; approved?: boolean }) {
  const now = Date.now();
  const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name, originalScript: 'x', baseImagePath: 'x.png', workflow, breakdownApprovedAt: now, productionStartedAt: o.started ? now : null, createdAt: now, updatedAt: now } as never).returning();
  for (const n of [1, 2, 3]) {
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: n, position: n, dialogue: 'x', createdAt: now, updatedAt: now }).returning();
    if (!o.take) continue;
    const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'x', source: 'initial', createdAt: now }).returning();
    const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: o.take, createdAt: now, updatedAt: now } as never).returning();
    if (n <= (o.chosen ?? 0)) await db.update(schema.videoScreens).set({ selectedGenerationId: g.id }).where(eq(schema.videoScreens.id, s.id));
  }
  if (o.video) await db.insert(schema.videoCompilations).values({ videoProjectId: p.id, userId: USER, kind: 'first_cut', status: o.video, version: 1, approvedAt: o.approved ? now : null, createdAt: now, updatedAt: now } as never);
}
const list = async (filter = 'all') => {
  const body = (await (await GET(new NextRequest(`http://localhost/api/v1/video-projects?pageSize=50&filter=${filter}`))).json()) as { projects: Array<{ name: string; v1?: { status: string; readyScenes: number }; totalSceneCount: number }>; counts: Record<string, number> };
  return { totals: body.projects.map((p) => p.totalSceneCount), counts: body.counts, rows: Object.fromEntries(body.projects.map((p) => [p.name, p.v1 ? `${p.v1.status}:${p.v1.readyScenes}` : 'earlier'])) };
};

describe('the Projects list', () => {
  it('gives each V1 stage its own status and scene count, and filters by it', async () => {
    await project('generating', 'v1', { take: 'processing' });
    await project('choose', 'v1', { take: 'completed' });
    await project('producing', 'v1', { started: true, take: 'processing', chosen: 1 });
    await project('stuck', 'v1', { started: true, take: 'failed', chosen: 1 });
    await project('review', 'v1', { started: true, take: 'completed', chosen: 3, video: 'completed' });
    await project('done', 'v1', { started: true, take: 'completed', chosen: 3, video: 'completed', approved: true });
    await project('old', null, { take: 'completed' });
    const all = await list();
    expect(all.rows).toEqual({ generating: 'generating_scene1:0', choose: 'scene1_review:0', producing: 'in_production:1', stuck: 'attention:1', review: 'video_review:3', done: 'exported:3', old: 'earlier' });
    expect(all.totals).toEqual([3, 3, 3, 3, 3, 3, 3]);                       // every project has three scenes of its own
    expect(Object.keys((await list('needs-attention')).rows).sort()).toEqual(['choose', 'review', 'stuck']);
    expect(Object.keys((await list('in-production')).rows).sort()).toEqual(['generating', 'old', 'producing']);
    expect(all.counts).toMatchObject({ all: 7, 'needs-attention': 3, 'in-production': 3, compiled: 2 });
    await db.update(schema.videoCompilations).set({ staleAt: Date.now() });
    const changed = await list('compiled');
    expect(changed.rows).toEqual({ review: 'video_review:3', done: 'export_outdated:3' });
    expect(Object.keys((await list('needs-attention')).rows).sort()).toEqual(['choose', 'done', 'review', 'stuck']);
  });
});
