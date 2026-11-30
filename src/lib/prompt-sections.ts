/** The sections of a scene prompt (the UGC skill's format). Editing one leaves every other character of the prompt as it was. */
export const PROMPT_SECTIONS = ['Character', 'Dialogue', 'Expression', 'Audio'] as const;
export type PromptSection = (typeof PROMPT_SECTIONS)[number];

const heading = /^[ \t]*\*\*(Character|Dialogue|Expression|Audio)\*\*:?[ \t]*$|^[ \t]*\*\*(Character|Dialogue|Expression|Audio):\*\*[ \t]*$/gm;

function spans(prompt: string): Array<{ name: PromptSection; bodyStart: number; bodyEnd: number }> {
  const found = [...prompt.matchAll(heading)].map((m) => ({ name: (m[1] ?? m[2]) as PromptSection, at: m.index!, after: m.index! + m[0].length }));
  return found.map((f, i) => ({ name: f.name, bodyStart: f.after, bodyEnd: found[i + 1]?.at ?? prompt.length }));
}

export function parseSections(prompt: string): Partial<Record<PromptSection, string>> {
  const out: Partial<Record<PromptSection, string>> = {};
  for (const s of spans(prompt)) if (!(s.name in out)) out[s.name] = prompt.slice(s.bodyStart, s.bodyEnd).trim();
  return out;
}

/** The prompt with one section's text replaced, or null when the prompt has no such section. */
export function replaceSection(prompt: string, name: PromptSection, body: string): string | null {
  const s = spans(prompt).find((x) => x.name === name);
  if (!s) return null;
  const tail = prompt.slice(s.bodyEnd);
  return `${prompt.slice(0, s.bodyStart)}\n${body.trim()}${tail ? `\n\n${tail}` : ''}`;
}
