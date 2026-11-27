import { NextRequest, NextResponse } from 'next/server';
import { serializeAssets } from '@/lib/studio/api';
import { listLibraryAssets, listLibraryPacks } from '@/lib/studio/repository';
import { overlayGuard } from '@/lib/overlays/route-helpers';

// One page (15 by default) of Scene Pack images for the Character B-roll picker: the images of the packs the script points to first (`packIds`, in order),
// then the whole library on "Load more". Links are made for the images on the page only. Reading this selects nothing and starts nothing.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await overlayGuard(params);
  if (g instanceof NextResponse) return g;
  const sp = new URL(req.url).searchParams;
  const page = Math.max(1, parseInt(sp.get('page') ?? '1', 10) || 1);
  const pageSize = Math.min(60, Math.max(1, parseInt(sp.get('pageSize') ?? '15', 10) || 15));
  const packOrder = (sp.get('packIds') ?? '').split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n));
  const packId = parseInt(sp.get('packId') ?? '', 10);
  const { items, total } = await listLibraryAssets({ packOrder, limit: pageSize, offset: (page - 1) * pageSize, ...(Number.isInteger(packId) ? { packId } : {}) });
  const packs = page === 1 ? await listLibraryPacks() : undefined;
  // Only what an image tile needs (no AI metadata, no hashes, no sizes, no original link).
  const assets = (await serializeAssets(items)).map((a) => ({ id: a.id, packId: a.packId, originalFilename: a.originalFilename, analysisStatus: a.analysisStatus, archived: a.archived, thumbUrl: a.thumbUrl, importKey: a.importKey, importInfo: a.importInfo }));
  return NextResponse.json({ packs, assets, page, pageSize, total, hasMore: page * pageSize < total });
}
