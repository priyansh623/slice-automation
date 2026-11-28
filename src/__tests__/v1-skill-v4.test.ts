import { describe, it, expect, vi } from 'vitest';
vi.mock('@/db', () => ({ db: {} }));
import { getSkill, v4Seconds, v4TakeDurations } from '@/lib/skills';
import { parsePlan, scene1Durations } from '@/services/scene-production';

describe('the v4 skill', () => {
  it('is the supplied text, and the older versions are untouched', () => {
    expect(getSkill('v4')).toContain('# UGC Video Prompt Skill — Slice-first');
    expect(getSkill('v4')).toContain('## B-roll handoff');
    expect(getSkill('v2')).not.toContain('## B-roll handoff');
  });
  it('measures lengths from characters and makes takes two seconds either side, within 3 to 15', () => {
    expect([48, 70, 95, 120, 150, 190].map((n) => v4Seconds('a'.repeat(n)))).toEqual([4, 6, 8, 10, 12, 15]);
    expect([v4TakeDurations(8), v4TakeDurations(4), v4TakeDurations(15), scene1Durations(6, 'v4'), scene1Durations(6)]).toEqual([[6, 8, 10], [3, 4, 6], [13, 15], [4, 6, 8], [4, 6, 8]]);
  });
  it('sets planned lengths itself', () => {
    const line = 'b'.repeat(150);
    const answer = JSON.stringify({ scenes: [{ dialogue: line, durationSeconds: 6, prompt: 'p' }] });
    expect(parsePlan(answer, `Hi. ${line}`, 'Hi.', 'v4')[0].durationSeconds).toBe(12);
  });
});
