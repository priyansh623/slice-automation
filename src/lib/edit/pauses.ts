/**
 * Which parts of a scene to keep. Only stretches that are quiet in the sound itself are removed (speech-to-text word times stretch over pauses, so
 * they are not used to cut), with a margin around all sound, and a pause is shortened, never closed.
 */
import { FRAME_MS, quietThreshold } from './audio';

export interface Segment { startMs: number; endMs: number }
export const VIDEO_FPS = 30;
const LEAD_MS = 150;
const TAIL_MS = 300;
/** A pause longer than this is shortened to KEPT; anything shorter is left as spoken. */
const LONG_PAUSE_MS = 700;
const KEPT_PAUSE_MS = 400;

const frame = (ms: number) => Math.round(Math.round((ms / 1000) * VIDEO_FPS) * (1000 / VIDEO_FPS) * 1000) / 1000;

export function keepSegments(levels: number[]): Segment[] {
  const total = levels.length * FRAME_MS;
  const threshold = quietThreshold(levels);
  const sound: Segment[] = [];
  levels.forEach((l, i) => {
    if (l <= threshold) return;
    const at = i * FRAME_MS;
    const last = sound[sound.length - 1];
    if (last && at - last.endMs <= LONG_PAUSE_MS) last.endMs = at + FRAME_MS;
    else sound.push({ startMs: at, endMs: at + FRAME_MS });
  });
  if (!sound.length) return [{ startMs: 0, endMs: frame(total) }];
  return sound.map((s, i) => ({
    startMs: frame(Math.max(0, s.startMs - (i === 0 ? LEAD_MS : KEPT_PAUSE_MS / 2))),
    endMs: frame(Math.min(total, s.endMs + (i === sound.length - 1 ? TAIL_MS : KEPT_PAUSE_MS / 2))),
  })).filter((s) => s.endMs > s.startMs);
}

export const keptMs = (segments: Segment[]): number => segments.reduce((t, s) => t + s.endMs - s.startMs, 0);

/** Where a moment of the original scene lands after the cuts. A moment inside a removed stretch lands where the cut is. */
export function mapTime(segments: Segment[], ms: number): number {
  let out = 0;
  for (const s of segments) {
    if (ms < s.startMs) return out;
    if (ms <= s.endMs) return out + ms - s.startMs;
    out += s.endMs - s.startMs;
  }
  return out;
}

/** Shorter than this between two inserts and the talking scene only flashes: they are joined instead. */
export const MIN_BETWEEN_MS = 1500;
export const MIN_INSERT_MS = 1200;
/** The opening of the video stays on the face. */
export const HOOK_MS = 2000;
/** Inserts back to back may cover the face this long at most. */
export const MAX_RUN_MS = 6000;

/** An end for an insert at a natural break: the one nearest to the planned length, long enough to be seen and no longer than the picture lasts. */
export function snapEnd(startMs: number, plannedMs: number, maxMs: number, breaks: number[]): number {
  const wanted = startMs + plannedMs;
  const usable = breaks.filter((b) => b >= startMs + MIN_INSERT_MS && b <= startMs + maxMs);
  return usable.length ? usable.reduce((best, b) => (Math.abs(b - wanted) < Math.abs(best - wanted) ? b : best)) : startMs + Math.min(plannedMs, maxMs);
}

export interface Insert { id: number; startMs: number; durationMs: number; /** longest this picture can be shown */ maxMs?: number; /** set by a person: never moved or resized to close a gap */ fixed?: boolean; /** it hides a scene change, so this much of it has to be shown */ leastMs?: number }

/**
 * Final windows on the finished video's clock: inside the video, in order, never on top of each other, and never leaving the talking scene to flash
 * between two of them. A short gap is closed by holding the first longer, then by starting the second earlier; if neither picture is long enough the
 * first is cut back until the face is on screen for long enough. One that would be too short to see is left out.
 */
