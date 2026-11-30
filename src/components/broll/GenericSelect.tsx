'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Search, Sparkles } from 'lucide-react';
import { cachedGet } from '@/lib/client-cache';
import { SceneHint, ScenePicker, ScriptRail, Tray, type TrayItem } from './parts';
import type { useBrollSelection } from './useBrollSelection';

interface Clip { id: number; title: string; signedUrl: string | null; durationSeconds: number | null; userTags: string | null; subject: string | null; activity: string | null; setting: string | null; categoryIds: number[]; /** why the script points to it (recommended clips only) */ note?: string; /** the scenes it was matched for */ scenes?: number[] }
interface Cat { id: number; name: string; slug: string; scope: string; brandScope: string | null; parentId: number | null; sortOrder: number; children: Cat[] }
const tagsOf = (raw: string | null): string[] => { if (!raw) return []; try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; } };
const dur = (s: number | null) => (s ? `0:${String(Math.floor(s)).padStart(2, '0')}` : '');
const flat = (nodes: Cat[]): Cat[] => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);

/**
 * Generic B-roll selection, laid out like the B-roll library: search, category chips, clip cards. The categories and clips the script points to
 * are highlighted and shown first. They come from the library's own search (its concept lexicon, tags and categories), never an AI call.
 * Ticking a clip asks which scene it is for. Nothing is generated here.
 */
