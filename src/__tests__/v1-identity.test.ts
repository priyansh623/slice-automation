/** The Nano Banana Pro adapter sends the two images and returns the picture. The provider is faked: this says nothing about output quality. */
import { describe, it, expect } from 'vitest';
import { nanoBananaReplacer, registerIdentityProvider } from '@/lib/broll-v1/nano-banana';
import { getIdentityReplacer } from '@/lib/broll-v1/identity';
import type { ImageRequest } from '@/providers/useapi/interface';

describe('character replacement adapter', () => {
  it('uploads both images, asks once with the documented fields, and downloads the result', async () => {
    const uploads: string[] = []; const asked: ImageRequest[] = [];
    const replacer = nanoBananaReplacer({
      uploadReferenceImage: async (p) => { uploads.push(p.contentType); return { mediaGenerationId: `media-${uploads.length}` }; },
      generateImage: async (r) => { asked.push(r); return { url: 'https://flow-content.google/image/x', mediaGenerationId: 'out' }; },
    }, 'a@b.test', async () => new Response('picture', { headers: { 'content-type': 'image/png' } }));
    const out = await replacer.replace({ template: Buffer.from([0x89, 1]), identity: Buffer.from([0xff, 0xd8]), correlationId: 'c1' });
    expect(uploads).toEqual(['image/png', 'image/jpeg']);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ model: 'nano-banana-pro', aspectRatio: '9:16', count: 1, reference_1: 'media-1', reference_2: 'media-2', replyRef: 'c1' });
    expect(out.image.toString()).toBe('picture');
  });
  it('stays off unless the environment asks for it', () => {
    expect(registerIdentityProvider({} as never, {})).toBe(false);
    expect(getIdentityReplacer()).toBeNull();
  });
});
