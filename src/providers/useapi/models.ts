/**
 * What each useapi.net Google Flow video model accepts, as documented at https://useapi.net/docs/api-google-flow-v1/post-google-flow-videos
 * (read 2026-11-23). Nothing here is assumed: a duration or option that the page does not list is not allowed, so a request that the provider would
 * reject is refused BEFORE it is queued (and before anything is spent).
 *
 *  - `omni-flash-1.2`  duration: any whole number of seconds 3-15 for text / reference / image-to-video (11-15 need a paid plan); start+end frames 3-10.
 *  - `omni-flash`      duration: 4, 6, 8 or 10. (Omni 1.1; the page says it is retired on 2026-12-05 and from then runs as omni-flash-1.2.)
 *  - `veo-3.1-*`       text/image/start-end: 4, 6 or 8 (4 and 6 Ultra only); reference-to-video: 8 only.
 *  - aspectRatio: only 'landscape' | 'portrait' for every model. resolution: '360p' | '720p' (Omni only; default 720p). There is NO 1080p option on this
 *    endpoint: a 1080p file comes from the separate POST /videos/upscale step, which this integration does not call (it is a second paid job).
 *  - `count` 1-4, `referenceImage_1..10` (Omni 1.2; 1..3 on Veo), `async: true` returns a job id at once, `replyRef` / `replyUrl` for correlation.
 *  - There is no idempotency key and no per-account concurrency figure in the documentation.
 */
export type FlowMode = 'reference' | 'text' | 'image' | 'startEnd';

export interface FlowModelCapability {
  id: string;
  /** Allowed durations in seconds for the mode, or null when the mode is not allowed at all. */
  durations: (mode: FlowMode) => readonly number[] | null;
  resolutions: readonly string[];
  /** Durations that need a paid plan (the provider rejects them otherwise). Documented, so they can be shown, never silently dropped. */
  paidOnlyDurations?: readonly number[];
}

const range = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

export const FLOW_MODELS: Record<string, FlowModelCapability> = {
  'omni-flash-1.2': { id: 'omni-flash-1.2', durations: (m) => (m === 'startEnd' ? range(3, 10) : range(3, 15)), resolutions: ['360p', '720p'], paidOnlyDurations: range(11, 15) },
  'omni-flash': { id: 'omni-flash', durations: () => [4, 6, 8, 10], resolutions: ['360p', '720p'] },
  'veo-3.1-fast': { id: 'veo-3.1-fast', durations: (m) => (m === 'reference' ? [8] : [4, 6, 8]), resolutions: [] },
  'veo-3.1-quality': { id: 'veo-3.1-quality', durations: (m) => (m === 'reference' ? [8] : [4, 6, 8]), resolutions: [] },
  'veo-3.1-lite': { id: 'veo-3.1-lite', durations: (m) => (m === 'reference' ? [8] : [4, 6, 8]), resolutions: [] },
  'veo-3.1-lite-low-priority': { id: 'veo-3.1-lite-low-priority', durations: (m) => (m === 'reference' ? [8] : [4, 6, 8]), resolutions: [] },
};

export const DEFAULT_FLOW_MODEL = 'omni-flash-1.2';
export const flowModel = (): string => process.env.VIDEO_DEFAULT_MODEL || DEFAULT_FLOW_MODEL;
/** What the provider is asked for. 720p is the documented default; nothing larger exists on this endpoint (see the note above). */
export const flowResolution = (): string => process.env.VIDEO_RESOLUTION || '720p';

export type DurationCheck = { ok: true } | { ok: false; reason: string };

/** Whether `seconds` is a duration the model documents for reference-image-to-video. Unknown models are refused rather than guessed. */
export function checkDuration(model: string, seconds: number, mode: FlowMode = 'reference'): DurationCheck {
  const cap = FLOW_MODELS[model];
  if (!cap) return { ok: false, reason: `The video model "${model}" is not one this integration knows, so its durations cannot be checked.` };
  if (!Number.isInteger(seconds)) return { ok: false, reason: 'A duration must be a whole number of seconds.' };
  const allowed = cap.durations(mode);
  if (!allowed) return { ok: false, reason: `${model} does not support this kind of request.` };
  if (!allowed.includes(seconds)) return { ok: false, reason: `${model} accepts ${allowed.length > 6 ? `${allowed[0]} to ${allowed[allowed.length - 1]}` : allowed.join(', ')} seconds for this request (got ${seconds}).` };
  return { ok: true };
}