export default function GenericSelect({ b, onDone }: { b: ReturnType<typeof useBrollSelection>; onDone: () => void }) {
  const { base, scenes, sel, saving, message, save, setClipScenes, removeClip, clipPreviews } = b;
  const [items, setItems] = useState<Clip[]>([]); const [cats, setCats] = useState<Cat[]>([]);
  const [meta, setMeta] = useState<{ page: number; total: number; hasMore: boolean; recCats: Set<number> }>({ page: 0, total: 0, hasMore: false, recCats: new Set() });
  const [loading, setLoading] = useState(true); const [loadingMore, setLoadingMore] = useState(false); const [error, setError] = useState('');
  const [q, setQ] = useState(''); const [debounced, setDebounced] = useState(''); const [catId, setCatId] = useState<number | null>(null); const [focus, setFocus] = useState<number | null>(null);
  const [picker, setPicker] = useState<Clip | null>(null);
  const [known, setKnown] = useState<Record<number, Clip>>({});      // every clip seen so far, so the tray and the picker never need the whole library
  const seq = useRef(0);

  // The category chips (small, and the same for everyone): kept for a while, shared with any other picker.
  useEffect(() => {
    cachedGet<unknown>('/api/v1/broll/categories', 5 * 60_000).then((r) => { const d = r.data as unknown; setCats((Array.isArray(d) ? d : (d as { categories?: Cat[] })?.categories ?? []) as Cat[]); }).catch(() => undefined);
  }, []);
  useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 300); return () => clearTimeout(t); }, [q]);

  // ONE page (20 clips) from the server: searched, filtered by category and ordered by what the chosen scene (or the whole script) points to. Another page is only
  // read when "Load more" is pressed. Changing the scene, search or category starts again from the first page; an older answer is never shown.
  const fetchPage = async (page: number) => {
    const mine = ++seq.current;
    const qs = new URLSearchParams({ page: String(page), pageSize: '20' }); if (debounced) qs.set('q', debounced); if (catId !== null) qs.set('categoryId', String(catId)); if (focus !== null) qs.set('screenId', String(focus));
    const r = await cachedGet<{ clips: Clip[]; page: number; total: number; hasMore: boolean; recommendedCategoryIds: number[] }>(`${base}/broll-library?${qs}`);
    if (mine !== seq.current) return;
    if (!r.ok) { setError(r.data.error ?? 'Could not load the library.'); setLoading(false); setLoadingMore(false); return; }
    setError('');
    setItems((cur) => (page === 1 ? r.data.clips : [...cur, ...r.data.clips.filter((c) => !cur.some((x) => x.id === c.id))]));
    setKnown((cur) => ({ ...cur, ...Object.fromEntries(r.data.clips.map((c) => [c.id, c])) }));
    setMeta({ page, total: r.data.total, hasMore: r.data.hasMore, recCats: page === 1 ? new Set(r.data.recommendedCategoryIds) : meta.recCats });
    setLoading(false); setLoadingMore(false);
  };
  useEffect(() => { setLoading(true); void fetchPage(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [debounced, catId, focus, base]);

  const all = useMemo(() => flat(cats), [cats]);
  const top = useMemo(() => cats.filter((c) => c.parentId == null).sort((a, b2) => Number(meta.recCats.has(b2.id)) - Number(meta.recCats.has(a.id)) || a.sortOrder - b2.sortOrder), [cats, meta.recCats]);
  void all;
  const activeCat = top.find((c) => c.id === catId) ?? null;
  const recommended = !debounced ? items.filter((c) => c.note) : [];
  const rest = items.filter((c) => !(recommended.length > 0 && c.note));

  const counts: Record<number, number> = {}; for (const g of sel.generic) counts[g.screenId] = (counts[g.screenId] ?? 0) + 1;
  const sceneNo = (sid: number) => scenes.find((s) => s.screenId === sid)?.sceneNumber ?? '?';
  const tray: TrayItem[] = sel.generic.map((g) => ({ key: `${g.clipId}:${g.screenId}`, url: known[g.clipId]?.signedUrl ?? clipPreviews[g.clipId] ?? null, kind: 'video', sceneNumber: sceneNo(g.screenId), onRemove: () => removeClip(g.clipId, g.screenId) }));
  const chip = (label: string, active: boolean, recommendedChip: boolean, onClick: () => void) => (
    <button key={label} onClick={onClick} aria-pressed={active} style={{ height: 38, padding: '0 16px', borderRadius: 10, border: active ? '2px solid #6C47FF' : recommendedChip ? '1.5px solid #B7A6FF' : '1px solid #E4E4E0', background: active ? '#fff' : recommendedChip ? '#F5F3FF' : '#fff', font: '500 14px/1 Satoshi', cursor: 'pointer', color: '#111113', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {recommendedChip && <Sparkles size={13} color="#6C47FF" />}{label}
    </button>
  );
  const card = (clip: Clip) => <ClipCard key={clip.id} clip={clip} note={clip.note} scenes={sel.generic.filter((g) => g.clipId === clip.id).map((g) => g.screenId)} sceneNo={sceneNo} onOpen={() => setPicker(clip)} />;

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <ScriptRail scenes={scenes} counts={counts} focus={focus} onFocus={setFocus} />
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '20px 24px 40px' }}>
          <SceneHint scene={scenes.find((x) => x.screenId === focus) ?? null} onClear={() => setFocus(null)} />
          <div style={{ position: 'relative', maxWidth: 560, marginBottom: 16 }}>
            <Search size={16} color="#9A9AA0" style={{ position: 'absolute', left: 14, top: 13 }} />
            <input aria-label="Search the B-roll library" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search clips, tags or categories…" style={{ width: '100%', boxSizing: 'border-box', height: 42, borderRadius: 10, border: '1px solid #E4E4E0', padding: '0 14px 0 40px', font: '400 14px/1 Satoshi', background: '#fff' }} />
          </div>
          {(message || error) && <div role="alert" style={{ padding: '10px 14px', borderRadius: 10, background: '#FEF2F2', border: '1px solid #FECACA', color: '#DC2626', font: '500 13px/1.4 Satoshi', marginBottom: 12 }}>{message || error}</div>}
          <div style={{ font: '600 12px/1 Satoshi', color: '#75757C', marginBottom: 9 }}>Browse categories</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 24 }}>
            {chip('All clips', catId === null, false, () => setCatId(null))}
            {top.map((c) => chip(c.name, catId === c.id, meta.recCats.has(c.id), () => setCatId(catId === c.id ? null : c.id)))}
          </div>

          {recommended.length > 0 && (
            <section style={{ marginBottom: 28 }}>
              <div style={{ font: '700 16px/1.3 Satoshi', marginBottom: 4 }}><Sparkles size={15} color="#6C47FF" style={{ verticalAlign: -2 }} /> Recommended for {focus === null ? 'your script' : `Scene ${sceneNo(focus)}`}</div>
              <div style={{ font: '400 12px/1.4 Satoshi', color: '#75757C', marginBottom: 12 }}>Matched on the words in your script. Nothing is chosen for you.</div>
              <Grid>{recommended.map((c) => card(c))}</Grid>
            </section>
          )}
          <div style={{ font: '700 16px/1.3 Satoshi', marginBottom: 12 }}>{activeCat ? activeCat.name : debounced ? 'Search results' : recommended.length > 0 ? 'More clips' : 'All clips'}</div>
          {loading && <div style={{ font: '400 13px/1.5 Satoshi', color: '#75757C' }}>Loading…</div>}
          {!loading && items.length === 0 && <div style={{ font: '400 13px/1.5 Satoshi', color: '#75757C' }}>No clips match.</div>}
          <Grid>{rest.map((c) => card(c))}</Grid>
          {meta.hasMore && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 20 }}>
              <button onClick={() => { setLoadingMore(true); void fetchPage(meta.page + 1); }} disabled={loadingMore} style={{ height: 38, padding: '0 18px', borderRadius: 10, border: '1px solid #E4E4E0', background: '#fff', font: '600 14px/1 Satoshi', cursor: loadingMore ? 'wait' : 'pointer' }}>{loadingMore ? 'Loading…' : 'Load more'}</button>
              <span style={{ font: '400 13px/1 Satoshi', color: '#75757C' }}>Showing {items.length} of {meta.total}</span>
            </div>
          )}
        </div>
      </div>
      <Tray items={tray} saving={saving} onClear={() => save({ ...sel, generic: [] })} onDone={onDone} doneLabel={sel.generic.length ? `Add ${sel.generic.length} to project` : 'Done'} />
      {picker && (
        <ScenePicker title={picker.title} subtitle={dur(picker.durationSeconds) ? `${dur(picker.durationSeconds)} · library clip` : 'Library clip'} thumb={{ kind: 'video', url: picker.signedUrl }} scenes={scenes}
          initial={(() => { const e = sel.generic.filter((g) => g.clipId === picker.id).map((g) => g.screenId); return e.length || !focus ? e : [focus]; })()} suggested={picker.scenes ?? []} withAction={false} initialAction=""
          onSave={(screens) => setClipScenes(picker.id, screens)} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}

const Grid = ({ children }: { children: React.ReactNode }) => <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(200px,1fr))', gap: 16 }}>{children}</div>;

