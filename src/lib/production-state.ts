/**
 * The product-facing state of a project, derived from the internal job states. Pure (no database, no provider): the route reads the rows, this decides.
 *
 *   Screen 1 (project creation and Scene 1 review)            Screen 2 `stage` (production, review, approval, upscaling, final video)
 *     creating · analysing · analysis_failed                     generating_scenes · scene_review · waiting_for_approvals · all_approved
 *     generating_candidates · some_candidates_ready              upscaling · upscale_failed · compiling · compile_failed · final_ready
 *     all_candidates_ready · candidates_partially_failed
 *     candidates_failed · regenerating · approved
 *
 * APPROVAL IS EXPLICIT. A scene is approved only when `approvedGenerationId` points at one of its finished generations. A finished generation is never
 * treated as approved because it is the latest or the only one; a scene with finished, unapproved generations is `review` (it needs a person).
 * Internal statuses (queued, submitting, submit_unknown, pending, processing, downloading, completed, failed, cancelled) are mapped, never exposed one-to-one.
 */
import { isActiveStatus, isGeneratingStatus } from '@/lib/generation-status';

export interface GenInput { id: number; screenId: number; status: string; durationSeconds: number | null; batchId: number | null; error: string | null; createdAt: number }
export interface UpscaleInput { generationId: number; status: string; error: string | null }
export interface SceneInput { id: number; number: number; position: number; approvedGenerationId: number | null; hasPrompt: boolean; promptTask: string | null }
export interface CompileInput { id: number; status: string; version: number | null; error: string | null; sourceResolution: string | null; method: string | null }
export interface StateInput {
  productionStartedAt: number | null;
  /** The project-wide approval gate is open (every active scene has an explicitly approved, finished generation): video_projects.approved_all_at. */
  approvedAll: boolean;
  analysisJob: string | null;            // status of the script analysis job, if any
  scenes: SceneInput[];
  gens: GenInput[];
  upscales: UpscaleInput[];
  compile: CompileInput | null;          // the latest compilation
  finalUpscale: boolean;
}

export type SceneState = 'waiting' | 'preparing' | 'queued' | 'generating' | 'review' | 'approved' | 'upscaling' | 'upscale_failed' | 'ready' | 'failed' | 'needs_confirmation';
export type GenerationStatus = 'none' | 'queued' | 'generating' | 'ready' | 'failed' | 'needs_confirmation';
export type ApprovalStatus = 'not_ready' | 'awaiting_approval' | 'approved';
export interface SceneStatus {
  sceneId: number; sceneNumber: number; state: SceneState;
  generationStatus: GenerationStatus;
  approvalStatus: ApprovalStatus;
  /** What goes into the final video: the explicitly approved generation (null until a person approves one). */
  selectedGenerationId: number | null;
  approvedGenerationId: number | null;
  /** The 1080p upscale of the approved generation: null (not started) | in_progress | completed | failed. */
  upscaleStatus: 'in_progress' | 'completed' | 'failed' | null;
  resolution: '720p' | '1080p' | null; error: string | null;
}

/** Error text that is safe to show: no provider job ids, URLs or tokens, and not unbounded. */
export function publicError(message: string | null | undefined): string | null {
  if (!message) return null;
  return message.replace(/https?:\/\/\S+/g, '').replace(/\bBearer\s+\S+/gi, '').replace(/\b(sk|key|tok|token)[-_][A-Za-z0-9_-]{4,}\b/gi, '').replace(/\buse-?api(\.net)?\b/gi, 'the video provider').replace(/\b(provider )?job[ -]?[A-Za-z0-9_-]{6,}\b/gi, 'the provider job').replace(/\s+/g, ' ').trim().slice(0, 240) || null;
}

const activeTask = (s: string | null) => s === 'pending' || s === 'processing';

/** The generation selected for a scene: ONLY the approved one. There is no fallback to "the latest completed". */
export function selectedOf(scene: SceneInput): number | null {
  return scene.approvedGenerationId ?? null;
}

export function sceneStatuses(i: StateInput): SceneStatus[] {
  const ordered = [...i.scenes].sort((a, b) => a.position - b.position);
  return ordered.map((s) => {
    const mine = i.gens.filter((g) => g.screenId === s.id);
    const approvedGen = s.approvedGenerationId && mine.some((g) => g.id === s.approvedGenerationId && g.status === 'completed') ? s.approvedGenerationId : null;
    const finished = mine.some((g) => g.status === 'completed');
    const latest = [...mine].sort((a, b) => b.id - a.id)[0];
    const generationStatus: GenerationStatus = mine.some((g) => isGeneratingStatus(g.status)) ? 'generating' : mine.some((g) => g.status === 'queued') ? 'queued'
      : mine.some((g) => g.status === 'submit_unknown') ? 'needs_confirmation' : finished ? 'ready' : latest?.status === 'failed' ? 'failed' : 'none';
    const ups = approvedGen ? i.upscales.filter((u) => u.generationId === approvedGen && u.status !== 'cancelled') : [];
    const upDone = ups.some((u) => u.status === 'completed');
    const upActive = ups.some((u) => isActiveStatus(u.status));
    const upFailed = !upDone && !upActive && ups.some((u) => u.status === 'failed');
    const upscaleStatus: SceneStatus['upscaleStatus'] = upDone ? 'completed' : upActive ? 'in_progress' : upFailed ? 'failed' : null;
    let state: SceneState; let error: string | null = null;
    if (approvedGen) {
      if (!i.finalUpscale) state = 'ready';
      else if (!i.approvedAll) state = 'approved';                                  // approved, waiting for the other scenes: nothing is upscaled yet
      else if (upDone) state = 'ready';
      else if (upFailed) { state = 'upscale_failed'; error = ups.find((u) => u.status === 'failed')?.error ?? null; }
      else state = 'upscaling';
    } else if (generationStatus === 'generating') state = 'generating';
    else if (generationStatus === 'queued') state = 'queued';
    else if (generationStatus === 'needs_confirmation') { state = 'needs_confirmation'; error = mine.find((g) => g.status === 'submit_unknown')?.error ?? null; }
    else if (finished) state = 'review';
    else if (generationStatus === 'failed') { state = 'failed'; error = latest?.error ?? null; }
    else if (activeTask(s.promptTask) || (i.productionStartedAt && !s.hasPrompt)) state = 'preparing';
    else state = i.productionStartedAt ? 'preparing' : 'waiting';
    const approvalStatus: ApprovalStatus = approvedGen ? 'approved' : finished ? 'awaiting_approval' : 'not_ready';
    return {
      sceneId: s.id, sceneNumber: s.number, state, generationStatus, approvalStatus, selectedGenerationId: approvedGen, approvedGenerationId: approvedGen, upscaleStatus,
      resolution: approvedGen && upDone ? '1080p' : approvedGen ? '720p' : null, error: publicError(error),
    };
  });
}

