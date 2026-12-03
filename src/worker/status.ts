/** What the Status page shows about the outside services. Read-only checks: none of them costs anything. */
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../db';
import { serviceStatus } from '../db/schema.pg';

const save = (key: string, data: Record<string, unknown>) =>
  db.insert(serviceStatus).values({ key, data, updatedAt: Date.now() }).onConflictDoUpdate({ target: serviceStatus.key, set: { data, updatedAt: Date.now() } });

async function flow(): Promise<Record<string, unknown>> {
  try {
    const res = await fetch(`https://api.useapi.net/v1/google-flow/accounts/${encodeURIComponent(process.env.GOOGLE_FLOW_EMAIL ?? '')}`, { headers: { Authorization: `Bearer ${process.env.USEAPI_TOKEN}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { ok: false, detail: `UseAPI answered ${res.status}.` };
    const a = (await res.json()) as { health?: string; credits?: { credits?: number } };     // the answer also holds account cookies: only these two are kept
    return { ok: a.health === 'OK', detail: a.health === 'OK' ? null : `The Google Flow account needs attention: ${String(a.health).slice(0, 120)}`, credits: a.credits?.credits ?? null };
  } catch (err) { return { ok: false, detail: `UseAPI could not be reached: ${(err as Error).message.slice(0, 120)}` }; }
}

async function claude(): Promise<Record<string, unknown>> {
  try {
    await new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 20_000, maxRetries: 1 }).models.list({ limit: 1 });
    return { ok: true, detail: null };
  } catch (err) { return { ok: false, detail: (err as Error).message.slice(0, 200) }; }
}

const startedAt = Date.now();
let claudeAt = 0;
export async function reportStatus(): Promise<void> {
  await save('worker', { startedAt });
  await save('flow', await flow());
  if (Date.now() - claudeAt > 5 * 60_000) { claudeAt = Date.now(); await save('claude', await claude()); }
}
