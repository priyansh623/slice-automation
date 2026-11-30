/**
 * Keeps development away from production.
 *
 * Anything not running on the real hosts (Render sets RENDER_SERVICE_ID, Vercel sets VERCEL_REGION at runtime) is DEVELOPMENT, and development:
 *  - may only use a database on this machine, named twice (DATABASE_URL and SOMA_DEV_DATABASE_URL must be identical);
 *  - may only use a Supabase on this machine, and no R2;
 *  - may not hold paid-provider credentials, and must say MOCK_USEAPI=true;
 *  - may not make an outgoing HTTP request to any other machine (this is what stops a code path that ignores the mock switches).
 * There is no switch to turn this off. The one exception, approved for validating integrations, is SOMA_REAL_PROVIDERS=true: it allows real
 * model and video-provider credentials and a TEST R2 bucket, only those hosts, and only a limited number of paid requests. The database and Supabase
 * must still be on this machine.
 *
 * VERCEL and VERCEL_ENV are not trusted: `vercel env pull` writes them into local env files.
 */
type Env = Record<string, string | undefined>;

export const isHostedRuntime = (env: Env = process.env): boolean => !!(env.RENDER_SERVICE_ID || env.VERCEL_REGION || env.VERCEL);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
export function isLocalUrl(url: string): boolean {
  try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

/** Names of paid-provider credentials, by pattern (the Higgsfield ones all start HF_ or HIGGSFIELD_). */
const PAID_CREDENTIAL = /^(USEAPI_TOKEN|ANTHROPIC_(API_KEY|AUTH_TOKEN)|HF_.+|HIGGSFIELD_.*(KEY|SECRET).*)$/;
/** A placeholder such as "mock" or "local-test" is fine; anything else is treated as a real credential. */
export const realProviders = (env: Env = process.env): boolean => env.SOMA_REAL_PROVIDERS === 'true';
/** Hosts reachable with real providers switched on. Nothing else (no hosted database, Supabase or application) is ever added. */
const PROVIDER_HOSTS = [/^api\.useapi\.net$/, /^api\.anthropic\.com$/, /^flow-content\.google$/, /^storage\.googleapis\.com$/, /\.r2\.cloudflarestorage\.com$/];
export const isProviderHost = (host: string): boolean => PROVIDER_HOSTS.some((p) => p.test(host));
const V1_PREFIX = /^v1[a-z0-9-]*\/$/;
const TEST_BUCKET = /(^|[-_])(test|dev|local)([-_]|$)/i;
export const paidRequestLimit = (env: Env = process.env): number => { const n = Number(env.SOMA_MAX_PAID_REQUESTS); return Number.isInteger(n) && n >= 0 ? n : 0; };
const PAID_PATH = /^\/v1\/google-flow\/(videos|videos\/upscale|images)$/;

/** Claude requests are also paid. Counted the same way, in their own file; none are allowed unless a limit is given. */
export function countModelRequest(url: string, method: string, env: Env = process.env): void {
  const u = new URL(url);
  if (method.toUpperCase() !== 'POST' || u.hostname !== 'api.anthropic.com' || !u.pathname.startsWith('/v1/messages')) return;
  const n = Number(env.SOMA_MAX_MODEL_REQUESTS);
  spend(env.SOMA_MODEL_LOG || 'local/data/model-requests.log', Number.isInteger(n) && n >= 0 ? n : 0, 'SOMA_MAX_MODEL_REQUESTS', 'Claude', u.pathname);
}

function spend(file: string, limit: number, name: string, what: string, path: string): void {
  const fs = (process as unknown as { getBuiltinModule: (id: string) => typeof import('node:fs') }).getBuiltinModule('node:fs');
  const used = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
  if (used >= limit) throw new Error(`Blocked: the limit of ${limit} paid ${what} requests (${name}) is used up.`);
  fs.mkdirSync(file.replace(/\/[^/]*$/, '') || '.', { recursive: true });
  fs.appendFileSync(file, `${new Date().toISOString()} POST ${path}\n`);
}

/** Counts every paid generation request in a file shared by the web app and the worker, and refuses past the limit (default: none at all). */
export function countPaidRequest(url: string, method: string, env: Env = process.env): void {
  const u = new URL(url);
  if (method.toUpperCase() !== 'POST' || u.hostname !== 'api.useapi.net' || !PAID_PATH.test(u.pathname)) return;
  spend(env.SOMA_PAID_LOG || 'local/data/paid-requests.log', paidRequestLimit(env), 'SOMA_MAX_PAID_REQUESTS', 'generation', u.pathname);
}

const isPlaceholder = (v: string) => /^(mock|local|test|dummy|fake)([-_:][A-Za-z0-9_-]*)?$/i.test(v);

export function devEnvironmentProblems(env: Env = process.env): string[] {
  const problems: string[] = [];
  const db = env.DATABASE_URL;
  if (!db) problems.push('DATABASE_URL is not set.');
  else {
    if (!isLocalUrl(db)) problems.push('DATABASE_URL does not point at this machine.');
    if (env.SOMA_DEV_DATABASE_URL !== db) problems.push('SOMA_DEV_DATABASE_URL must be set to exactly the same value as DATABASE_URL.');
  }
  if (env.DATABASE_DIRECT_URL && !isLocalUrl(env.DATABASE_DIRECT_URL)) problems.push('DATABASE_DIRECT_URL does not point at this machine.');
  if (env.NEXT_PUBLIC_SUPABASE_URL && !isLocalUrl(env.NEXT_PUBLIC_SUPABASE_URL)) problems.push('NEXT_PUBLIC_SUPABASE_URL does not point at this machine.');
  if (realProviders(env)) {
    // A shared bucket is only usable with a V1 prefix (every write and delete goes under it); otherwise the bucket must be a test bucket.
    if (env.R2_ACCESS_KEY_ID && !V1_PREFIX.test(env.R2_KEY_PREFIX ?? '')) for (const k of ['R2_BUCKET_VIDEOS', 'R2_BUCKET_UPLOADS']) if (!TEST_BUCKET.test(env[k] ?? '')) problems.push(`${k} must name a test bucket, or R2_KEY_PREFIX must be a "v1.../" prefix.`);
    if (env.MOCK_USEAPI === 'true') problems.push('MOCK_USEAPI must be off when SOMA_REAL_PROVIDERS is on.');
    return problems;
  }
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) if (env[k]) problems.push(`${k} must not be set in development without SOMA_REAL_PROVIDERS.`);
  for (const k of Object.keys(env).filter((n) => PAID_CREDENTIAL.test(n))) if (env[k] && !isPlaceholder(env[k]!)) problems.push(`${k} looks like a real credential. Development uses mocks only.`);
  if (env.MOCK_USEAPI !== 'true') problems.push('MOCK_USEAPI must be "true".');
  return problems;
}

