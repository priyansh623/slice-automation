/** Where a notification's button goes. One rule per notification type; an unknown type still opens the project. */
export interface NoticeLike { type: string; message: string }
export interface ProjectStage { productionStarted: boolean; hasVideo: boolean }

export function noticeAction(n: NoticeLike, stage: ProjectStage): { label: string; path: '' | 'scene1' | 'progress' | 'review' | 'scenes' | 'broll' } {
  const scenes = !stage.productionStarted ? { label: 'Review Scene 1', path: 'scene1' as const } : stage.hasVideo ? { label: 'Review scenes', path: 'scenes' as const } : { label: 'View progress', path: 'progress' as const };
  switch (n.type) {
    case 'first_cut_ready': case 'cut_ready': case 'export_failed': return { label: 'Review video', path: 'review' };
    case 'export_ready': return { label: 'View export', path: 'review' };
    case 'take_ready': return scenes;
    case 'take_failed': return /B-roll/i.test(n.message) ? { label: 'Open B-rolls', path: 'broll' } : scenes;
    case 'cut_failed': return scenes;
    default: return { label: 'View project', path: '' };
  }
}
