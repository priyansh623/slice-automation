/**
 * Is a Scene Pack image the same set-up as the project's character image? A character B-roll made from such a template looks like the talking scene
 * itself. Compared on the picture's own background: the upper part and both side edges, where the person is not, as colour in a coarse grid.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';

const W = 18;
const H = 32;
export type Signature = number[];

export async function signature(image: Buffer): Promise<Signature> {
  const { data } = await sharp(image).rotate().flatten({ background: '#ffffff' }).resize(W, H, { fit: 'cover' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const out: number[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (y >= H * 0.28 && !(y < H * 0.6 && (x < 3 || x >= W - 3))) continue;
    for (let c = 0; c < 3; c++) out.push(data[(y * W + x) * 3 + c]);
  }
  return out;
}

/** 1 = the same background, 0 = nothing alike. */
export function likeness(a: Signature, b: Signature): number {
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
  return Math.max(0, 1 - total / a.length / 80);
}

/** At or above this, the template is the talking scene again. On the current library the lookalikes score 0.93 to 0.99 and the next image 0.69. */
export const LOOKALIKE_AT = 0.82;

/**
 * The scene images that look like the character image. Each image is measured once and remembered in a small file (BROLL_INDEX_PATH), so only new
 * uploads are ever read again; they are noticed on the next run.
 */
export async function findLookalikes(
  character: Buffer, images: Array<{ id: number; storageKey: string; thumbKey: string | null }>,
  read: (key: string) => Promise<Buffer>, indexPath = process.env.BROLL_INDEX_PATH || './local/data/broll-index.json',
): Promise<Set<number>> {
  let index: Record<string, Signature> = {};
  try { index = JSON.parse(fs.readFileSync(indexPath, 'utf8')); } catch { /* first run, or unreadable: measured again */ }
  const base = await signature(character);
  const out = new Set<number>();
  let changed = false;
  for (const i of images) {
    const key = i.thumbKey ?? i.storageKey;
    if (!index[key]) {
      try { index[key] = await signature(await read(key)); changed = true; }
      // An image that cannot be measured cannot be shown to differ: it is left out.
      catch (err) { console.warn(`[broll-skill] could not measure image ${i.id}:`, (err as Error).message); out.add(i.id); continue; }
    }
    if (likeness(base, index[key]) >= LOOKALIKE_AT) out.add(i.id);
  }
  // The index only saves re-measuring next time: a read-only disk (a hosted worker) must not stop the recommendation.
  if (changed) {
    try { fs.mkdirSync(path.dirname(indexPath), { recursive: true }); fs.writeFileSync(indexPath, JSON.stringify(index)); }
    catch (err) { console.warn(`[broll-skill] could not save the image index at ${indexPath}:`, (err as Error).message); }
  }
  return out;
}
