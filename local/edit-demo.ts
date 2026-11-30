// The earlier real takes, edited with two real library clips placed by hand on their phrases. Free: no Claude or generation request.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { inArray } from 'drizzle-orm';
import { db } from '../src/db';
import { brollClips } from '../src/db/schema.pg';
import { getStorage } from '../src/lib/object-store';
import { decodePcm, frameLevels, whisperTranscriber } from '../src/lib/edit/audio';
import { keepSegments, mapTime } from '../src/lib/edit/pauses';
import { phraseStartMs } from '../src/lib/edit/verify';
import { addBroll, checkFinal, joinScenes, renderScene } from '../src/lib/edit/render';

const takes = ['screen-1/1795813944919-gen-3.mp4', 'screen-2/1795814076196-gen-4.mp4'];
// scene, phrase it covers, library clip, where in the clip to start, how long
const picks = [{ scene: 0, phrase: 'this card', clip: 38, from: 1000, ms: 1500 }, { scene: 1, phrase: 'just tap', clip: 69, from: 2000, ms: 1900 }];

async function main() {
  fs.mkdirSync('local/data/edit', { recursive: true });
  const scenes: Array<{ file: string; startMs: number; durationMs: number; words: Awaited<ReturnType<typeof whisperTranscriber>>; segments: ReturnType<typeof keepSegments> }> = [];
  let at = 0;
  for (const [i, t] of takes.entries()) {
    const input = `local/data/storage/videos/${t}`;
    const pcm = decodePcm(input);
    const words = await whisperTranscriber(pcm);
    const segments = keepSegments(frameLevels(pcm));
    const out = renderScene(input, `local/data/edit/demo-${i}.mov`, segments);
    scenes.push({ file: out.file, startMs: at, durationMs: out.durationMs, words, segments });
    at += out.durationMs;
  }
  joinScenes(scenes.map((s) => s.file), 'local/data/edit/demo-base.mp4');
  const clips = await db.select().from(brollClips).where(inArray(brollClips.id, picks.map((p) => p.clip)));
  const overlays = [];
  for (const [i, p] of picks.entries()) {
    const s = scenes[p.scene];
    const file = `local/data/edit/demo-broll-${p.clip}`;
    fs.writeFileSync(file, await getStorage().download('uploads', clips.find((c) => c.id === p.clip)!.storagePath));
    const startMs = Math.min(s.startMs + mapTime(s.segments, phraseStartMs(p.phrase, s.words) ?? 0), s.startMs + s.durationMs - p.ms);
    console.log(`clip ${p.clip} on "${p.phrase}": ${(startMs / 1000).toFixed(2)}s to ${((startMs + p.ms) / 1000).toFixed(2)}s`);
    overlays.push({ id: i + 1, track: 0, startMs, endMs: startMs + p.ms, sourceStartMs: p.from, file });
  }
  addBroll('local/data/edit/demo-base.mp4', 'local/data/edit/with-broll.mp4', overlays, 21);
  console.log(JSON.stringify(checkFinal('local/data/edit/with-broll.mp4', at)));
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
