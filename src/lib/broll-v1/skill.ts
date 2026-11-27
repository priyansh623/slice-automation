/**
 * The boundary for the B-roll recommendation skill, which has NOT been provided yet. There is no default logic here on purpose: until a recommender is
 * registered, nothing is recommended. The skill decides what to place; this application only checks that what it names exists and places it.
 */
export interface BrollSkillInput {
  script: string;
  scenes: Array<{ sceneNumber: number; dialogue: string; durationMs: number }>;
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
