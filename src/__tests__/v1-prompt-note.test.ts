import { describe, it, expect, vi } from 'vitest';
vi.mock('@/db', () => ({ db: {} }));
import { stripLeadingNote } from '@/services/video-workflow';

describe('a remark ahead of the prompt', () => {
  it('is removed, and a prompt without one is left as it is', () => {
    const prompt = '**Scene 1 - 4s**\n\n**Character**\nA person.';
    expect(stripLeadingNote(`Note: the line fits 4 seconds, so this uses 4.\n\n${prompt}`)).toBe(prompt);
    expect(stripLeadingNote(`**Note:** shorter works better.\n\n${prompt}`)).toBe(prompt);
    expect(stripLeadingNote(prompt)).toBe(prompt);
    expect(stripLeadingNote('**Dialogue**\n"Note: this is spoken."')).toBe('**Dialogue**\n"Note: this is spoken."');
  });
});
