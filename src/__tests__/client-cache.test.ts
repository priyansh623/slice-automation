import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cachedGet, invalidate, clearCache } from '@/lib/client-cache';

describe('client cache: de-duplication and invalidation', () => {
  let calls: string[];
  beforeEach(() => { clearCache(); calls = []; vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); await new Promise((r) => setTimeout(r, 5)); return new Response(JSON.stringify({ n: calls.length }), { status: 200 }); })); });
  afterEach(() => vi.unstubAllGlobals());

  it('two callers asking for the same URL at once share one request', async () => {
    const [a, b] = await Promise.all([cachedGet('/x'), cachedGet('/x')]);
    expect(calls).toEqual(['/x']); expect(a.data).toEqual(b.data);
  });
  it('with ttl 0 a later call asks again (nothing is kept)', async () => {
    await cachedGet('/x'); await cachedGet('/x'); expect(calls).toHaveLength(2);
  });
  it('a kept answer is reused within its ttl and dropped by invalidate()', async () => {
    await cachedGet('/p/1/broll-selection', 10_000); await cachedGet('/p/1/broll-selection', 10_000);
    expect(calls).toHaveLength(1);
    invalidate('/p/1/broll-selection');
    await cachedGet('/p/1/broll-selection', 10_000); expect(calls).toHaveLength(2);
  });
  it('invalidating one project leaves another project\'s answers alone', async () => {
    await cachedGet('/p/1/broll-selection', 10_000); await cachedGet('/p/2/broll-selection', 10_000);
    invalidate('/p/1/'); await cachedGet('/p/2/broll-selection', 10_000); expect(calls).toHaveLength(2);
  });
  it('failures are never kept', async () => {
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { calls.push(u); return new Response('{}', { status: 500 }); }));
    await cachedGet('/bad', 10_000); await cachedGet('/bad', 10_000); expect(calls).toHaveLength(2);
  });
});

describe('client cache: isolation', () => {
  it('one project\'s invalidation never clears another project whose id starts with the same digits', async () => {
    clearCache(); const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { calls.push(u); return new Response('{}', { status: 200 }); }));
    await cachedGet('/api/v1/video-projects/1/broll-selection', 60_000); await cachedGet('/api/v1/video-projects/12/broll-selection', 60_000);
    invalidate('/api/v1/video-projects/1/broll-selection');
    await cachedGet('/api/v1/video-projects/12/broll-selection', 60_000);               // still kept
    await cachedGet('/api/v1/video-projects/1/broll-selection', 60_000);                // asked again
    expect(calls).toEqual(['/api/v1/video-projects/1/broll-selection', '/api/v1/video-projects/12/broll-selection', '/api/v1/video-projects/1/broll-selection']);
    vi.unstubAllGlobals();
  });
});
