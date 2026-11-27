import { describe, it, expect } from 'vitest';
import { noticeAction } from '@/lib/v1/notice-action';

describe('notification buttons', () => {
  const done = { productionStarted: true, hasVideo: true };
  it('sends every type to the screen it is about', () => {
    const paths = ['first_cut_ready', 'cut_ready', 'cut_failed', 'take_ready', 'take_failed', 'export_ready', 'export_failed', 'something_new'].map((type) => noticeAction({ type, message: 'Scene 2' }, done).path);
    expect(paths).toEqual(['review', 'review', 'scenes', 'scenes', 'scenes', 'review', 'review', '']);
  });
  it('follows where the project is, and opens B-rolls for a B-roll failure', () => {
    expect(noticeAction({ type: 'take_failed', message: 'Scene 1 failed' }, { productionStarted: false, hasVideo: false }).path).toBe('scene1');
    expect(noticeAction({ type: 'take_failed', message: 'Scene 3 failed' }, { productionStarted: true, hasVideo: false }).path).toBe('progress');
    expect(noticeAction({ type: 'take_failed', message: 'A character B-roll could not be made' }, done).path).toBe('broll');
  });
});
