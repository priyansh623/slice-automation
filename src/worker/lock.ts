import postgres from 'postgres';

// Uses a persistent direct connection (port 5432) for pg_advisory_lock.
// The pooler (port 6543) is transaction-scoped and cannot hold session-level advisory locks.

const ADVISORY_LOCK_KEY = 1n; // bigint advisory lock key

let _sql: ReturnType<typeof postgres> | null = null;
const _held = new Set<string>();

function getSql(): ReturnType<typeof postgres> {
  if (!_sql) {
    const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL!;
    if (new URL(url).port === '6543') {
      // A session-level advisory lock does not hold through a transaction pooler. Job claiming in the database still prevents double work.
      console.warn('[worker] DATABASE_DIRECT_URL is not set to a direct connection: the single-worker lock is not reliable.');
    }
    _sql = postgres(url, { max: 1, idle_timeout: 0 });
  }
  return _sql;
}

/**
 * With no argument this is the one global lock the worker has always used (a second process exits). `acquireLock(key)` takes a separate key, which is
 * how WORKER_ROLES lets several processes split the work (for example one for compilations, whose FFmpeg step blocks its process) without two of them
 * ever running the same role. A process that does NOT set WORKER_ROLES behaves exactly as before.
 */
export async function acquireLock(key: bigint = ADVISORY_LOCK_KEY): Promise<boolean> {
  if (_held.has(String(key))) return true;
  const sql = getSql();
  const rows = await sql`SELECT pg_try_advisory_lock(${key}::bigint) AS acquired`;
  const ok = rows[0]?.acquired === true;
  if (ok) _held.add(String(key));
  return ok;
}

export async function releaseLock(): Promise<void> {
  if (_held.size === 0) return;
  const sql = getSql();
  for (const key of [..._held]) { await sql`SELECT pg_advisory_unlock(${key}::bigint)`; _held.delete(key); }
}

export async function closeLockConnection(): Promise<void> {
  if (_sql) {
    await _sql.end();
    _sql = null;
  }
}
