import { describe, expect, it } from 'vitest';
import { verifyDialogue, phraseStartMs, tokens } from '@/lib/edit/verify';
import { coversCut, keepSegments, keptMs, mapTime, placeInserts, placeOverCuts, snapEnd } from '@/lib/edit/pauses';
import type { Word } from '@/lib/edit/audio';

const say = (text: string): Word[] => text.split(' ').map((t, i) => ({ text: t, startMs: 200 + i * 200, endMs: 380 + i * 200 }));
/** 20 ms frames: loud between the given millisecond ranges. */
const sound = (total: number, ...loud: Array<[number, number]>) => Array.from({ length: total / 20 }, (_, i) => (loud.some(([a, b]) => i * 20 >= a && i * 20 < b) ? 0.2 : 0.001));
const LINE = 'Get up to 3% cashback on your UPI spends today';
const levels = sound(4000, [200, 2400]);

describe('dialogue check', () => {
  it('passes the full line, however punctuation and symbols are written', () => {
    expect(verifyDialogue(LINE, say('Get up to 3 percent cashback on your UPI spends today.'), levels).verdict).toBe('passed');
    expect(tokens('₹1,000 off, three times')).toEqual(['1000', 'off', '3', 'times']);
  });
  it('fails a missing ending, a missing phrase, a wrong number and a repeat', () => {
    expect(verifyDialogue(LINE, say('Get up to 3% cashback on your UPI spends'), levels).verdict).toBe('failed');
    expect(verifyDialogue(LINE, say('Get up to 3% on your UPI spends today'), levels).verdict).toBe('unsure');
    expect(verifyDialogue(LINE, say('Get up to 3% your UPI spends today'), levels).verdict).toBe('failed');
    expect(verifyDialogue(LINE, say('Get up to 5% cashback on your UPI spends today'), levels).verdict).toBe('failed');
    expect(verifyDialogue(LINE, say('Get up to 3% cashback get up to 3% cashback on your UPI spends today'), levels).verdict).not.toBe('passed');
  });
  it('fails a video that ends while the voice is still going, and flags a differently spelled brand without failing it', () => {
    expect(verifyDialogue(LINE, say(LINE), sound(2400, [200, 2400])).cutOff).toBe(true);
    const brand = verifyDialogue('Download the slice app', say('Download the slise app'), levels);
    expect(brand.verdict).toBe('passed');
    expect(brand.issues.join()).toContain('pronunciation');
  });
});

describe('cuts and B-roll timing', () => {
  const segments = keepSegments(sound(8000, [1000, 3000], [3300, 4000], [6000, 7000]));
  it('trims the ends, keeps a short pause, shortens a long one and never cuts sound', () => {
    expect(segments).toHaveLength(2);
    expect(segments[0].startMs).toBeLessThanOrEqual(900);
    expect(segments[0].endMs).toBeGreaterThanOrEqual(4100);
    expect(segments[1].startMs).toBeLessThanOrEqual(5850);
    expect(keptMs(segments)).toBeLessThan(5000);
    expect(keptMs(segments)).toBeGreaterThan(3700);
  });
  it('moves a moment with the cuts, and keeps inserts inside the video without overlaps', () => {
    expect(mapTime(segments, 0)).toBe(0);
    expect(mapTime(segments, 5000)).toBe(segments[0].endMs - segments[0].startMs);
    expect(placeInserts([{ id: 1, startMs: 0, durationMs: 3000 }, { id: 2, startMs: 2000, durationMs: 3000 }, { id: 3, startMs: 3900, durationMs: 2000 }], 4200).map((o) => [o.id, o.startMs, o.durationMs])).toEqual([[1, 0, 2000], [2, 2000, 2200]]);
    expect(phraseStartMs('UPI spends', say(LINE))).toBe(1600);
  });
});

