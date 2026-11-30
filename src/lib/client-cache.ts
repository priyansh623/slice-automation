/**
 * A very small client-side read cache with request de-duplication. No library: plain fetch, GET only.
 *
 *  - Two components (or a redirect and the page it lands on) asking for the same URL at the same moment share ONE request.
 *  - A STABLE answer (a library, categories, Scene Pack metadata) can be kept for a while with `ttlMs`.
 *  - Anything that changes while a person works (a selection, generation status) must use a very short `ttlMs` (or 0, which only
 *    de-duplicates concurrent calls) and is invalidated by the code that changes it with `invalidate()`.
 * Failed answers are never cached. Nothing here touches the server.
 */
export interface CachedResult<T> { ok: boolean; status: number; data: T & { error?: string; code?: string } }

const done = new Map<string, { at: number; value: CachedResult<unknown> }>();
const flying = new Map<string, Promise<CachedResult<unknown>>>();

export function cachedGet<T = unknown>(url: string, ttlMs = 0): Promise<CachedResult<T>> {
  const hit = done.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value as CachedResult<T>);
  const running = flying.get(url);
  if (running) return running as Promise<CachedResult<T>>;
  const p = (async () => {
    try {
      const res = await fetch(url);
      const data = (await res.json().catch(() => ({}))) as CachedResult<T>['data'];
      const value = { ok: res.ok, status: res.status, data } as CachedResult<T>;
      if (res.ok && ttlMs > 0) done.set(url, { at: Date.now(), value });
      return value;
    } finally { flying.delete(url); }
  })();
  flying.set(url, p);
  return p as Promise<CachedResult<T>>;
}

/** Forgets every kept answer whose URL contains `part` (e.g. a project's id path after its selection changed). */
export function invalidate(part: string): void {
  for (const k of [...done.keys()]) if (k.includes(part)) done.delete(k);
}
export function clearCache(): void { done.clear(); }
