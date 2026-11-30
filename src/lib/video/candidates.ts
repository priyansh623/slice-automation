/**
 * Choosing the durations of a candidate batch. THE RULE IS PROVISIONAL: the exact way the three durations are derived from the recommended one belongs to
 * the updated UGC skill, which has not been provided yet. Nothing in the generation system depends on this function: a caller can pass any durations
 * (the API takes them explicitly), and every duration is checked against what the model documents before anything is queued.
 *
 * Until the rule is final this returns [shorter, recommended, longer] using a configurable step (CANDIDATE_DURATION_DELTA_SECONDS, default 2 s),
 * kept inside the model's documented range. The step is not the current 4/6/8/10 rule and does not assume it.
 */
import { FLOW_MODELS, flowModel } from '@/providers/useapi/models';

export function planCandidateDurations(recommendedSeconds: number, opts: { deltaSeconds?: number; model?: string } = {}): number[] {
  const delta = opts.deltaSeconds ?? (Number.isFinite(Number(process.env.CANDIDATE_DURATION_DELTA_SECONDS)) && Number(process.env.CANDIDATE_DURATION_DELTA_SECONDS) > 0 ? Number(process.env.CANDIDATE_DURATION_DELTA_SECONDS) : 2);
  const allowed = FLOW_MODELS[opts.model ?? flowModel()]?.durations('reference') ?? [recommendedSeconds];
  const lo = Math.min(...allowed); const hi = Math.max(...allowed);
  const clamp = (n: number) => Math.max(lo, Math.min(hi, n));
  return [...new Set([clamp(recommendedSeconds - delta), clamp(recommendedSeconds), clamp(recommendedSeconds + delta)])];
}
