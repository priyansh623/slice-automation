/** The screens' requests and the reads behind them. Every client call is checked against a real route file and method; the data tests use in-memory Postgres. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '@/db/schema.pg';
import { migrate } from './helpers/studio-fakes';

const holder = vi.hoisted(() => ({ db: undefined as unknown, redirected: '' }));
vi.mock('@/db', () => ({ db: new Proxy({}, { get(_t, prop) { const real = holder.db as Record<string | symbol, unknown>; const v = real[prop]; return typeof v === 'function' ? v.bind(real) : v; } }) }));
vi.mock('next/navigation', () => ({ redirect: (to: string) => { holder.redirected = to; throw new Error('redirect'); } }));

import { api, screenFor } from '@/lib/v1/client';
import { generateAffected, retryTask, v1State } from '@/services/v1-view';
import ProjectLayout from '@/app/video-projects/[id]/layout';

const SRC = path.resolve(__dirname, '..');
let pg: PGlite; let db: PgliteDatabase<typeof schema>;
beforeAll(async () => { pg = new PGlite(); await migrate(pg); db = drizzle(pg, { schema }); holder.db = db; }, 120_000);
afterAll(async () => { await pg.close(); });

/** The route file that serves a URL path, following [param] folders. */
function routeFile(url: string): string | null {
  let dir = path.join(SRC, 'app');
  for (const part of url.split('?')[0].split('/').filter(Boolean)) {
    const exact = path.join(dir, part);
    const dynamic = fs.existsSync(dir) ? fs.readdirSync(dir).find((d) => d.startsWith('[')) : undefined;
    if (fs.existsSync(exact)) dir = exact; else if (dynamic) dir = path.join(dir, dynamic); else return null;
  }
  const file = path.join(dir, 'route.ts');
  return fs.existsSync(file) ? file : null;
}

describe('screen requests', () => {
  it('every V1 client call reaches a route that exists and handles its method', async () => {
    const seen: Array<[string, string]> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) => { seen.push([init?.method ?? 'GET', String(u)]); return new Response('{}'); });
    const wrong: string[] = [];
    for (const [name, fn] of Object.entries(api)) {
      const args = ['7', 1, 2, 3, 4, 5];
      if (name === 'downloadHref') { seen.push(['GET', api.downloadHref('7', 2)]); continue; }
      await (fn as (...a: unknown[]) => unknown)(...(name === 'markRead' ? [[1]] : args));
    }
    for (const [method, url] of seen) {
      const file = routeFile(url);
      if (!file || !new RegExp(`export async function ${method}\\b`).test(fs.readFileSync(file, 'utf8'))) wrong.push(`${method} ${url}`);
    }
    spy.mockRestore();
    expect(seen.length).toBe(Object.keys(api).length);
    expect(wrong).toEqual([]);
  });
  it('screens make no request outside that client, and nothing repeats except the one progress read', () => {
    const files = (fs.readdirSync(path.join(SRC, 'app/v1'), { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx')).map((f) => fs.readFileSync(path.join(SRC, 'app/v1', f), 'utf8'));
    expect(files.filter((t) => /\bfetch\(|setInterval\(/.test(t))).toEqual([]);
    expect(files.join('\n').match(/visibleInterval\(/g)).toHaveLength(1);
  });
});

describe('screen data', () => {
  it('marks scenes a script change left without a video, and generates them only when asked, once', async () => {
    const now = Date.now();
    const [p] = await db.insert(schema.videoProjects).values({ userId: '00000000-0000-4000-8000-0000000000e1', name: 'p', baseImagePath: 'x', originalScript: 's', workflow: 'v1', breakdownApprovedAt: now, createdAt: now, updatedAt: now } as never).returning();
    const [s] = await db.insert(schema.videoScreens).values({ videoProjectId: p.id, screenNumber: 1, dialogue: 'new words', position: 1, durationSeconds: 6, createdAt: now, updatedAt: now }).returning();
    await db.insert(schema.screenPromptVersions).values({ videoScreenId: s.id, version: 2, promptText: 'new', source: 'script_change', createdAt: now });
    let state = await v1State(p.id);
    expect(state.scenes[0]).toMatchObject({ needsRegeneration: true, takes: 0 });
    expect(screenFor(state)).toBe('scene1');
    expect(await db.select().from(schema.videoGenerations)).toEqual([]);                       // nothing queued by reading
    expect((await generateAffected(p.id, [s.id])).queued).toHaveLength(1);
    expect((await generateAffected(p.id, [s.id])).queued).toEqual([]);
    state = await v1State(p.id);
    expect(state.scenes[0].needsRegeneration).toBe(false);

    await db.insert(schema.promptGenerationTasks).values({ videoProjectId: p.id, taskType: 'plan_remaining', status: 'failed', createdAt: now, updatedAt: now });
    expect(await retryTask(p.id, 'task:plan_remaining:')).toEqual({ queued: true });
    expect(await retryTask(p.id, 'task:plan_remaining:')).toEqual({ queued: false });
  });
  it('sends only new-workflow projects to the new screens', async () => {
    const [v1] = await db.select().from(schema.videoProjects).where(eq(schema.videoProjects.workflow, 'v1')).limit(1);
    const now = Date.now();
    const [old] = await db.insert(schema.videoProjects).values({ userId: v1.userId, name: 'old', baseImagePath: 'x', originalScript: 's', createdAt: now, updatedAt: now } as never).returning();
    await expect(ProjectLayout({ children: null, params: Promise.resolve({ id: String(v1.id) }) })).rejects.toThrow('redirect');
    expect(holder.redirected).toBe(`/v1/${v1.id}`);
    holder.redirected = '';
    await ProjectLayout({ children: null, params: Promise.resolve({ id: String(old.id) }) });
    expect(holder.redirected).toBe('');
  });
});
