import { describe, it, expect, afterEach } from 'vitest';
import { assertSafeRuntime, countModelRequest, countPaidRequest, isProviderHost, devEnvironmentProblems, installNetworkGuard, isHostedRuntime } from '@/lib/local-safety';

const db = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const safe = { DATABASE_URL: db, SOMA_DEV_DATABASE_URL: db, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', USEAPI_TOKEN: 'mock', ANTHROPIC_API_KEY: 'mock', MOCK_USEAPI: 'true' };

describe('development safety', () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });

  it('accepts a fully local, mocked environment', () => { expect(devEnvironmentProblems(safe)).toEqual([]); });

  it.each([
    ['a hosted database', { DATABASE_URL: 'postgres://u:p@aws-0.pooler.supabase.com:6543/postgres' }],
    ['a database not named twice', { SOMA_DEV_DATABASE_URL: undefined }],
    ['a hosted direct connection', { DATABASE_DIRECT_URL: 'postgres://u:p@db.ref.supabase.co:5432/postgres' }],
    ['a hosted Supabase', { NEXT_PUBLIC_SUPABASE_URL: 'https://ref.supabase.co' }],
    ['R2 credentials', { R2_ACCESS_KEY_ID: 'abc' }],
    ['a real provider token', { USEAPI_TOKEN: 'user:123-abc' }],
    ['a real Anthropic key', { ANTHROPIC_API_KEY: 'sk-ant-api03-xyz' }],
    ['a real image-provider credential', { HF_ANY: 'abc123:def456' }],
    ['mocks switched off', { MOCK_USEAPI: 'false' }],
  ])('refuses %s', (_name, change) => { expect(() => assertSafeRuntime({ ...safe, ...change })).toThrow('Refusing to start'); });

  it('does not treat variables written by `vercel env pull` as proof of being hosted', () => {
    expect(isHostedRuntime({ VERCEL: '1', VERCEL_ENV: 'production' })).toBe(false);
    expect(isHostedRuntime({ RENDER_SERVICE_ID: 'srv-1' })).toBe(true);
    expect(isHostedRuntime({ VERCEL_REGION: 'iad1' })).toBe(true);
  });

  it('blocks requests to other machines and lets local ones through', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (u: unknown) => { seen.push(String(u)); return new Response('ok'); }) as typeof fetch;
    installNetworkGuard({});
    await expect(fetch('https://api.useapi.net/v1/google-flow/videos', { method: 'POST' })).rejects.toThrow('Blocked in development');
    await expect(fetch('https://api.anthropic.com/v1/messages')).rejects.toThrow('Blocked in development');
    await fetch('http://127.0.0.1:54321/x');
    expect(seen).toEqual(['http://127.0.0.1:54321/x']);
  });
});

describe('real providers (approved validation only)', () => {
  const real = { ...safe, SOMA_REAL_PROVIDERS: 'true', MOCK_USEAPI: '', USEAPI_TOKEN: 'user:1-abc', ANTHROPIC_API_KEY: 'sk-ant-x', R2_ACCESS_KEY_ID: 'a', R2_BUCKET_VIDEOS: 'soma-test-videos', R2_BUCKET_UPLOADS: 'soma-test-uploads' };
  it('allows provider credentials and a test bucket, and still refuses production data', () => {
    expect(devEnvironmentProblems(real)).toEqual([]);
    for (const change of [{ DATABASE_URL: 'postgres://u:p@db.ref.supabase.co:5432/postgres' }, { NEXT_PUBLIC_SUPABASE_URL: 'https://ref.supabase.co' }, { R2_BUCKET_UPLOADS: 'uploads' }]) expect(devEnvironmentProblems({ ...real, ...change }).length).toBeGreaterThan(0);
  });
  it('accepts a shared bucket only with a V1 prefix, and allows no Claude request without a limit', () => {
    const shared = { ...real, R2_BUCKET_VIDEOS: 'videos', R2_BUCKET_UPLOADS: 'uploads' };
    expect(devEnvironmentProblems({ ...shared, R2_KEY_PREFIX: 'v1-local/' })).toEqual([]);
    for (const R2_KEY_PREFIX of [undefined, '', 'prod/', 'v1-local']) expect(devEnvironmentProblems({ ...shared, R2_KEY_PREFIX }).length).toBeGreaterThan(0);
    expect(() => countModelRequest('https://api.anthropic.com/v1/messages', 'POST', { SOMA_MODEL_LOG: '/nonexistent/x' })).toThrow('limit of 0');
  });
  it('caps paid generation requests, allowing none unless a limit is given', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paid-')), 'paid.log');
    const video = 'https://api.useapi.net/v1/google-flow/videos';
    expect(() => countPaidRequest(video, 'POST', { SOMA_PAID_LOG: log })).toThrow('limit of 0');
    const env = { SOMA_PAID_LOG: log, SOMA_MAX_PAID_REQUESTS: '1' };
    countPaidRequest('https://api.useapi.net/v1/google-flow/jobs/1', 'GET', env);
    countPaidRequest(video, 'POST', env);
    expect(() => countPaidRequest(video, 'POST', env)).toThrow('used up');
    expect(isProviderHost('api.useapi.net') && !isProviderHost('ref.supabase.co')).toBe(true);
  });
});

describe('scripts', () => {
  it('every script that can connect to something imports the guard before anything else', async () => {
    const fs = await import('node:fs'); const path = await import('node:path');
    const root = path.resolve(__dirname, '../../scripts');
    const files = [...fs.readdirSync(root).filter((f) => f.endsWith('.ts')), 'studio-import/run.ts'];
    const unguarded = files.filter((f) => !/^import '(\.\.\/)+src\/lib\/script-guard'/.test(fs.readFileSync(path.join(root, f), 'utf8').split('\n').find((l) => l.startsWith('import ')) ?? ''));
    expect(unguarded).toEqual([]);
  });
});
