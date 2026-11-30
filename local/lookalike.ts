// Saves the four reference images used, and measures how alike every Scene Pack image is to the character image. Read only.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import sharp from 'sharp';
import { getStorage } from '../src/lib/object-store';
import { loadBrollCatalogue } from '../src/lib/broll-v1/catalogue';
import { signature, likeness } from '../src/lib/broll-v1/lookalike';

async function main() {
  const s = getStorage();
  const refs = [['reference-1-workspace-typing', 7], ['reference-2-workspace-phone', 5], ['reference-3-cafe', 4], ['reference-4-app-screen', 6]] as const;
  const catalogue = await loadBrollCatalogue();
  const base = await signature(await s.download('uploads', '00000000-0000-4000-8000-000000000001/b6277f25-386c-435d-ab7a-71a86a70a3d0.png'));
  const scores: Array<{ id: number; pack: string; score: number; b: Buffer }> = [];
  for (const i of catalogue.images) { const b = await s.download('uploads', i.thumbKey ?? i.storageKey); scores.push({ id: i.id, pack: i.pack, score: likeness(base, await signature(b)), b }); }
  fs.mkdirSync('local/data/edit/refs', { recursive: true });
  for (const [name, n] of refs) { const key = `IMG-00${n}`; const id = (await import('../src/db')).db; void id; const img = catalogue.images.find((x) => x.importKey === key); if (img) fs.writeFileSync(`local/data/edit/refs/${name}.png`, await s.download('uploads', img.storageKey)); }
  scores.sort((a, b) => b.score - a.score);
  const tiles = await Promise.all(scores.map(async (x, i) => ({ input: await sharp(x.b).resize(120, 213, { fit: 'cover' }).composite([{ input: Buffer.from(`<svg width="120" height="22"><rect width="120" height="22" fill="#fff"/><text x="4" y="16" font-family="Helvetica" font-size="14">${x.score.toFixed(2)}</text></svg>`), top: 0, left: 0 }]).toBuffer(), left: (i % 9) * 124, top: Math.floor(i / 9) * 217 })));
  await sharp({ create: { width: 9 * 124, height: Math.ceil(scores.length / 9) * 217, channels: 3, background: '#888' } }).composite(tiles).jpeg({ quality: 80 }).toFile('local/data/edit/likeness.jpg');
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
