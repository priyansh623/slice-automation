// One picture of the character B-roll used: scene-pack template, generated image, video frame. Read only, no paid request.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import ffmpeg from 'ffmpeg-static';
import { getStorage } from '../src/lib/object-store';

const base = '00000000-0000-4000-8000-000000000001/b6277f25-386c-435d-ab7a-71a86a70a3d0.png';
const rows = [['studio/assets/7cadd59e-8fe8-5a3e-9f16-5fc4700cc79c.png', 'broll-v1/5/11-identity.png', 'broll-v1/take-5.mp4'], ['studio/assets/a1e40c17-08af-504e-800e-80826c6bfd4f.png', 'broll-v1/5/12-identity.png', 'broll-v1/take-6.mp4'], ['studio/assets/f6c1be82-de12-53d7-adae-cc5fdd1729e0.png', 'broll-v1/5/17-identity.png', 'broll-v1/take-8.mp4'], ['studio/assets/c1e98c97-c2d5-5d66-a588-421e90a8b5a7.png', 'broll-v1/5/14-identity.png', 'broll-v1/take-7.mp4']];
const tile = (b: Buffer) => sharp(b).resize(270, 480, { fit: 'contain', background: '#fff' }).toBuffer();
const label = (text: string, w: number) => Buffer.from(`<svg width="${w}" height="40"><rect width="100%" height="100%" fill="#fff"/><text x="8" y="27" font-family="Helvetica" font-size="19" fill="#111">${text}</text></svg>`);
async function main() {
  const s = getStorage();
  const layers: Array<{ input: Buffer; left: number; top: number }> = [];
  ['Your character image', 'Scene Pack template', 'Your face put in', 'Video frame'].forEach((t, i) => layers.push({ input: label(t, 270), left: i * 280, top: 0 }));
  layers.push({ input: await tile(await s.download('uploads', base)), left: 0, top: 40 });
  for (const [i, [template, identity, video]] of rows.entries()) {
    const top = 40 + i * 520;
    layers.push({ input: label(['1. at 0.2s (Scene 1)', '2. at 7.6s (Scene 2)', '3. at 19.7s (cafe)', '4. at 37.4s (app)'][i], 270), left: 0, top: i === 0 ? 540 : top + 200 });
    layers.push({ input: await tile(await s.download('uploads', template)), left: 280, top });
    layers.push({ input: await tile(await s.download('uploads', identity)), left: 560, top });
    fs.writeFileSync('local/data/edit/char.mp4', await s.download('videos', video));
    execFileSync(ffmpeg!, ['-v', 'error', '-y', '-ss', '1.5', '-i', 'local/data/edit/char.mp4', '-frames:v', '1', 'local/data/edit/char.png']);
    layers.push({ input: await tile(fs.readFileSync('local/data/edit/char.png')), left: 840, top });
  }
  await sharp({ create: { width: 1110, height: 40 + rows.length * 520 - 40, channels: 3, background: '#fff' } }).composite(layers).jpeg({ quality: 85 }).toFile('local/data/edit/character-brolls.jpg');
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
