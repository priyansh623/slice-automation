/**
 * Putting the project's character into an existing B-roll template. NOT PROVEN: no provider has been shown to replace the person while keeping the
 * scene, so no real adapter is switched on. A paid test, approved by the owner, comes first.
 */
export interface IdentityReplacer {
  readonly name: string;
  replace(input: { template: Buffer; identity: Buffer; correlationId: string }): Promise<{ image: Buffer; contentType: string }>;
}

/** The documented request for POST /v1/google-flow/images (read 2026-11-27). The prompt wording and the answer's shape are untested. */
export function nanoBananaProRequest(input: { templateMediaId: string; identityMediaId: string; correlationId: string }) {
  return {
    model: 'nano-banana-pro', aspectRatio: '9:16', count: 1,
    reference_1: input.templateMediaId, reference_2: input.identityMediaId,
    prompt: 'Replace the face of the person in image 1 with the face of the person in image 2. Keep everything else in image 1 exactly as it is: pose, clothing, setting, framing, lighting and action.',
    replyRef: input.correlationId,
  };
}

let replacer: IdentityReplacer | null = null;
export const setIdentityReplacer = (r: IdentityReplacer | null): void => { replacer = r; };
/** null means "not available": character B-roll stays queued and nothing else waits for it. */
export const getIdentityReplacer = (): IdentityReplacer | null => replacer;
