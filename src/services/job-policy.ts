/** Pure policies shared by the generation and upscale job stages (no database, no provider). */

/** Exponential back-off with jitter. A provider cooldown (Retry-After) is a floor, never shortened. attempt is 1 for the first refusal. */
export function backoffMs(attempt: number, retryAfterMs = 0, rng: () => number = Math.random): number {
  const base = Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, attempt - 1));
  const jitter = 1 + rng() * 0.25;                                  // +0 to +25 %: refused jobs do not all come back in the same second
  return Math.round(Math.max(retryAfterMs, base) * jitter);
}

/** When the next status check is due. Omni typically takes 60-180 s, so the first check waits; later ones follow the documented 15 s rhythm, slowing down. */
export function nextPollDelayMs(pollCount: number, ageMs: number): number {
  if (pollCount === 0) return 30_000;
  if (ageMs < 3 * 60_000) return 15_000;
  if (ageMs < 10 * 60_000) return 30_000;
  return 60_000;
}

export function semaphore(n: number) {
  let active = 0; const waiting: Array<() => void> = [];
  return { run: async <T,>(fn: () => Promise<T>): Promise<T> => { if (active >= n) await new Promise<void>((r) => waiting.push(r)); active++; try { return await fn(); } finally { active--; waiting.shift()?.(); } } };
}
