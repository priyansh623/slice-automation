/**
 * Prepares a library clip for use as an overlay: reads the library original (never modified), makes a silent 720x1280 / 30 fps project
 * copy in our own storage, probes it, and marks the overlay ready. A failure marks only that overlay failed (with a message the page
 * shows, and a Retry); the Flow project and earlier compilations are untouched.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { and, asc, eq, isNull, lt, or } from 'drizzle-orm';
import { db } from '../db';
import { brollClips, videoOverlays } from '../db/schema.pg';
import { getStorage } from '../lib/object-store';
import { overlaysEnabled } from '../lib/overlays/service';
import { makeWorkDir, normaliseOverlayClipSync } from './compilation-overlay';

/** A claim older than this belongs to a worker that died; the overlay is picked up again (preparing is idempotent). */
export const INGEST_CLAIM_STALE_MS = 10 * 60 * 1000;

export interface IngestDeps {
  readLibrary: (storagePath: string) => Promise<Buffer>;
  writeProject: (key: string, body: Buffer) => Promise<void>;
  now: () => number;
  /** Between two attempts. */
  wait?: (ms: number) => Promise<void>;
}
const ATTEMPTS = 3;
const TRANSFER_MS = 60_000;
const inTime = <T>(work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The file transfer took too long.')), TRANSFER_MS); })]).finally(() => clearTimeout(timer));
};

/** After a restart: clips the last process had started on are free again. Only the process that prepares them calls this. */
export async function releaseClaimedClips(): Promise<void> {
  await db.update(videoOverlays).set({ claimedAt: null }).where(and(eq(videoOverlays.status, 'preparing'), eq(videoOverlays.kind, 'generic')));
}

const defaultDeps = (): IngestDeps => ({
  readLibrary: (p) => getStorage().download('uploads', p),
  writeProject: async (key, body) => { await getStorage().put('videos', key, body, { contentType: 'video/mp4' }); },
  now: () => Date.now(),
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
});

/** Handles at most one overlay per call. Returns true if it did something (the loop then comes straight back). */
export async function processOverlayIngest(deps: IngestDeps = defaultDeps()): Promise<boolean> {
  if (!overlaysEnabled()) return false;
  const now = deps.now();
  const [candidate] = await db.select().from(videoOverlays)
    .where(and(eq(videoOverlays.status, 'preparing'), eq(videoOverlays.kind, 'generic'), or(isNull(videoOverlays.claimedAt), lt(videoOverlays.claimedAt, now - INGEST_CLAIM_STALE_MS))))
    .orderBy(asc(videoOverlays.id)).limit(1);
  if (!candidate) return false;
  const claimed = await db.update(videoOverlays).set({ claimedAt: now })
    .where(and(eq(videoOverlays.id, candidate.id), eq(videoOverlays.status, 'preparing'), candidate.claimedAt == null ? isNull(videoOverlays.claimedAt) : eq(videoOverlays.claimedAt, candidate.claimedAt)))
    .returning({ id: videoOverlays.id });
  if (claimed.length === 0) return true;

  const dir = await makeWorkDir(`ingest-${candidate.id}`);
  try {
    if (candidate.brollClipId == null) throw new Error('This overlay has no library clip.');
    const [clip] = await db.select({ storagePath: brollClips.storagePath }).from(brollClips).where(eq(brollClips.id, candidate.brollClipId)).limit(1);
    if (!clip) throw new Error('The library clip was removed.');
    const input = path.join(dir, 'in.bin');
    const output = path.join(dir, 'out.mp4');
    const key = `overlays/${candidate.videoProjectId}/${candidate.id}-${now}.mp4`;
    // A dropped connection or a busy moment must not cost the clip.
    const prepareClip = async (attempt: number): Promise<Awaited<ReturnType<typeof normaliseOverlayClipSync>>> => {
      try {
        await fs.writeFile(input, await inTime(deps.readLibrary(clip.storagePath)));
        const made = await normaliseOverlayClipSync(input, output);
        await inTime(deps.writeProject(key, await fs.readFile(output)));
        return made;
      }
      catch (err) {
        if (attempt >= ATTEMPTS) throw err;
        console.warn(`[overlay-ingest] Overlay ${candidate.id}, attempt ${attempt}:`, (err as Error).message.slice(0, 200));
        await deps.wait?.(attempt * 5_000);
        return prepareClip(attempt + 1);
      }
    };
    const r = await prepareClip(1);
    // Only completes if the overlay still wants this clip (it may have been replaced or removed while we worked).
    const done = await db.update(videoOverlays).set({ status: 'ready', assetStoragePath: key, assetWidth: r.width, assetHeight: r.height, assetDurationMs: r.durationMs, errorMessage: null, claimedAt: null, updatedAt: deps.now() })
      .where(and(eq(videoOverlays.id, candidate.id), eq(videoOverlays.status, 'preparing'), eq(videoOverlays.brollClipId, candidate.brollClipId))).returning({ id: videoOverlays.id });
    if (done.length === 0) console.warn(`[overlay-ingest] Overlay ${candidate.id} changed while it was being prepared; the result was discarded`);
    else console.log(`[overlay-ingest] Overlay ${candidate.id} ready (${r.width}x${r.height}, ${r.durationMs} ms, ${r.bytes} bytes)`);
  } catch (err) {
    await db.update(videoOverlays).set({ status: 'failed', claimedAt: null, errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 500), updatedAt: deps.now() })
      .where(and(eq(videoOverlays.id, candidate.id), eq(videoOverlays.status, 'preparing')));
    console.error(`[overlay-ingest] Overlay ${candidate.id} failed:`, err);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return true;
}
