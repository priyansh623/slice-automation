/** Real FFmpeg on tiny pictures: two inserts back to back must not let one frame of the talking scene through between them. */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ffmpeg from 'ffmpeg-static';
import { compositeOverlaysSync } from '@/worker/compilation-overlay';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-'));
const make = (name: string, colour: string, seconds: number) => {
  const out = path.join(dir, name);
  const r = spawnSync(ffmpeg!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=72x128:r=30:d=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return out;
};

describe('back-to-back B-roll', () => {
  it('shows no base frame between or inside the inserts, whatever the times', () => {
    const base = make('base.mp4', 'red', 6);
    const green = make('green.mp4', 'green', 2);                      // exactly as long as its window needs: nothing to spare
    const blue = make('blue.mp4', 'blue', 4);
    const out = path.join(dir, 'out.mp4');
    // Times that do not fall on frame boundaries, as speech times never do.
    compositeOverlaysSync(base, out, [
      { id: 1, track: 0, startMs: 1017, endMs: 3017, sourceStartMs: 0, file: green, hold: true },
      { id: 2, track: 0, startMs: 3017, endMs: 4711, sourceStartMs: 500, file: blue, hold: true },
    ], 23);
    const raw = spawnSync(ffmpeg!, ['-v', 'error', '-i', out, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 24 }).stdout;
    const colours = Array.from({ length: raw.length / 3 }, (_, i) => { const [r, g, b] = [raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]]; return r > g && r > b ? 'R' : g > b ? 'G' : 'B'; }).join('');
    expect(colours).toMatch(/^R+G+B+R+$/);
    expect(colours.indexOf('G')).toBe(31);
    expect(colours.lastIndexOf('B')).toBe(140);
  }, 60_000);
});