export function assertSafeRuntime(env: Env = process.env): void {
  if (isHostedRuntime(env)) return;
  const problems = devEnvironmentProblems(env);
  if (problems.length) throw new Error(`Refusing to start: this is not a safe development environment.\n- ${problems.join('\n- ')}`);
}

/** A stand-in video provider on this machine (local/stand-ins.mjs). Never honoured on the real hosts or for another machine's address. */
export function localFlowBaseUrl(env: Env = process.env): string | null {
  const url = env.SOMA_LOCAL_FLOW_URL;
  return url && !isHostedRuntime(env) && env.MOCK_USEAPI === 'true' && isLocalUrl(url) ? url : null;
}
/** Video work is off when mocked, unless a local stand-in is there to answer. */
export const videoWorkDisabled = (env: Env = process.env): boolean => env.MOCK_USEAPI === 'true' && !localFlowBaseUrl(env);

let guarded = false;

/** The same rule for libraries that do not use fetch (the S3 client that talks to R2, older HTTP clients). */
function guardNodeHttp(allowed: (host: string) => boolean): void {
  // Loaded at run time so this module can still be imported anywhere.
  const load = (process as unknown as { getBuiltinModule?: (id: string) => Record<string, unknown> }).getBuiltinModule;
  if (!load) return;
  for (const name of ['node:http', 'node:https']) {
    const mod = load(name) as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const fn of ['request', 'get']) {
      const real = mod[fn];
      mod[fn] = (...args: unknown[]) => {
        const first = args[0] as string | URL | { hostname?: string; host?: string };
        const host = typeof first === 'string' ? new URL(first).hostname : first instanceof URL ? first.hostname : (first.hostname ?? first.host?.split(':')[0] ?? 'localhost');
        if (!LOCAL_HOSTS.has(host) && !allowed(host)) throw new Error(`Blocked in development: a request to ${host}.`);
        return real(...args);
      };
    }
  }
}
/** Replaces global fetch so that, in development, only this machine can be reached. */
export function installNetworkGuard(env: Env = process.env): void {
  if (guarded || isHostedRuntime(env)) return;
  guarded = true;
  const allowed = (host: string) => realProviders(env) && isProviderHost(host);
  guardNodeHttp(allowed);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // Relative URLs go to the application itself.
    if (!url.startsWith('/') && !url.startsWith('data:') && !url.startsWith('blob:') && !isLocalUrl(url)) {
      if (!allowed(new URL(url).hostname)) throw new Error(`Blocked in development: a request to ${new URL(url).hostname}.`);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      countPaidRequest(url, method, env);
      countModelRequest(url, method, env);
    }
    return real(input, init);
  }) as typeof fetch;
}
