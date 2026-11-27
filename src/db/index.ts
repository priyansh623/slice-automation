import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from './schema.pg';
import { assertSafeRuntime, installNetworkGuard } from '../lib/local-safety';
import { connectionOptions, databaseTarget } from './options';

// Uses the Supabase pooler URL (port 6543, transaction mode) for serverless/Next.js.
// The Railway worker uses a separate direct connection (port 5432) for advisory locks.
const target = databaseTarget(process.env, process.argv[1]);
const connectionString = target.url;

// Everything that touches data comes through here. Outside the real hosts, refuse a database that is not on this machine and block outgoing requests.
// (Tests use their own in-memory database; a build without any DATABASE_URL has nothing to connect to.)
if (!process.env.VITEST) {
  installNetworkGuard();
  if (connectionString) assertSafeRuntime();
}

const client = postgres(connectionString, { ...connectionOptions(connectionString ?? ''), ...(target.max ? { max: target.max } : {}) });

export const db = drizzle(client, { schema });

// Type helper for transactions
type TransactionCallback = Parameters<(typeof db)['transaction']>[0];
export type Tx = Parameters<TransactionCallback>[0];
