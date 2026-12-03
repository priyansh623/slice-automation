/** The longest line, in characters, for a clip of 4, 6, 8, 10 and 12 seconds. Longer lines get 15. Apart from the skill texts, so a page can use it. */
export type ClipLengths = Record<'4' | '6' | '8' | '10' | '12', number>;
export const CLIP_SECONDS = ['4', '6', '8', '10', '12'] as const;
