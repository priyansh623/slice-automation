/**
 * The character replacement through Nano Banana Pro: upload the repository image and the project's character image, ask for the first with the second's
 * face, download the result. Built to the documented API; the OUTPUT HAS NOT BEEN VALIDATED, so it is off unless IDENTITY_PROVIDER says otherwise.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ImageRequest } from '@/providers/useapi/interface';
import { nanoBananaProRequest, setIdentityReplacer, type IdentityReplacer } from './identity';

export const IDENTITY_PROVIDER = 'useapi-nano-banana-pro';

export interface ImageProvider {
  uploadReferenceImage(p: { imagePath: string; contentType: string; email: string }): Promise<{ mediaGenerationId: string }>;
  generateImage(r: ImageRequest): Promise<{ url: string; mediaGenerationId: string }>;
}

const typeOf = (b: Buffer): [string, string] => (b[0] === 0x89 ? ['image/png', 'png'] : b.subarray(8, 12).toString() === 'WEBP' ? ['image/webp', 'webp'] : ['image/jpeg', 'jpg']);

export function nanoBananaReplacer(provider: ImageProvider, email: string, download: (url: string) => Promise<Response> = fetch): IdentityReplacer {
  const upload = async (bytes: Buffer) => {
    const [contentType, ext] = typeOf(bytes);
    const file = path.join(os.tmpdir(), `identity-${randomUUID()}.${ext}`);
    fs.writeFileSync(file, bytes);
    try { return (await provider.uploadReferenceImage({ imagePath: file, contentType, email })).mediaGenerationId; }
    finally { fs.rmSync(file, { force: true }); }
  };
  return {
    name: IDENTITY_PROVIDER,
    async replace({ template, identity, correlationId }) {
      const made = await provider.generateImage(nanoBananaProRequest({ templateMediaId: await upload(template), identityMediaId: await upload(identity), correlationId }));
      const res = await download(made.url);
      if (!res.ok) throw new Error(`The finished image could not be downloaded (${res.status}).`);
      return { image: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') ?? 'image/png' };
    },
  };
}

/** Switches the adapter on when the environment asks for it and has what it needs. Returns whether it did. */
export function registerIdentityProvider(provider: ImageProvider, env: Record<string, string | undefined> = process.env): boolean {
  if (env.IDENTITY_PROVIDER !== IDENTITY_PROVIDER || !env.GOOGLE_FLOW_EMAIL) return false;
  setIdentityReplacer(nanoBananaReplacer(provider, env.GOOGLE_FLOW_EMAIL));
  return true;
}
