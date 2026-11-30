/**
 * Which skill text a project uses, and the rules the application has to apply itself. Versions v1 to v3 are in lib/ugc-skill.ts (unchanged); v4 is the
 * owner's Slice-first skill. The skill says to measure durations with a program, never by eye: Claude cannot run one from here, so the application does.
 */
import { getSkillContent } from '@/lib/ugc-skill';
import { SKILL_V4 } from './ugc-v4';

export const V1_SKILL_VERSION = 'v4';
export const getSkill = (version: string): string => (version === 'v4' ? SKILL_V4 : getSkillContent(version));

/** The v4 guide: characters of dialogue to seconds. Between two ranges the next length up is used, so a line is not cut off. */
export function v4Seconds(dialogue: string): number {
  const n = dialogue.trim().length;
  return n <= 58 ? 4 : n <= 83 ? 6 : n <= 107 ? 8 : n <= 131 ? 10 : n <= 160 ? 12 : 15;
}

/** v4: the recommended length, two seconds less and two more, kept within 3 to 15. At an end of the range two lengths coincide and one take is made for both. */
export function v4TakeDurations(recommended: number): number[] {
  const clamp = (s: number) => Math.min(15, Math.max(3, Math.round(s)));
  return [...new Set([clamp(recommended - 2), clamp(recommended), clamp(recommended + 2)])];
}

/**
 * The v4 skill writes the three Scene 1 takes (and remarks for the reader) in one answer. A video must be given ONE take: the recommended one, from its
 * "**Scene" heading, without the take headings, rules between them or anything said before it. An answer without that shape is returned as it is.
 */
export function oneTakePrompt(answer: string): string {
  let text = answer;
  const takes = answer.split(/^(?=#{1,4}\s*Take\s+\d)/m).filter((part) => /^#{1,4}\s*Take\s+\d/.test(part));
  if (takes.length) text = takes.find((t) => /recommended|main take/i.test(t.split('\n')[0])) ?? takes[Math.floor(takes.length / 2)];
  const start = text.search(/^\*\*Scene\s/m);
  return (start >= 0 ? text.slice(start) : text).replace(/(\n\s*---\s*)+\s*$/, '').trim();
}

/** The breakdown for v4 follows the skill's own splitting rules; only the answer's shape is asked for here. */
export const v4BreakdownPrompt = (): string => `${SKILL_V4}

---

## Task now: scene breakdown only
Apply the hard rules and Step 3 to the script. Do not write prompts. Dialogue is copied verbatim and covers the whole script, in order.
Respond with valid JSON only, no other text:
{"screens": [{"screenNumber": 1, "dialogue": "...", "durationSeconds": 6, "durationNote": "why"}], "possibleTypos": [{"original": "...", "suggestion": "...", "context": "..."}]}`;
