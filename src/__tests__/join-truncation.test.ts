import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs'; import * as os from 'node:os'; import * as path from 'node:path';
import { decodeEncodedVideoStream } from '@/providers/useapi/provider';

const stream = (chunks: string[]) => new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } });
const out = () => path.join(os.tmpdir(), `join-test-${Math.random().toString(36).slice(2)}.mp4`);
const b64 = Buffer.from('a complete little video').toString('base64');

describe('joined video answer', () => {
  it('writes the whole video when the answer is complete, however it is chunked', async () => {
    const p = out();
    const text = `{"jobId":"x","encodedVideo":"${b64}","status":"ok"}`;
    const r = await decodeEncodedVideoStream(stream(text.match(/.{1,7}/g)!), p);
    expect(fs.readFileSync(p).toString()).toBe('a complete little video');
    expect(r.bytes).toBe(23);
  });
  it('refuses an answer that was cut off instead of keeping a shortened video', async () => {
    await expect(decodeEncodedVideoStream(stream([`{"encodedVideo":"${b64.slice(0, 12)}`]), out())).rejects.toThrow('incomplete');
  });
});
