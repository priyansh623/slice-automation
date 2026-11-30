/** In a shared bucket nothing outside the V1 prefix can be written or deleted; existing objects are only read. The S3 client is faked. */
import { describe, it, expect } from 'vitest';
import { R2Provider } from '@/lib/object-store/r2-provider';
import type { S3Client } from '@aws-sdk/client-s3';

const existing = new Set(['library/clip.mp4', 'v1-local/mine.mp4']);
const sent: Array<[string, string]> = [];
const client = { send: async (c: { constructor: { name: string }; input: { Key: string } }) => {
  sent.push([c.constructor.name, c.input.Key]);
  if (c.constructor.name === 'HeadObjectCommand' && !existing.has(c.input.Key)) throw Object.assign(new Error('missing'), { name: 'NotFound' });
  return { Body: { transformToByteArray: async () => new Uint8Array([1]) }, ContentLength: 1 };
} } as unknown as S3Client;
const r2 = new R2Provider({ accountId: 'a', accessKeyId: 'k', secretAccessKey: 's', buckets: { videos: 'videos', uploads: 'uploads' }, keyPrefix: 'v1-local/' }, client);
const changes = () => sent.filter(([c]) => ['PutObjectCommand', 'DeleteObjectCommand'].includes(c)).map(([, k]) => k);

describe('shared bucket isolation', () => {
  it('prefixes every write and delete, even for a key that exists outside the prefix', async () => {
    await r2.put('videos', 'library/clip.mp4', Buffer.from('x'), { contentType: 'video/mp4', upsert: true });
    await r2.delete('videos', 'library/clip.mp4');
    expect(changes()).toEqual(['v1-local/library/clip.mp4', 'v1-local/library/clip.mp4']);
  });
  it('reads its own object first and falls back to the existing one', async () => {
    sent.length = 0;
    await r2.download('videos', 'mine.mp4'); await r2.download('videos', 'library/clip.mp4');
    expect(sent.filter(([c]) => c === 'GetObjectCommand').map(([, k]) => k)).toEqual(['v1-local/mine.mp4', 'library/clip.mp4']);
    expect(changes()).toEqual([]);
  });
});
