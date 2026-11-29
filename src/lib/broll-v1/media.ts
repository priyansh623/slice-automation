/** Small JPEG pictures of library assets for the model to look at. Originals are only read. An asset that cannot be read returns nothing. */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { getStorage } from '@/lib/object-store';
import type { CatalogueClip, CatalogueImage } from './catalogue';

/** Where in a clip each frame is taken, as a share of its length. The last is near the end, where an action usually completes. */
export const FRAME_POINTS = [0.1, 0.35, 0.6, 0.9];

export interface BrollMedia {
  clipFrames(clip: CatalogueClip): Promise<string[]>;
  imagePreview(image: CatalogueImage): Promise<string[]>;
}

const small = async (bytes: Buffer) => (await sharp(bytes).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 70 }).toBuffer()).toString('base64');
const warn = (what: string, err: unknown) => console.warn(`[broll-skill] could not read ${what}:`, (err as Error).message);

export const libraryMedia: BrollMedia = {
  async clipFrames(clip) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broll-frames-'));
    try {
      const file = path.join(dir, 'clip');
      fs.writeFileSync(file, await getStorage().download('uploads', clip.storagePath));
      const length = clip.durationSeconds ?? 3;
      const frames: string[] = [];
      for (const [i, at] of FRAME_POINTS.entries()) {
        const out = path.join(dir, `${i}.jpg`);
        await promisify(execFile)(ffmpegPath!, ['-y', '-ss', (length * at).toFixed(2), '-i', file, '-frames:v', '1', out], { timeout: 30_000 });
        if (fs.existsSync(out)) frames.push(await small(fs.readFileSync(out)));
      }
      return frames;
    } catch (err) { warn(`clip ${clip.id}`, err); return []; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },
  async imagePreview(image) {
    try { return [await small(await getStorage().download('uploads', image.thumbKey ?? image.storageKey))]; }
    catch (err) { warn(`image ${image.id}`, err); return []; }
  },
};
