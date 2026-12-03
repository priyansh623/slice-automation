import { CLIP_SECONDS, type ClipLengths } from './index';

export interface SkillInput { name: string; content: string; clipLengths: ClipLengths }

/** A skill as a person saves it. A pasted or uploaded SKILL.md may start with its own header, which is not part of the instructions. */
export function checkSkill(raw: unknown): SkillInput | { error: string } {
  const r = (raw ?? {}) as { name?: unknown; content?: unknown; clipLengths?: Record<string, unknown> };
  const name = String(r.name ?? '').trim().slice(0, 100);
  const content = String(r.content ?? '').replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  if (!name) return { error: 'Give the skill a name.' };
  if (content.length < 200) return { error: 'The skill is too short to write prompts with.' };
  if (content.length > 150_000) return { error: 'The skill is too long (150,000 characters at most).' };
  const lengths = CLIP_SECONDS.map((s) => Math.round(Number(r.clipLengths?.[s])));
  if (lengths.some((n, i) => !Number.isFinite(n) || n < 1 || n > 1000 || (i > 0 && n <= lengths[i - 1]))) return { error: 'Each clip length must fit more characters than the one before it.' };
  return { name, content, clipLengths: Object.fromEntries(CLIP_SECONDS.map((s, i) => [s, lengths[i]])) as ClipLengths };
}
