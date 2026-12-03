/**
 * One PAGE of the Generic B-roll library for the picker, worked out by the server: search, category filter, the clips the script (or the chosen scene)
 * points to first, then the rest newest first. The ranking is the library's own (lib/broll-search + lib/broll-recommend); nothing new is invented and
 * nothing is selected. Only clip metadata is read to rank (no signed links); links are made for the clips on the returned page only.
 * Ordering is deterministic (score, then newest, then id), so a page never repeats or skips a clip between requests.
 */
import { asc, desc, eq, inArray, and } from 'drizzle-orm';
import { db } from '@/db';
import { brollCategories, brollClipCategories, brollClips, videoScreens } from '@/db/schema.pg';
import { activeBrollLibraryCondition } from '@/lib/broll-visibility';
import { loadClipBrands } from '@/lib/broll-brands';
import { BROLL_URL_TTL_S } from '@/lib/broll-signed-url';
import { getStorage } from '@/lib/object-store';
import { recommendClips } from '@/lib/broll-recommend';
import { searchClips, type SearchCategory, type SearchClip } from '@/lib/broll-search';

export const PICKER_PAGE_SIZE = 20;
interface PickClip extends SearchClip { durationSeconds: number | null; storagePath: string; createdAt: number }

export interface PickerQuery { page: number; pageSize: number; q: string; categoryId: number | null; screenId: number | null }

export async function pickerPage(projectId: number, query: PickerQuery) {
  const rows = await db.select({
    id: brollClips.id, title: brollClips.title, description: brollClips.description, subject: brollClips.subject, activity: brollClips.activity, setting: brollClips.setting, brand: brollClips.brand,
    userTags: brollClips.userTags, durationSeconds: brollClips.durationSeconds, createdAt: brollClips.createdAt, storagePath: brollClips.storagePath,
  }).from(brollClips).where(activeBrollLibraryCondition()).orderBy(desc(brollClips.createdAt), desc(brollClips.id));
  const ids = rows.map((r) => r.id);
  const [links, cats, brands, scenes] = await Promise.all([
    ids.length ? db.select({ clipId: brollClipCategories.clipId, categoryId: brollClipCategories.categoryId }).from(brollClipCategories).where(inArray(brollClipCategories.clipId, ids)) : Promise.resolve([] as Array<{ clipId: number; categoryId: number }>),
    db.select({ id: brollCategories.id, name: brollCategories.name, parentId: brollCategories.parentId }).from(brollCategories).orderBy(asc(brollCategories.sortOrder), asc(brollCategories.id)),
    loadClipBrands(db, ids),
    db.select({ id: videoScreens.id, d: videoScreens.dialogue }).from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId))).orderBy(asc(videoScreens.position)),
  ]);
  const catsOf = new Map<number, number[]>(); for (const l of links) catsOf.set(l.clipId, [...(catsOf.get(l.clipId) ?? []), l.categoryId]);
  const clips: PickClip[] = rows.map((r) => ({ ...r, categoryIds: catsOf.get(r.id) ?? [], brands: (brands.get(r.id) ?? []) as never }));
  const catList: SearchCategory[] = cats;
  const parent = new Map(cats.map((c) => [c.id, c.parentId]));
  const topOf = (id: number): number => { let cur = id; for (let i = 0; i < 8; i++) { const p = parent.get(cur); if (p == null) return cur; cur = p; } return cur; };
  const kids = new Map<number, number[]>(); for (const c of cats) if (c.parentId != null) kids.set(c.parentId, [...(kids.get(c.parentId) ?? []), c.id]);
  const within = (root: number): Set<number> => { const out = new Set<number>(); const walk = (i: number) => { out.add(i); for (const k of kids.get(i) ?? []) walk(k); }; walk(root); return out; };

  // What the script (or the one chosen scene) points to, over the WHOLE library, so the category chips can say which categories hold matches.
  const sceneTexts = scenes.filter((s) => query.screenId === null || s.id === query.screenId).map((s) => ({ screenId: s.id, dialogue: s.d }));
  const rec = query.q ? [] : recommendClips(sceneTexts, clips, catList, 200);
  const recCats = new Map<number, number>(); for (const r of rec) for (const c of r.clip.categoryIds ?? []) { const t = topOf(c); recCats.set(t, (recCats.get(t) ?? 0) + 1); }

  const inCat = query.categoryId == null ? null : within(query.categoryId);
  const allowed = (c: PickClip) => !inCat || (c.categoryIds ?? []).some((x) => inCat.has(x));
  let ordered: Array<{ clip: PickClip; note?: string; scenes?: number[] }>;
  if (query.q) {
    ordered = searchClips(query.q, clips, catList).hits.filter((h) => allowed(h.clip as PickClip)).map((h) => ({ clip: h.clip as PickClip }));
  } else {
    const recd = rec.filter((r) => allowed(r.clip));
    const seen = new Set(recd.map((r) => r.clip.id));
    ordered = [...recd.map((r) => ({ clip: r.clip, note: `fits: ${r.why.slice(0, 2).join(', ')}`, scenes: r.scenes })), ...clips.filter((c) => allowed(c) && !seen.has(c.id)).map((c) => ({ clip: c }))];
  }
  const total = ordered.length;
  const slice = ordered.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
  // One batch for the page, without asking storage about each file first.
  const urls = await getStorage().signedReadUrls('uploads', slice.map((e) => e.clip.storagePath), BROLL_URL_TTL_S, { check: false });
  return {
    clips: slice.map((e) => ({ id: e.clip.id, title: e.clip.title, durationSeconds: e.clip.durationSeconds, userTags: e.clip.userTags ?? null, subject: e.clip.subject ?? null, activity: e.clip.activity ?? null, setting: e.clip.setting ?? null, categoryIds: e.clip.categoryIds ?? [], signedUrl: urls.get(e.clip.storagePath) ?? null, ...(e.note ? { note: e.note, scenes: e.scenes } : {}) })),
    page: query.page, pageSize: query.pageSize, total, hasMore: query.page * query.pageSize < total,
    recommendedCategoryIds: [...recCats.keys()],
    // The categories that have clips, with how many each holds (its sub-categories included), for the filter.
    categories: cats.map((c) => { const mine = within(c.id); return { id: c.id, name: c.name, parentId: c.parentId, count: clips.filter((x) => (x.categoryIds ?? []).some((i) => mine.has(i))).length }; }).filter((c) => c.count > 0),
  };
}