export type Screen1State = 'creating' | 'analysing' | 'analysis_failed' | 'generating_candidates' | 'some_candidates_ready' | 'all_candidates_ready' | 'candidates_partially_failed' | 'candidates_failed' | 'regenerating' | 'approved';
export type Stage = 'scene1_review' | 'generating_scenes' | 'scene_review' | 'waiting_for_approvals' | 'all_approved' | 'upscaling' | 'upscale_failed' | 'compiling' | 'compile_failed' | 'final_ready';

export function screen1State(i: StateInput): Screen1State {
  const ordered = [...i.scenes].sort((a, b) => a.position - b.position);
  const first = ordered[0];
  if (!first) return i.analysisJob === 'failed' ? 'analysis_failed' : activeTask(i.analysisJob) || i.analysisJob === 'completed' ? 'analysing' : 'creating';
  if (first.approvedGenerationId) return 'approved';
  const g = i.gens.filter((x) => x.screenId === first.id);
  const active = g.filter((x) => isActiveStatus(x.status)); const done = g.filter((x) => x.status === 'completed'); const failed = g.filter((x) => x.status === 'failed');
  if (active.length) {
    const latestBatch = Math.max(...g.map((x) => x.batchId ?? 0));
    const latestDone = done.some((x) => (x.batchId ?? 0) === latestBatch);
    if (done.length && !latestDone && g.some((x) => (x.batchId ?? 0) < latestBatch)) return 'regenerating';
    return done.length ? 'some_candidates_ready' : 'generating_candidates';
  }
  if (done.length) return failed.length ? 'candidates_partially_failed' : 'all_candidates_ready';
  if (failed.length) return 'candidates_failed';
  return 'generating_candidates';
}

/** The project's stage after Scene 1 is approved. Approval comes first: no upscale or final video is shown for a project whose approvals are not all in. */
export function stageOf(i: StateInput, scenes: SceneStatus[]): Stage {
  if (!i.productionStartedAt) return 'scene1_review';
  const c = i.compile;
  if (!i.approvedAll) {
    const busy = scenes.some((s) => s.state === 'preparing' || s.state === 'queued' || s.state === 'generating');
    const reviewable = scenes.some((s) => s.state === 'review');
    return busy ? (reviewable ? 'scene_review' : 'generating_scenes') : 'waiting_for_approvals';
  }
  if (i.finalUpscale) {
    if (scenes.some((s) => s.state === 'upscale_failed') && !scenes.some((s) => s.state === 'upscaling')) return 'upscale_failed';
    if (scenes.some((s) => s.state !== 'ready')) return 'upscaling';
  }
  if (c && c.status === 'completed') return 'final_ready';
  if (c && (c.status === 'pending' || c.status === 'processing')) return 'compiling';
  if (c && c.status === 'failed') return 'compile_failed';
  return 'all_approved';
}

export function deriveProduction(i: StateInput) {
  const scenes = sceneStatuses(i);
  const phase: 'screen1' | 'screen2' = i.productionStartedAt ? 'screen2' : 'screen1';
  const stage = stageOf(i, scenes);
  const approved = scenes.filter((s) => s.approvalStatus === 'approved').length;
  const upscale = { enabled: i.finalUpscale, done: scenes.filter((s) => s.upscaleStatus === 'completed').length, total: scenes.filter((s) => s.approvalStatus === 'approved').length, active: scenes.filter((s) => s.state === 'upscaling').length, failed: scenes.filter((s) => s.state === 'upscale_failed').length };
  return {
    phase, stage, screen1: screen1State(i), screen2: phase === 'screen2' ? stage : null,
    approvals: { total: scenes.length, approved, allApproved: i.approvedAll, waitingForSceneNumbers: scenes.filter((s) => s.approvalStatus !== 'approved').map((s) => s.sceneNumber) },
    scenes, upscale,
    compilation: i.compile && i.approvedAll ? { id: i.compile.id, state: i.compile.status === 'completed' ? 'ready' : i.compile.status === 'failed' ? 'failed' : 'compiling', version: i.compile.version, resolution: i.compile.status === 'completed' ? (i.compile.sourceResolution ?? null) : null, method: i.compile.method, error: publicError(i.compile.error) } : null,
  };
}
