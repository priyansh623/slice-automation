/** What the app's Claude calls cost. Anthropic has no way to ask for the remaining balance, so the Status page works it out from this. */
import { db } from '@/db';
import { claudeUsage } from '@/db/schema.pg';

/** USD per million tokens: input, output, cache read. Writing to the cache costs 1.25 times the input price. */
const PRICES: Array<[RegExp, number, number, number]> = [
  [/fable|mythos/, 8, 40, 0.2],
  [/opus-5-5/, 4, 20, 0.2],
  [/opus/, 5, 25, 0.5],
  [/sonnet-5/, 2, 10, 0.1],
  [/sonnet/, 3, 15, 0.3],
  [/haiku-5-5/, 0.5, 2.5, 0.05],
  [/haiku/, 1, 5, 0.1],
];

export interface Usage { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }

export function claudeCost(model: string, u: Usage): number {
  const [, input, output, read] = PRICES.find(([m]) => m.test(model)) ?? PRICES[1];
  return (u.input_tokens * input + u.output_tokens * output + (u.cache_read_input_tokens ?? 0) * read + (u.cache_creation_input_tokens ?? 0) * input * 1.25) / 1_000_000;
}

/** Never throws and never delays the answer it is about. */
export function recordClaude(model: string, result: { usage?: Usage; error?: unknown }, projectId?: number): void {
  const u = result.usage;
  void (async () => {
    await db.insert(claudeUsage).values({
      videoProjectId: projectId ?? null, model, inputTokens: u ? u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : 0, outputTokens: u?.output_tokens ?? 0,
      costUsd: u ? claudeCost(model, u) : 0, error: result.error ? String((result.error as Error).message ?? result.error).slice(0, 300) : null, createdAt: Date.now(),
    });
  })().catch((err) => console.warn('[claude] usage not recorded:', (err as Error).message.slice(0, 120)));
}
