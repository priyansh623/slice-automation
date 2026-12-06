import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { zip } from '@/lib/zip';

it('makes a zip that an ordinary unzip opens, with every file intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'));
  try {
    const a = Buffer.from('scene one'); const b = Buffer.alloc(300_000, 7);
    const parts: Uint8Array[] = [];
    for await (const part of zip([{ name: 'Scene 01.mp4', read: async () => a }, { name: 'Scene 02.mp4', read: async () => b }])) parts.push(part);
    fs.writeFileSync(path.join(dir, 's.zip'), Buffer.concat(parts));
    execFileSync('unzip', ['-q', 's.zip'], { cwd: dir });
    expect([fs.readFileSync(path.join(dir, 'Scene 01.mp4')).equals(a), fs.readFileSync(path.join(dir, 'Scene 02.mp4')).equals(b)]).toEqual([true, true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
