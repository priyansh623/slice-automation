/**
 * The boundary for the B-roll recommendation skill (./recommender.ts, registered by the worker). Until a recommender is registered, nothing is
 * recommended. The skill decides what to place; this application only checks that what it names exists and places it.
 */
export interface BrollSkillInput {
  script: string;
  scenes: Array<{ sceneNumber: number; dialogue: string; durationMs: number; context?: string }>;
  /** The project's character, as the person described them. */
  character?: string;
  /** Where the project's character image is stored (uploads). Not part of what is written to the model as text. */
  characterImagePath?: string;
}
export interface BrollRecommendation {
  sceneNumber: number;
  kind: 'generic' | 'character';
  /** Generic: the library clip's id. Character: the reference repository image's id. */
  assetId: number;
  /** From the start of that scene. */
  startMs: number;
  durationMs: number;
  category?: string;
  /** Character only: what the person in the template is doing, used to describe the video. */
  action?: string;
  /** Anything else the skill returns is kept as it is. */
  details?: Record<string, unknown>;
}
export interface BrollRecommender { recommend(input: BrollSkillInput): Promise<BrollRecommendation[]> }

let recommender: BrollRecommender | null = null;
export const setBrollRecommender = (r: BrollRecommender | null): void => { recommender = r; };
export const getBrollRecommender = (): BrollRecommender | null => recommender;
