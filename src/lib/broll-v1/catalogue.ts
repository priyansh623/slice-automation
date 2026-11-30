/** What the B-roll skill chooses from: both libraries as they are, read only, with the same visibility rules as the app. */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { db } from '@/db';
import { brollCategories, brollClipCategories, brollClips, studioAssetMetadata, studioAssets, studioPacks } from '@/db/schema.pg';
import { activeBrollLibraryCondition } from '@/lib/broll-visibility';
import { effectiveMetadata, type ImportedLayer, type MetadataRecord } from '@/lib/studio/metadata';

export interface CatalogueClip { id: number; title: string; description: string | null; subject: string | null; activity: string | null; setting: string | null; brand: string | null; tags: string | null; categories: string[]; durationSeconds: number | null; notes: string | null; storagePath: string }
export interface CatalogueImage { importKey?: string | null; id: number; packId: number; pack: string; metadata: Record<string, unknown>; composition: Record<string, unknown>; flags: string[]; nearDuplicates: string[]; width: number | null; height: number | null; thumbKey: string | null; storageKey: string }
export interface BrollCatalogue { clips: CatalogueClip[]; images: CatalogueImage[] }

export async function loadBrollCatalogue(): Promise<BrollCatalogue> {
  const categories = await db.select().from(brollCategories);
  const byId = new Map(categories.map((c) => [c.id, c]));
  const path = (id: number): string => { const c = byId.get(id); return c ? (c.parentId ? `${path(c.parentId)} > ${c.name}` : c.name) : ''; };
  const links = await db.select().from(brollClipCategories);
  const rows = await db.select().from(brollClips).where(activeBrollLibraryCondition()).orderBy(asc(brollClips.id));
  const clips = rows.map((c) => ({ id: c.id, title: c.title, description: c.description, subject: c.subject, activity: c.activity, setting: c.setting, brand: c.brand, tags: c.userTags, categories: links.filter((l) => l.clipId === c.id).map((l) => path(l.categoryId)), durationSeconds: c.durationSeconds, notes: c.notes, storagePath: c.storagePath }));

  const assets = await db.select({ asset: studioAssets, meta: studioAssetMetadata, pack: studioPacks.name }).from(studioAssets)
    .innerJoin(studioPacks, eq(studioPacks.id, studioAssets.packId)).leftJoin(studioAssetMetadata, eq(studioAssetMetadata.assetId, studioAssets.id))
    .where(and(isNull(studioAssets.archivedAt), isNull(studioPacks.archivedAt))).orderBy(asc(studioAssets.packId), asc(studioAssets.id));
  const images = assets.map(({ asset, meta, pack }) => {
    const imported = (meta?.imported as ImportedLayer | null) ?? {};
    // manual, then imported, then ai: the application's own precedence.
    const { values } = effectiveMetadata((meta?.ai as MetadataRecord | null) ?? null, (meta?.manual as MetadataRecord | null) ?? {}, imported);
    return { id: asset.id, importKey: asset.importKey, packId: asset.packId, pack, metadata: values as Record<string, unknown>, composition: imported.composition ?? {}, flags: imported.operational?.flags ?? [], nearDuplicates: imported.operational?.near_duplicates ?? [], width: asset.width, height: asset.height, thumbKey: asset.thumbKey, storageKey: asset.storageKey };
  });
  return { clips, images };
}
