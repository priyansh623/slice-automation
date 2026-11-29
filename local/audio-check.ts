// Measurable stand-ins for listening: what is said, the gap and level at each scene join, sudden jumps (clicks), and peaks.
import { decodePcm, frameLevels, whisperTranscriber, SAMPLE_RATE } from '../src/lib/edit/audio';
async function main() {
  const [file, ...joins] = process.argv.slice(2);
  const pcm = decodePcm(file);
  const levels = frameLevels(pcm);
  console.log('heard:', (await whisperTranscriber(pcm)).map((w) => w.text).join(' '));
  const db = (x: number) => Math.round(20 * Math.log10(x + 1e-9));
  for (const at of joins.map(Number)) {
    const i = Math.round(at / 20);
    let before = 0; while (before < i && levels[i - 1 - before] < 0.01) before++;
    let after = 0; while (i + after < levels.length && levels[i + after] < 0.01) after++;
    const quiet = (a: number, b: number) => db(levels.slice(a, b).sort((x, y) => x - y)[Math.floor((b - a) / 4)]);
    console.log(`join ${(at / 1000).toFixed(2)}s: pause ${before * 20} ms + ${after * 20} ms; room tone before ${quiet(i - 25, i)} dB, after ${quiet(i, i + 25)} dB`);
  }
  let jump = 0, peak = 0;
  for (let i = 1; i < pcm.length; i++) { jump = Math.max(jump, Math.abs(pcm[i] - pcm[i - 1])); peak = Math.max(peak, Math.abs(pcm[i])); }
  console.log(`peak ${db(peak)} dB, largest sample jump ${jump.toFixed(2)}, ${(pcm.length / SAMPLE_RATE).toFixed(2)} s`);
}
main();