/** A library card (plays on hover), with a tick and the scene(s) it is chosen for. Clicking it asks which scene. */
function ClipCard({ clip, note, scenes, sceneNo, onOpen }: { clip: Clip; note?: string; scenes: number[]; sceneNo: (id: number) => number | string; onOpen: () => void }) {
  const v = useRef<HTMLVideoElement>(null); const on = scenes.length > 0;
  // A card only loads its video once it is near the screen: the whole library is no longer fetched at once.
  const box = useRef<HTMLDivElement>(null); const [near, setNear] = useState(false);
  useEffect(() => { const el = box.current; if (!el || near) return; if (typeof IntersectionObserver === 'undefined') { setNear(true); return; } const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) { setNear(true); io.disconnect(); } }, { rootMargin: '400px' }); io.observe(el); return () => io.disconnect(); }, [near]);
  const tags = tagsOf(clip.userTags).slice(0, 3);
  return (
    <div role="button" tabIndex={0} aria-pressed={on} aria-label={`${on ? 'Change' : 'Choose'} ${clip.title}`} onClick={onOpen} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}
      onMouseEnter={() => { v.current?.play().catch(() => {}); }} onMouseLeave={() => { if (v.current) { v.current.pause(); v.current.currentTime = 0; } }}
      style={{ background: '#fff', border: on ? '2px solid #6C47FF' : '1px solid #ECECE8', borderRadius: 14, overflow: 'hidden', cursor: 'pointer', boxSizing: 'border-box' }}>
      <div ref={box} style={{ position: 'relative', width: '100%', aspectRatio: '9/16', background: '#111113' }}>
        {clip.signedUrl && near && <video ref={v} src={clip.signedUrl} muted loop playsInline preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
        <span style={{ position: 'absolute', top: 8, left: 8, width: 22, height: 22, borderRadius: 6, background: on ? '#6C47FF' : 'rgba(0,0,0,0.35)', border: `1.5px solid ${on ? '#6C47FF' : 'rgba(255,255,255,0.85)'}`, color: '#fff', display: 'grid', placeItems: 'center' }}>{on && <Check size={14} />}</span>
        {clip.durationSeconds ? <span style={{ position: 'absolute', bottom: 8, right: 8, background: 'rgba(0,0,0,.55)', color: '#fff', font: '500 11px/1 Satoshi', padding: '4px 7px', borderRadius: 6 }}>{dur(clip.durationSeconds)}</span> : null}
        {on && <span style={{ position: 'absolute', bottom: 8, left: 8, background: '#6C47FF', color: '#fff', font: '600 10px/1 Satoshi', padding: '4px 6px', borderRadius: 6 }}>{scenes.length === 1 ? `Scene ${sceneNo(scenes[0])}` : `${scenes.length} scenes`}</span>}
      </div>
      <div style={{ padding: '10px 12px 12px' }}>
        <div style={{ font: '600 14px/1.35 Satoshi', color: '#111113', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{clip.title}</div>
        {note && <div style={{ font: '500 11px/1.3 Satoshi', color: '#6C47FF', marginTop: 4 }}>{note}</div>}
        {tags.length > 0 && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>{tags.map((t) => <span key={t} style={{ padding: '4px 9px', borderRadius: 8, background: '#F0F0EC', font: '500 12px/1 Satoshi', color: '#3D3D45' }}>{t}</span>)}</div>}
      </div>
    </div>
  );
}
