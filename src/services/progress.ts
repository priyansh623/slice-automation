/**
 * One read for the progress screen: every task of a V1 project with its state, attempt and error, grouped into five rows. States are stages, never
 * percentages. `active` says whether anything is still moving, so a screen can stop asking.
 */
import { and, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { db } from '@/db';
import { notifications, brollRecommendations, characterBrollTakes, promptGenerationTasks, videoCompilations, videoGenerations, videoOverlays, videoProjects, videoScreens } from '@/db/schema.pg';
import { autoEditEnabled } from '@/services/auto-edit-gate';
import { publicError } from '@/lib/production-state';

export type TaskState = 'queued' | 'generating' | 'saving' | 'ready' | 'failed' | 'needs_confirmation';
export interface ProgressTask { key: string; row: 'script' | 'scenes' | 'check' | 'broll' | 'overlay' | 'video' | 'export'; label: string; state: TaskState; attempt: number; error: string | null }

const STATE: Record<string, TaskState> = { queued: 'queued', pending: 'queued', submitting: 'generating', processing: 'generating', working: 'generating', downloading: 'saving', completed: 'ready', ready: 'ready', placed: 'ready', generating: 'generating', failed: 'failed', missing: 'failed', unplaced: 'failed', cancelled: 'failed', submit_unknown: 'needs_confirmation' };
const stateOf = (s: string): TaskState => STATE[s] ?? 'queued';
const TASK_LABEL: Record<string, string> = { analyze_script: 'Script breakdown', reanalyse_script: 'Script re-reading', scene1_candidates: 'Scene 1 prompt', plan_remaining: 'Planning the remaining scenes', recommend_broll: 'Choosing B-roll', script_change: 'Updating scenes for the new script', extract_brief: 'Creative direction', generate_prompt: 'Scene prompt', generate_prompt_video: 'Scene prompt' };

export interface Notice { id: number; type: string; message: string }
export async function projectProgress(projectId: number): Promise<{ active: boolean; tasks: ProgressTask[]; notices?: Notice[] }> {
  const tasks: ProgressTask[] = [];
  const [project] = await db.select({ workflow: videoProjects.workflow, applyRequestedAt: videoProjects.applyRequestedAt, productionStartedAt: videoProjects.productionStartedAt, autoCompileQueuedAt: videoProjects.autoCompileQueuedAt }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (project?.workflow !== 'v1') return { active: false, tasks };

  const jobs = await db.select().from(promptGenerationTasks).where(and(eq(promptGenerationTasks.videoProjectId, projectId), ne(promptGenerationTasks.taskType, 'prepare_remaining'))).orderBy(desc(promptGenerationTasks.id));   // planning ahead is never waited for
  const seen = new Set<string>();
  for (const j of jobs) {                                   // only the newest of each kind: an earlier failed run that was retried is not a failure now
    const key = `${j.taskType}:${j.videoScreenId ?? ''}`;
    if (seen.has(key)) continue; seen.add(key);
    const runs = jobs.filter((x) => `${x.taskType}:${x.videoScreenId ?? ''}` === key).length;
    tasks.push({ key: `task:${key}`, row: 'script', label: TASK_LABEL[j.taskType] ?? j.taskType, state: j.status === 'processing' ? 'generating' : stateOf(j.status), attempt: runs, error: j.status === 'failed' ? publicError(j.errorMessage) : null });
  }

  const scenes = await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0))).orderBy(videoScreens.position);
  const gens = scenes.length ? await db.select().from(videoGenerations).where(inArray(videoGenerations.videoScreenId, scenes.map((s) => s.id))).orderBy(desc(videoGenerations.id)) : [];
  for (const s of scenes) {
    const mine = gens.filter((g) => g.videoScreenId === s.id);
    const latest = mine[0];
    if (!latest) continue;
    // The scene is ready once it has a take in the video, whatever happens to later ones; a retry in flight is shown as such.
    const busy = mine.find((g) => ['queued', 'submitting', 'pending', 'processing', 'downloading'].includes(g.status));
    const chosen = s.selectedGenerationId ?? s.approvedGenerationId;
    const shown = busy ?? (chosen || mine.some((g) => g.status === 'completed') ? mine.find((g) => g.status === 'completed')! : latest);
    tasks.push({ key: `scene:${s.id}`, row: 'scenes', label: `Scene ${s.screenNumber}`, state: stateOf(shown.status), attempt: (shown.params as { attempt?: number } | null)?.attempt ?? 1, error: shown.status === 'failed' || shown.status === 'submit_unknown' ? publicError(shown.errorMessage) : null });
  }

  // The automatic editor's dialogue check, one line per scene.
  // A video made before the editor was switched on was never checked: no rows for it.
  // Shown when takes have been checked, so the web app does not need the worker's V1_AUTO_EDIT setting to show what the worker did.
  const checked = gens.some((g) => (g.params as { edit?: unknown } | null)?.edit);
  if (project.productionStartedAt && (checked || (autoEditEnabled() && !project.autoCompileQueuedAt))) {
    for (const s of scenes.filter((x) => x.screenNumber > 0)) {
      const chosen = gens.find((g) => g.id === (s.selectedGenerationId ?? s.approvedGenerationId));
      const e = (chosen?.params as { edit?: { verdict: string; line: string; terminal?: string; issues: string[] } } | null)?.edit;
      const current = e && e.line === s.dialogue ? e : undefined;
      const state: TaskState = current?.verdict === 'passed' ? 'ready' : current?.terminal ? 'failed' : current ? 'generating' : 'queued';
      tasks.push({ key: `check:${s.id}`, row: 'check', label: current && state === 'generating' ? `Scene ${s.screenNumber}: generating again` : `Scene ${s.screenNumber} dialogue`, state, attempt: 1, error: current?.terminal ? `Scene ${s.screenNumber}: ${current.terminal}` : null });
    }
  }

  const recs = await db.select().from(brollRecommendations).where(eq(brollRecommendations.videoProjectId, projectId)).orderBy(brollRecommendations.id);
  const takes = recs.length ? await db.select().from(characterBrollTakes).where(inArray(characterBrollTakes.recommendationId, recs.map((r) => r.id))) : [];
  for (const r of recs.filter((x) => x.status !== 'suggested' && x.status !== 'unplaced')) tasks.push({ key: `broll:${r.id}`, row: 'broll', label: r.kind === 'generic' ? 'Library B-roll' : 'Character B-roll', state: stateOf(r.status), attempt: Math.max(1, r.identityAttempts, ...takes.filter((t) => t.recommendationId === r.id).map((t) => t.attempts)), error: r.note });

  // A clip being prepared for the timeline: screens keep asking until it is ready.
  const preparing = await db.select({ id: videoOverlays.id }).from(videoOverlays).where(and(eq(videoOverlays.videoProjectId, projectId), eq(videoOverlays.status, 'preparing')));
  for (const o of preparing) tasks.push({ key: `overlay:${o.id}`, row: 'overlay', label: 'Preparing B-roll', state: 'generating', attempt: 1, error: null });

  const cuts = await db.select().from(videoCompilations).where(eq(videoCompilations.videoProjectId, projectId)).orderBy(desc(videoCompilations.id));
  const video = cuts.find((c) => c.kind !== 'export');
  if (video) tasks.push({ key: `video:${video.id}`, row: 'video', label: (video.status === 'processing' && (video.metrics as { stage?: string } | null)?.stage) || (video.kind === 'first_cut' ? 'First cut' : 'Updated video'), state: video.status === 'processing' ? 'generating' : stateOf(video.status), attempt: 1, error: video.status === 'failed' ? video.errorMessage : null });
  if (project.applyRequestedAt) tasks.push({ key: 'video:waiting', row: 'video', label: 'Updated video, waiting for the work it needs', state: 'queued', attempt: 1, error: null });
  const approved = cuts.find((c) => c.approvedAt);
  if (approved) tasks.push({ key: `export:${approved.id}`, row: 'export', label: 'Export', state: 'ready', attempt: 1, error: null });

  // A B-roll place that is waiting for an unconnected provider is not "moving".
  // Unread notices travel with the progress read, so screens make no second request for them.
  const notices = await db.select({ id: notifications.id, type: notifications.type, message: notifications.message }).from(notifications).where(and(eq(notifications.videoProjectId, projectId), isNull(notifications.readAt))).orderBy(desc(notifications.id)).limit(5);
  // Between the last scene finishing and the worker starting the first cut nothing is "running", yet a video is coming: screens must keep asking.
  const firstCutDue = !!project.productionStartedAt && !video && !tasks.some((t) => (t.row === 'script' || t.row === 'scenes') && (t.state === 'failed' || t.state === 'needs_confirmation'));
  return { ...(notices.length ? { notices } : {}), active: firstCutDue || tasks.some((t) => ['queued', 'generating', 'saving'].includes(t.state) && t.row !== 'broll') || takes.some((t) => ['submitting', 'pending'].includes(t.status))
    // Character B-roll waiting for its image or videos will arrive by itself once a provider is connected: keep asking.
    || recs.some((r) => r.kind === 'character' && r.status === 'generating'), tasks };
}