export function placeInserts<T extends Insert>(inserts: T[], totalMs: number): T[] {
  // First leave out what could never be seen long enough, so leaving it out cannot open a new gap afterwards.
  const out: T[] = [];
  for (const raw of [...inserts].sort((a, b) => a.startMs - b.startMs || a.id - b.id)) {
    const o = { ...raw, startMs: Math.max(0, Math.round(raw.startMs)), durationMs: Math.round(Math.min(raw.durationMs, raw.maxMs ?? Infinity)) };
    const min = o.fixed ? 500 : MIN_INSERT_MS;
    const prev = out[out.length - 1];
    if (totalMs - o.startMs < min || o.durationMs < min || (prev && o.startMs - prev.startMs < (prev.fixed ? 500 : MIN_INSERT_MS))) continue;
    out.push(o);
  }
  let runStart = 0;                                           // where the current stretch without the face began
  for (let i = 0; i < out.length; i++) {
    const o = out[i];
    if (i === 0 || o.startMs - (out[i - 1].startMs + out[i - 1].durationMs) > 0) runStart = o.startMs;
    const next = out[i + 1];
    const edge = next ? next.startMs : totalMs;
    o.durationMs = Math.min(o.durationMs, edge - o.startMs);
    let gap = edge - (o.startMs + o.durationMs);
    if (gap >= MIN_BETWEEN_MS || (!next && gap <= 0)) continue;
    // Joining must not hide the face for too long: past that, the face gets a proper return before the next insert.
    if (next && !o.fixed && next.startMs + Math.min(next.durationMs, next.leastMs ?? MIN_INSERT_MS) - runStart > MAX_RUN_MS) {
      const shorter = next.startMs - MIN_BETWEEN_MS - o.startMs;
      if (shorter >= MIN_INSERT_MS) o.durationMs = Math.min(o.durationMs, shorter);
      else if (!next.fixed) { out.splice(i + 1, 1); i--; }
      continue;
    }
    if (gap <= 0) continue;
    if (!o.fixed) { const more = Math.max(0, Math.min(gap, (o.maxMs ?? o.durationMs) - o.durationMs)); o.durationMs += more; gap -= more; }
    if (gap && next && !next.fixed) { const more = Math.max(0, Math.min(gap, (next.maxMs ?? next.durationMs) - next.durationMs)); next.startMs -= more; next.durationMs += more; gap -= more; }
    if (gap && next && !o.fixed) o.durationMs -= MIN_BETWEEN_MS - gap;
  }
  return out.filter((o) => o.durationMs >= 500);
}

/** A scene change is hidden when no face shows this long on either side of it. */
export const CUT_MARGIN_MS = 300;
const CUT_SIDE_MS = 400;
const MAX_COVER_MS = 4000;
/** The furthest a picture may be taken from the words it was chosen for. */
const MAX_COVER_SHIFT_MS = 2000;

export function coversCut(placed: Insert[], cutMs: number): boolean {
  let seen = cutMs - CUT_MARGIN_MS;
  for (const o of [...placed].sort((a, b) => a.startMs - b.startMs)) if (o.startMs <= seen + 1) seen = Math.max(seen, o.startMs + o.durationMs);
  return seen >= cutMs + CUT_MARGIN_MS;
}

/**
 * placeInserts, with B-roll over the scene changes so the jump between two takes is not seen. For each change the insert that stays closest to its words
 * is stretched or moved across it, ending on a break in speech when its picture lasts that long. What a person placed is never moved, and a change with
 * nothing suitable near it is left as it is.
 */
export function placeOverCuts<T extends Insert>(inserts: T[], totalMs: number, cuts: number[], breaks: number[]): T[] {
  let current = inserts;
  let placed = placeInserts(current, totalMs);
  const hidden: number[] = [];
  for (const cut of cuts) {
    if (coversCut(placed, cut)) { hidden.push(cut); continue; }
    const options = current.filter((o) => !o.fixed).flatMap((o) => {
      const max = Math.min(o.maxMs ?? o.durationMs, MAX_COVER_MS);
      const earliest = Math.max(HOOK_MS, cut + CUT_SIDE_MS - max);
      const latest = cut - CUT_SIDE_MS;
      if (earliest > latest) return [];
      const startMs = Math.min(Math.max(o.startMs, earliest), latest);
      const least = Math.min(startMs + max, Math.max(cut + CUT_SIDE_MS, o.startMs + CUT_SIDE_MS));
      const endMs = breaks.filter((b) => b >= least && b <= startMs + max).sort((a, b) => a - b)[0] ?? least;
      const away = Math.max(0, startMs - o.startMs, o.startMs + CUT_SIDE_MS - endMs);
      return away > MAX_COVER_SHIFT_MS ? [] : [{ insert: { ...o, startMs, durationMs: endMs - startMs, leastMs: endMs - startMs }, cost: away + (endMs - startMs) / 10 }];
    }).sort((a, b) => a.cost - b.cost);
    for (const { insert } of options) {
      const trial = current.map((o) => (o.id === insert.id ? insert : o));
      const result = placeInserts(trial, totalMs);
      if (result.length < placed.length || ![...hidden, cut].every((c) => coversCut(result, c))) continue;
      current = trial; placed = result; hidden.push(cut);
      break;
    }
  }
  return placed;
}
