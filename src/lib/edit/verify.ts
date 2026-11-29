/**
 * Was the scene's line actually said, in full? Pure: expected line, what speech-to-text heard, and the sound's level over time.
 * This checks WORDS. It cannot judge pronunciation: a word transcribed correctly may still be said oddly, and speech-to-text often "corrects" it.
 */
import { FRAME_MS, quietThreshold, type Word } from './audio';

export type Verdict = 'passed' | 'failed' | 'unsure';
export interface Verification { verdict: Verdict; issues: string[]; heard: string; coverage: number; cutOff: boolean }

const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export function tokens(text: string): string[] {
  return text.toLowerCase().replace(/₹|\brs\.?\b/g, ' rupees ').replace(/%/g, ' percent ').replace(/(\d),(\d)/g, '$1$2')
    .split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean).map((t) => { const n = NUMBERS.indexOf(t); return n >= 0 ? String(n) : t; })
    .filter((t) => t !== 'rupees');
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) { const keep = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = keep; }
  }
  return row[b.length];
}
/** The same word, allowing for spelling that speech-to-text gets wrong (a brand name). Numbers must be exact. */
const near = (a: string, b: string) => !/\d/.test(a + b) && Math.min(a.length, b.length) >= 4 && distance(a, b) <= (Math.max(a.length, b.length) >= 7 ? 2 : 1);

/** For each expected word, the heard word it lines up with (or -1), keeping both in order. */
export function align(expected: string[], heard: string[]): number[] {
  const n = expected.length; const m = heard.length;
  const score = (i: number, j: number) => (expected[i] === heard[j] ? 2 : near(expected[i], heard[j]) ? 1 : 0);
  const best = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], score(i, j) ? best[i + 1][j + 1] + score(i, j) : 0);
  const out = new Array<number>(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (score(i, j) && best[i][j] === best[i + 1][j + 1] + score(i, j)) { out[i] = j; i++; j++; }
    else if (best[i][j] === best[i + 1][j]) i++; else j++;
  }
  return out;
}

export function verifyDialogue(expectedLine: string, words: Word[], levels: number[]): Verification {
  const durationMs = levels.length * FRAME_MS;
  const expected = tokens(expectedLine);
  const heardWords = words.flatMap((w) => tokens(w.text).map((t) => ({ t, w })));
  const heard = heardWords.map((x) => x.t);
  const match = align(expected, heard);
  const missing = expected.map((_, i) => i).filter((i) => match[i] < 0);
  const coverage = expected.length ? 1 - missing.length / expected.length : 1;
  const issues: string[] = [];
  let failed = false;
  const fail = (m: string) => { failed = true; issues.push(m); };

  if (!heard.length) fail('No speech was heard.');
  const runs: number[][] = [];
  for (const i of missing) { const last = runs[runs.length - 1]; if (last && last[last.length - 1] === i - 1) last.push(i); else runs.push([i]); }
  for (const run of runs) {
    const text = run.map((i) => expected[i]).join(' ');
    if (run.includes(expected.length - 1)) fail(`The line does not finish: "${text}" is missing at the end.`);
    else if (run.length >= 2 || run.some((i) => /\d/.test(expected[i]))) fail(`Missing words: "${text}".`);
    else issues.push(`A word may be different: "${text}".`);
  }
  if (expected.length && coverage < 0.8) fail(`Only ${Math.round(coverage * 100)}% of the line was heard.`);

  // Said twice: a heard phrase that matched nothing but repeats the phrase just before it.
  const used = new Set(match.filter((j) => j >= 0));
  for (let j = 2; j + 1 < heard.length; j++) if (!used.has(j) && !used.has(j + 1) && heard[j] === heard[j - 2] && heard[j + 1] === heard[j - 1]) { fail(`Words are repeated: "${heard[j]} ${heard[j + 1]}".`); break; }
  const extra = heard.filter((_, j) => !used.has(j));
  if (extra.length >= 3) issues.push(`Extra words were heard: "${extra.join(' ')}".`);
  const spelled = expected.flatMap((e, i) => (match[i] >= 0 && heard[match[i]] !== e ? [`"${e}" sounded like "${heard[match[i]]}"`] : []));
  if (spelled.length) issues.push(`Check pronunciation: ${spelled.join(', ')}.`);

  // Cut off: words timed past the end of the file, or the voice still at full level in the last frames.
  const threshold = quietThreshold(levels);
  const sorted = [...levels].sort((a, b) => a - b);
  const speech = sorted[Math.floor(sorted.length * 0.8)] ?? 0;
  const tail = levels.slice(-4);
  const loudAtEnd = tail.length === 4 && tail.every((l) => l > Math.max(threshold, speech * 0.6));
  const beyond = words.some((w) => w.endMs > durationMs + 300);
  const cutOff = loudAtEnd || beyond;
  if (cutOff) fail('The video ends while the line is still being said.');

  return { verdict: failed ? 'failed' : issues.some((i) => !i.startsWith('Check pronunciation')) ? 'unsure' : 'passed', issues, heard: words.map((w) => w.text).join(' '), coverage: Math.round(coverage * 100) / 100, cutOff };
}

/** Where a phrase of the line starts in the sound, in milliseconds; null when it was not heard as written. */
export function phraseStartMs(phrase: string, words: Word[]): number | null {
  const want = tokens(phrase);
  const heard = words.flatMap((w) => tokens(w.text).map((t) => ({ t, at: w.startMs })));
  for (let i = 0; want.length && i + want.length <= heard.length; i++) if (want.every((t, k) => heard[i + k].t === t || near(t, heard[i + k].t))) return heard[i].at;
  return null;
}

/** The moments (in the sound) where a clause or sentence of the line ends: where a picture can change without cutting a thought in half. */
export function clauseEnds(expectedLine: string, words: Word[]): number[] {
  const parts = expectedLine.split(/\s+/).flatMap((w) => tokens(w).map((t, i, all) => ({ t, ends: i === all.length - 1 && /[.,!?;:]$/.test(w) })));
  const heard = words.flatMap((w) => tokens(w.text).map((t) => ({ t, w })));
  const match = align(parts.map((p) => p.t), heard.map((h) => h.t));
  const marked = parts.flatMap((p, i) => (p.ends && match[i] >= 0 ? [heard[match[i]].w.endMs] : []));
  return [...new Set([...marked, ...words.filter((w) => /[.,!?]$/.test(w.text)).map((w) => w.endMs)])].sort((a, b) => a - b);
}
