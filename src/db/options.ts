/**
 * Connection settings for postgres.js, decided from the connection string.
 *
 * `prepare: false`: the application connects through Supabase's TRANSACTION pooler (port 6543), which hands each transaction to any server
 * connection. Prepared statements belong to one server connection, so they are not supported there (Supabase and postgres.js both say to turn
 * them off). A direct or session-mode connection keeps them.
 * `max_pipeline: 1` there too: with more queries than connections postgres.js sends several down one connection, and the transaction pooler never
 * answers them (22 at once hung every time), so a page waited until its 30 s limit. Extra queries now wait for a free connection.
 * `connect_timeout` 10 s and `idle_timeout` 20 s are unchanged. `max_lifetime` replaces connections after 10 minutes, so a serverless instance
 * that was frozen and woken does not keep using a connection the pooler has long dropped. The server's own statement timeout (2 minutes) is
 * left as it is: the pooler does not reliably accept per-connection settings.
 */
export function connectionOptions(connectionString: string) {
  let transactionPooler = false;
  try {
    const url = new URL(connectionString);
    transactionPooler = url.port === '6543' || url.searchParams.get('pgbouncer') === 'true';
  } catch { transactionPooler = false; }
  return { max: 10, idle_timeout: 20, connect_timeout: 10, max_lifetime: 10 * 60, ...(transactionPooler ? { prepare: false, max_pipeline: 1 } : {}) };
}

/**
 * The web app uses DATABASE_URL (transaction pooler). The long-running worker uses DATABASE_DIRECT_URL (session mode) when it is set:
 * through the transaction pooler its queries were answered by the server but never reached the worker, which stopped its loops.
 * The session pooler allows few clients, so the worker and its three helper processes
 * keep small pools: 6 + 2 + 2 + 2, and one for the lock, of 15.
 */
export function databaseTarget(env: Record<string, string | undefined>, entry: string | undefined): { url: string; max?: number } {
  const isWorker = /[\\/]worker[\\/]index\.[cm]?[jt]s$/.test(entry ?? '');
  if (isWorker && env.DATABASE_DIRECT_URL) return { url: env.DATABASE_DIRECT_URL, max: env.WORKER_PART ? 2 : 6 };
  return { url: env.DATABASE_URL! };
}
