import { describe, it, expect, vi } from 'vitest';
vi.mock('@/db', () => ({ db: {} }));
import { getSkill, oneTakePrompt, scenePromptOnly, secondsFor, v4Seconds, v4TakeDurations } from '@/lib/skills';
import { parsePlan, scene1Durations } from '@/services/scene-production';

describe('the v4 skill', () => {
  it('is the supplied text, and the older versions are untouched', () => {
    expect(getSkill('v4')).toContain('# UGC Video Prompt Skill — Slice-first');
    expect(getSkill('v4')).toContain('## B-roll handoff');
    expect(getSkill('v2')).not.toContain('## B-roll handoff');
  });
  it('measures lengths from characters and makes takes two seconds either side, within 3 to 15', () => {
    expect([48, 70, 95, 120, 150, 190].map((n) => v4Seconds('a'.repeat(n)))).toEqual([4, 6, 8, 10, 12, 15]);
    expect([v4TakeDurations(8), v4TakeDurations(4), v4TakeDurations(15), scene1Durations(6, true), scene1Durations(6)]).toEqual([[6, 8, 10], [3, 4, 6], [13, 15], [4, 6, 8], [4, 6, 8]]);
  });
  it('keeps only the recommended take out of an answer holding three', () => {
    const take = (n: number, extra = '') => `## Take ${n} — ${n + 2} sec${extra}\n\n**Scene 1 — 0:00 (${n + 2} sec)**\n\n**Dialogue**\n"take ${n}"\n\n---\n\n`;
    const answer = `**Reference flag:** blur the logo.\n\n---\n\n${take(1)}${take(2, ' (RECOMMENDED / MAIN TAKE)')}${take(3)}`;
    expect(oneTakePrompt(answer)).toBe('**Scene 1 — 0:00 (4 sec)**\n\n**Dialogue**\n"take 2"');
    expect(oneTakePrompt('**Scene 2**\n\nplain')).toBe('**Scene 2**\n\nplain');
  });
  it('keeps only the prompt when a skill wraps it in code blocks with a split table and reminders', () => {
    const answer = '```\nScene 1 (Hook) → 10 sec\n```\n\n**Scene 1 — 0:00 to 0:10 (10 sec)**\n\n```\nCharacter\nA man.\n\nAudio\nClose.\n```\n\nUpload the reference image.';
    expect(scenePromptOnly(answer)).toBe('Character\nA man.\n\nAudio\nClose.');
    expect(scenePromptOnly(oneTakePrompt(answer))).toBe('Character\nA man.\n\nAudio\nClose.');
    expect(scenePromptOnly('plain')).toBe('plain');
  });
  it('sizes a clip from the skill\'s own lengths', () => {
    const lengths = { 4: 62, 6: 92, 8: 112, 10: 160, 12: 190 };
    expect([60, 90, 100, 132, 150, 185, 300].map((n) => secondsFor('a'.repeat(n), lengths))).toEqual([4, 6, 8, 10, 10, 12, 15]);
  });
  it('sets planned lengths itself', () => {
    const line = 'b'.repeat(150);
    const answer = JSON.stringify({ scenes: [{ dialogue: line, durationSeconds: 6, prompt: 'p' }] });
    expect(parsePlan(answer, `Hi. ${line}`, 'Hi.', v4Seconds)[0].durationSeconds).toBe(12);
  });
});
