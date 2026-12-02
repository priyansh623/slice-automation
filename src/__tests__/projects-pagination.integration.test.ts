/** The Projects list is paginated, searched and filtered by the database: real route on an in-memory Postgres built from the real migrations. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: '00000000-0000-4000-8000-00000000000a', email: 'qa@example.test' } } }) } }) }));
vi.mock('@/lib/object-store', async (orig) => ({ ...(await orig<typeof import('@/lib/object-store')>()), getStorage: () => ({ signedReadUrls: async () => new Map(), signedReadUrl: async () => null }) }));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/video-projects/route';

const USER = '00000000-0000-4000-8000-00000000000a';
let pg: PGlite; let db: ReturnType<typeof drizzle<typeof schema>>;
type Page = { projects: Array<{ id: number; name: string; readySceneCount: number; totalSceneCount: number } & Record<string, unknown>>; page: number; pageSize: number; total: number; hasMore: boolean; counts: Record<string, number> };
const list = async (qs = '') => (await (await GET(new NextRequest(`http://localhost/api/v1/video-projects${qs}`))).json()) as Page;

beforeAll(async () => {
  pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db;
  const base = 1_700_000_000_000;
  for (let i = 1; i <= 25; i++) {
    // projects 1-3 share a creation time (a tie), the rest are one second apart
    const at = i <= 3 ? base : base + i * 1000;
    const approvedAt = i % 5 === 0 ? base : null;   // 5,10,15,20,25 have an approved breakdown
    const [p] = await db.insert(schema.videoProjects).values({ userId: USER, name: i === 7 ? '100% Card_Launch' : `Project ${i}`, baseImagePath: 'x.png', originalScript: 'a long script '.repeat(50), breakdownApprovedAt: approvedAt, createdAt: at, updatedAt: at } as never).returning();
    if (approvedAt) {
      // 5: scenes all approved (ready to compile); the others: one approved, one not (in production)
      for (let n = 1; n <= 2; n++) {
        const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: n, dialogue: 'd', position: n, createdAt: at, updatedAt: at } as never).returning();
        const [pv] = await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: 'p', source: 'manual', createdAt: at }).returning();
        const [g] = await db.insert(schema.videoGenerations).values({ videoScreenId: s.id, promptVersionId: pv.id, status: 'completed', videoStoragePath: 'k.mp4', createdAt: at, updatedAt: at } as never).returning();
        if (i === 5 || n === 1) await db.update(schema.videoScreens).set({ approvedGenerationId: g.id }).where((await import('drizzle-orm')).eq(schema.videoScreens.id, s.id));
      }
    }
    if (i === 10) await db.insert(schema.videoCompilations).values({ videoProjectId: p.id, status: 'completed', version: 1, method: 'ffmpeg', overlayCount: 0, outputStoragePath: 'o.mp4', approvedAt: at, createdAt: at, updatedAt: at } as never);
  }
}, 120_000);
afterAll(async () => { await pg.close(); });

describe('Projects list: server-side pagination, search and filters', () => {
  it('returns 10 newest first per page with totals, and no project repeats or is skipped across pages', async () => {
    const p1 = await list('?page=1'), p2 = await list('?page=2'), p3 = await list('?page=3');
    expect([p1.projects.length, p2.projects.length, p3.projects.length]).toEqual([10, 10, 5]);
    expect(p1).toMatchObject({ page: 1, pageSize: 10, total: 25, hasMore: true }); expect(p3.hasMore).toBe(false);
    const ids = [...p1.projects, ...p2.projects, ...p3.projects].map((p) => p.id);
    expect(new Set(ids).size).toBe(25);
    expect(p1.projects[0].name).toBe('Project 25');
    // the three projects created at the same instant keep a stable order (id descending) at the end
    expect(p3.projects.slice(-3).map((p) => p.name)).toEqual(['Project 3', 'Project 2', 'Project 1']);
  });
  it('sends only what a card shows (no script)', async () => {
    const p = (await list()).projects[0];
    expect(Object.keys(p).sort()).toEqual(['baseImageIsThumbnail', 'baseImagePreviewUrl', 'createdAt', 'id', 'name', 'ownerEmail', 'readySceneCount', 'status', 'totalSceneCount']);
  });
  it('searches by name in the database, and treats % and _ literally', async () => {
    expect((await list('?q=project 2')).total).toBe(7);                       // Project 2, 20-25 (case-insensitive)
    const lit = await list(`?q=${encodeURIComponent('100%')}`); expect(lit.projects.map((p) => p.name)).toEqual(['100% Card_Launch']);
    expect((await list(`?q=${encodeURIComponent('Card_')}`)).total).toBe(1);
    expect((await list(`?q=${encodeURIComponent('%')}`)).total).toBe(1);       // a bare % is not a wildcard
  });
  it('filters in the database and reports each filter\'s count (for the current search)', async () => {
    const all = await list();
    // #5,15,20,25 have a finished take and wait for Scene 1 review; #10's video is approved (exported); the 20 others have nothing yet (generating Scene 1)
    expect(all.counts).toEqual({ all: 25, 'needs-attention': 4, 'in-production': 20, compiled: 1 });
    expect((await list('?filter=needs-attention')).projects.map((p) => p.name).sort()).toEqual(['Project 15', 'Project 20', 'Project 25', 'Project 5']);
    expect((await list('?filter=compiled')).projects.map((p) => [p.name, p.status])).toEqual([['Project 10', 'exported']]);
    const prod = await list('?filter=in-production&page=2'); expect(prod.total).toBe(20); expect(prod.projects).toHaveLength(10);
  });
  it('clamps a bad page size and page number', async () => {
    expect((await list('?pageSize=9999')).pageSize).toBe(50); expect((await list('?page=-4')).page).toBe(1); expect((await list('?page=99')).projects).toEqual([]);
  });
});