describe('no flashes, natural ends', () => {
  const rows = (out: Array<{ id: number; startMs: number; durationMs: number }>) => out.map((o) => [o.id, o.startMs, o.startMs + o.durationMs]);
  it('joins two inserts with only a flash of the face between them', () => {
    expect(rows(placeInserts([{ id: 1, startMs: 1000, durationMs: 1300, maxMs: 5000 }, { id: 2, startMs: 2400, durationMs: 1200, maxMs: 3000 }, { id: 3, startMs: 4200, durationMs: 1800, maxMs: 4000 }], 20_000)))
      .toEqual([[1, 1000, 2400], [2, 2400, 4200], [3, 4200, 6000]]);
  });
  it('starts the second earlier when the first picture has run out, and cuts back when neither can stretch', () => {
    expect(rows(placeInserts([{ id: 1, startMs: 0, durationMs: 3000, maxMs: 3000 }, { id: 2, startMs: 3600, durationMs: 1500, maxMs: 4000 }], 20_000))).toEqual([[1, 0, 3000], [2, 3000, 5100]]);
    expect(rows(placeInserts([{ id: 1, startMs: 0, durationMs: 3000, maxMs: 3000 }, { id: 2, startMs: 3600, durationMs: 1500, maxMs: 1500 }], 20_000))).toEqual([[1, 0, 2100], [2, 3600, 5100]]);
  });
  it('leaves a person\'s own placement alone and ends on the nearest break that fits', () => {
    expect(rows(placeInserts([{ id: 1, startMs: 0, durationMs: 2000, fixed: true }, { id: 2, startMs: 2500, durationMs: 2000, fixed: true }], 20_000))).toEqual([[1, 0, 2000], [2, 2500, 4500]]);
    expect(snapEnd(1000, 1800, 4000, [1500, 2600, 3400, 9000])).toBe(2600);
    expect(snapEnd(1000, 1800, 4000, [9000])).toBe(2800);
  });
  it('brings the face back instead of joining a long stretch', () => {
    const many = [0, 1, 2, 3, 4, 5].map((i) => ({ id: i + 1, startMs: 10_000 + i * 1800, durationMs: 1800, maxMs: 4000 }));
    const out = placeInserts(many, 60_000);
    let run = 0;
    for (let i = 0; i < out.length; i++) {
      const gap = i ? out[i].startMs - (out[i - 1].startMs + out[i - 1].durationMs) : 99_999;
      expect(gap === 0 || gap >= 1500).toBe(true);
      run = gap === 0 ? run + out[i].durationMs : out[i].durationMs;
      expect(run).toBeLessThanOrEqual(7000);
    }
    expect(out.length).toBeGreaterThanOrEqual(3);
  });
});

describe('scene changes are hidden by B-roll', () => {
  it('stretches a clip that ends at the change, and starts one early that comes just after it', () => {
    const before = placeOverCuts([{ id: 1, startMs: 3000, durationMs: 2000, maxMs: 4500 }], 20_000, [5000], [5900]);
    expect([before[0].startMs, before[0].startMs + before[0].durationMs]).toEqual([3000, 5900]);
    const after = placeOverCuts([{ id: 1, startMs: 6200, durationMs: 1800, maxMs: 3000 }], 20_000, [5000], []);
    expect(coversCut(after, 5000)).toBe(true);
    expect(after[0].startMs + after[0].durationMs).toBeGreaterThan(6200);      // still there when its words are spoken
  });
  it('never moves a person\'s clip, reaches for a far one or loses an insert', () => {
    const fixed = [{ id: 1, startMs: 3000, durationMs: 2000, maxMs: 4500, fixed: true }];
    expect(placeOverCuts(fixed, 20_000, [5000], [])).toEqual(placeInserts(fixed, 20_000));
    const far = [{ id: 1, startMs: 12_000, durationMs: 2000, maxMs: 4000 }];
    expect(placeOverCuts(far, 20_000, [5000], [])).toEqual(placeInserts(far, 20_000));
  });
});
