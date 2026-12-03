/**
 * Model calls made before their result is needed. A result is stored with a fingerprint of everything that was asked, and is used once, only when the same
 * thing is asked later. Anything different (an edited scene, another prompt, a changed skill) is simply asked again.
 */
import * as crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db';
import { preparedWork } from '@/db/schema.pg';

type Kind = 'plan' | 'broll';
const running = new Map<string, Promise<unknown>>();
const fingerprint = (asked: unknown) => crypto.createHash('sha256').update(JSON.stringify(asked)).digest('hex');

export async function prepare<T>(projectId: number, kind: Kind, asked: unknown, make: () => Promise<T>): Promise<T> {
  const basis = fingerprint(asked);
  const key = `${projectId}:${kind}:${basis}`;
  const work = (async () => {
    const result = await make();
    const row = { basis, result: result as object, createdAt: Date.now() };
    await db.insert(preparedWork).values({ videoProjectId: projectId, kind, ...row }).onConflictDoUpdate({ target: [preparedWork.videoProjectId, preparedWork.kind], set: row });
    return result;
  })();
  running.set(key, work);
  try { return await work; } finally { running.delete(key); }
}

/** The prepared result if it still applies (waiting for it when it is being made right now), otherwise a new one. */
export async function usePrepared<T>(projectId: number, kind: Kind, asked: unknown, make: () => Promise<T>): Promise<T> {
  const basis = fingerprint(asked);
  await running.get(`${projectId}:${kind}:${basis}`)?.catch(() => undefined);
  const rows = await db.delete(preparedWork).where(and(eq(preparedWork.videoProjectId, projectId), eq(preparedWork.kind, kind))).returning()
    .catch((err: Error) => { console.warn('[prepared] not readable, asking again:', err.message); return []; });
  return rows[0]?.basis === basis ? (rows[0].result as T) : make();
}
