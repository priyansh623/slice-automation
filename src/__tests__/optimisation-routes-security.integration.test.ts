/** The routes added or reshaped for the request optimisation keep the existing sign-in and project checks, validate their paging input, and stay inside their limits. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, user: null as string | null }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: holder.user ? { id: holder.user, email: 'a@example.test' } : null } }) } }) }));
vi.mock('@/lib/object-store', async (orig) => ({ ...(await orig<typeof import('@/lib/object-store')>()), getStorage: () => ({ signedReadUrls: async (_b: string, keys: string[]) => new Map(keys.map((k) => [k, `https://f.test/${k}`])), signedReadUrl: async () => null }) }));

import { GET as projects } from '@/app/api/v1/video-projects/route';
import { GET as summary } from '@/app/api/v1/video-projects/[id]/summary/route';
import { GET as status } from '@/app/api/v1/video-projects/[id]/status/route';
import { POST as analysis } from '@/app/api/v1/video-projects/[id]/analysis/route';
import { POST as generateAll } from '@/app/api/v1/video-projects/[id]/generate-all/route';
import { GET as brollLibrary } from '@/app/api/v1/video-projects/[id]/broll-library/route';
import { GET as characterLibrary } from '@/app/api/v1/video-projects/[id]/character-library/route';
import { GET as characterOverview } from '@/app/api/v1/video-projects/[id]/broll-selection/character-overview/route';
import { GET as selection } from '@/app/api/v1/video-projects/[id]/broll-selection/route';
import { GET as projectGet } from '@/app/api/v1/video-projects/[id]/route';

let pg: PGlite; let pid = 0;
beforeAll(async () => {
  pg = new PGlite(); await migrate(pg); holder.db = drizzle(pg, { schema });
  const now = Date.now();
  const [p] = await (holder.db as ReturnType<typeof drizzle<typeof schema>>).insert(schema.videoProjects).values({ userId: '00000000-0000-4000-8000-0000000000d1', name: 'Secret name', baseImagePath: 'x.png', originalScript: 'secret script', createdAt: now, updatedAt: now } as never).returning();
  pid = p.id;
}, 120_000);
afterAll(async () => { await pg.close(); });
beforeEach(() => { holder.user = 'user-1'; process.env.BROLL_OVERLAYS_ENABLED = 'true'; });

const req = (qs = '', method = 'GET') => new NextRequest(`http://localhost/api/x${qs}`, { method });
const ctx = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });
const routes: Array<[string, (id: string, qs?: string) => Promise<Response>]> = [
  ['summary', (id) => summary(req(), ctx(id))], ['status', (id) => status(req(), ctx(id))], ['analysis', (id) => analysis(req('', 'POST'), ctx(id))],
  ['generate-all', (id) => generateAll(req('', 'POST'), ctx(id))], ['broll-library', (id, qs) => brollLibrary(req(qs), ctx(id))], ['character-library', (id, qs) => characterLibrary(req(qs), ctx(id))],
  ['character-overview', (id) => characterOverview(req(), ctx(id))], ['selection', (id) => selection(req(), ctx(id))],
];

describe('sign-in and project checks', () => {
  for (const [name, call] of routes) {
    it(`${name}: 401 without a signed-in user, 404 for a project that does not exist, 400 for a bad id`, async () => {
      holder.user = null; expect((await call(String(pid))).status).toBe(401);
      holder.user = 'user-1'; expect((await call('999999')).status).toBe(404);
      expect((await call('abc')).status).toBe(400);
    });
  }
  it('the projects list and the nav read of a project need a signed-in user', async () => {
    holder.user = null;
    expect((await projects(req())).status).toBe(401);
    expect((await projectGet(req('?view=nav'), ctx(pid))).status).toBe(401);
  });
  it('the overlay-based routes are off (404) when the feature is off, as before', async () => {
    process.env.BROLL_OVERLAYS_ENABLED = 'false';
    for (const [name, call] of routes.filter(([n]) => ['broll-library', 'character-library', 'character-overview', 'selection'].includes(n))) expect([name, (await call(String(pid))).status]).toEqual([name, 404]);
  });
});

describe('paging input and limits', () => {
  it('projects: bad or huge values are clamped, an unknown filter means "all", SQL-ish text is just text', async () => {
    const j = async (qs: string) => (await (await projects(req(qs))).json()) as { page: number; pageSize: number; total: number; projects: unknown[] };
    expect(await j('?page=abc&pageSize=xyz')).toMatchObject({ page: 1, pageSize: 10 });
    expect(await j('?page=-5&pageSize=100000')).toMatchObject({ page: 1, pageSize: 50 });
    expect((await j('?filter=drop%20table')).total).toBe(1);
    expect((await j(`?q=${encodeURIComponent("'; drop table video_projects; --")}`)).total).toBe(0);
    expect((await j('?q=' + 'x'.repeat(5000))).total).toBe(0);
    expect((await j('')).total).toBe(1);                                                    // the table is intact
  });
  it('library pages: page size is capped at 60, a bad page becomes 1, a bad category is ignored', async () => {
    const b = (await (await brollLibrary(req('?page=0&pageSize=99999&categoryId=abc'), ctx(pid))).json()) as { page: number; pageSize: number };
    expect(b).toMatchObject({ page: 1, pageSize: 60 });
    const c = (await (await characterLibrary(req('?page=-3&pageSize=99999&packIds=1,x,2;drop'), ctx(pid))).json()) as { page: number; pageSize: number };
    expect(c).toMatchObject({ page: 1, pageSize: 60 });
  });
  it('the summary and status reads carry no script, no brief and no storage paths', async () => {
    const s = JSON.stringify(await (await summary(req(), ctx(pid))).json());
    expect(s).not.toMatch(/secret script|baseImage|storage|Signed/i);
    const t = JSON.stringify(await (await status(req(), ctx(pid))).json());
    expect(t).not.toMatch(/secret|storage|Signed/i);
    const nav = JSON.stringify(await (await projectGet(req('?view=nav'), ctx(pid))).json());
    expect(nav).not.toMatch(/secret script|baseImage|creativeBrief|originalScript/i);
  });
});
