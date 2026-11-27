import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { brollCategories, brollClipCategories, brollClips } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';
import { brollWriteProvider, getStorage } from '@/lib/object-store';
import { clipForViewer } from '@/lib/broll-access';
import { makeWorkDir, stillToClip } from '@/worker/compilation-overlay';

export const maxDuration = 60;
const IMAGE_KEY = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;
const MAX_BYTES = 20 * 1024 * 1024;

/**
 * A picture used as B-roll: the image the browser uploaded (see /uploads/init) becomes a 5 s still video, which is stored and listed in the library
 * like any other clip, under the chosen category. Asking again for the same image returns the same clip.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const body = (await req.json().catch(() => ({}))) as { path?: unknown; title?: unknown; categoryId?: unknown };
  const source = typeof body.path === 'string' ? body.path : '';
  if (!source.startsWith(`${auth.user.id}/`) || !IMAGE_KEY.test(source.slice(auth.user.id.length + 1))) return NextResponse.json({ error: 'That is not an image you uploaded.' }, { status: 403 });
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  if (!title || !Number.isInteger(body.categoryId)) return NextResponse.json({ error: 'title and categoryId are required' }, { status: 400 });
  const [category] = await db.select({ id: brollCategories.id }).from(brollCategories).where(eq(brollCategories.id, body.categoryId as number)).limit(1);
  if (!category) return NextResponse.json({ error: 'Unknown category.' }, { status: 422 });

  const key = `${auth.user.id}/broll/${path.basename(source).replace(/\.[^.]+$/, '')}.mp4`;
  const [existing] = await db.select().from(brollClips).where(eq(brollClips.storagePath, key)).limit(1);
  const storage = getStorage();
  const answer = async (row: typeof brollClips.$inferSelect, status: number) => NextResponse.json(clipForViewer(row, { categoryCount: 1, brands: [], signedUrl: await storage.signedReadUrl('uploads', row.storagePath, 3600) }), { status });
  if (existing) return answer(existing, 200);

  const dir = await makeWorkDir('still');
  try {
    const bytes = await storage.download('uploads', source);
    if (bytes.length > MAX_BYTES) return NextResponse.json({ error: 'The image is larger than 20 MB.' }, { status: 413 });
    const input = path.join(dir, `in-${crypto.randomUUID()}`); const output = path.join(dir, 'out.mp4');
    await fs.writeFile(input, bytes);
    try { await stillToClip(input, output, 5); }
    catch { return NextResponse.json({ error: 'That file could not be read as an image.' }, { status: 422 }); }
    const video = await fs.readFile(output);
    await storage.put('uploads', key, video, { contentType: 'video/mp4', preferProvider: brollWriteProvider() });
    const now = Date.now();
    const row = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(brollClips).values({ userId: auth.user.id, title, storagePath: key, mimeType: 'video/mp4', fileSizeBytes: video.length, durationSeconds: 5, processingStatus: 'completed', reviewStatus: 'unreviewed', createdAt: now, updatedAt: now }).returning();
      await tx.insert(brollClipCategories).values({ clipId: inserted.id, categoryId: category.id, createdAt: now });
      return inserted;
    });
    return answer(row, 201);
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
