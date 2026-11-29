// Checks and edits the real takes already on this machine. Free: no provider or Claude request.
import * as fs from 'node:fs';
import { decodePcm, frameLevels, whisperTranscriber } from '../src/lib/edit/audio';
import { verifyDialogue } from '../src/lib/edit/verify';
import { keepSegments, keptMs } from '../src/lib/edit/pauses';
import { renderScene, joinScenes, checkFinal } from '../src/lib/edit/render';

const root = 'local/data/storage/videos/';
const line1 = 'I started using this card last month and honestly it changed how I pay.';
const line2 = 'Now I just tap, and I can see every rupee I spend.';
async function main() {
  const takes: Array<[string, string]> = [['screen-1/1795813947794-gen-1.mp4', line1], ['screen-1/1795813961782-gen-2.mp4', line1], ['screen-1/1795813944919-gen-3.mp4', line1], ['screen-2/1795814076196-gen-4.mp4', line2]];
  const kept = new Map<string, ReturnType<typeof keepSegments>>();
  for (const [f, line] of takes) {
    const levels = frameLevels(decodePcm(root + f));
    const v = verifyDialogue(line, await whisperTranscriber(decodePcm(root + f)), levels);
    const seg = keepSegments(levels); kept.set(f, seg);
    console.log(f.slice(-9), v.verdict, v.issues.join(' | '), `\n   ${(levels.length / 50).toFixed(2)}s -> ${(keptMs(seg) / 1000).toFixed(2)}s`, seg.map((s) => `${(s.startMs / 1000).toFixed(2)}-${(s.endMs / 1000).toFixed(2)}`).join(' '));
  }
  fs.mkdirSync('local/data/edit', { recursive: true });
  const parts = [takes[1][0], takes[3][0]].map((f, i) => renderScene(root + f, `local/data/edit/scene${i}.mov`, kept.get(f)!));
  joinScenes(parts.map((p) => p.file), 'local/data/edit/joined.mp4');
  console.log(parts.map((p) => `${p.durationMs}ms in ${p.inputLufs} LUFS`).join(', '));
  console.log(JSON.stringify(checkFinal('local/data/edit/joined.mp4', parts.reduce((t, p) => t + p.durationMs, 0))));
}
(process.argv[2] === "re" ? Promise.resolve().then(() => recheck()) : main());

export async function recheck() {
  for (const [f, line] of [['screen-1/1795813961782-gen-2.mp4', line1], ['screen-1/1795813944919-gen-3.mp4', line1], ['screen-2/1795814076196-gen-4.mp4', line2]]) {
    const out = `local/data/edit/re-${f.slice(-9)}.mov`;
    renderScene(root + f, out, keepSegments(frameLevels(decodePcm(root + f))));
    const v = verifyDialogue(line, await whisperTranscriber(decodePcm(out)), frameLevels(decodePcm(out)));
    console.log('after edit', f.slice(-9), v.verdict, '|', v.heard, '|', v.issues.join(' '));
  }
  const j = await whisperTranscriber(decodePcm('local/data/edit/joined.mp4'));
  console.log('joined:', j.map((w) => w.text).join(' '));
}
