'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Loader2, Sparkles } from 'lucide-react';
import { post } from '@/components/composition/types';
import { CodeChip, TileChip, smallBtn } from '@/components/studio/ui/ds';
import { api as studioApi, type StudioAsset, type StudioPack } from '@/lib/studio/client';
import { cachedGet } from '@/lib/client-cache';
import { chipOf, codeOf } from '@/lib/studio/ui';
import { SceneHint, ScenePicker, ScriptRail, Tray, type TrayItem } from './parts';
import type { useBrollSelection } from './useBrollSelection';

interface Rec { packId: number; name: string; score: number; reasons: string[]; moments: string[] }
const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{4,}/g) ?? []);
const bg = (url: string | null | undefined) => (url ? `#E4E4E0 url("${url}") center top/cover no-repeat` : '#E4E4E0');

/**
 * Character B-roll selection, laid out like the Studio's Select step: the script on the left, the Scene Packs the script points to first (with a
 * Recommended badge), then every other pack. Ticking an image asks which scene it is for. Nothing is generated here.
 */
// What the script points to is read once per project and kept for the visit (it is one model call; the server also keeps its answer while the script is unchanged).
const recsKept = new Map<string, { at: number; recs: Rec[] }>();

export default function CharacterSelect({ b, onDone }: { b: ReturnType<typeof useBrollSelection>; onDone: () => void }) {
  const { base, scenes, sel, saving, message, save, setAssetScenes, removeAsset, addPreviews } = b;
  const [packs, setPacks] = useState<StudioPack[]>([]);
  const [items, setItems] = useState<StudioAsset[]>([]); const [known, setKnown] = useState<Record<number, StudioAsset>>({});
  const [meta, setMeta] = useState({ page: 0, total: 0, hasMore: false }); const [loading, setLoading] = useState(true); const [loadingMore, setLoadingMore] = useState(false);
  const [recs, setRecs] = useState<Rec[] | null>(null); const [recState, setRecState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [focus, setFocus] = useState<number | null>(null);
  const [picker, setPicker] = useState<null | { assetIds: number[]; title: string; subtitle?: string; thumb: string | null; packId: number }>(null);
  const [error, setError] = useState(''); const [selectingAll, setSelectingAll] = useState<number | null>(null);
  const seq = useRef(0);

  // Pack names (small, the same for everyone) and what the script points to. Neither reads any image.
  useEffect(() => { void cachedGet<{ packs: StudioPack[] }>('/api/v1/studio/packs', 60_000).then((r) => { if (r.ok) setPacks(r.data.packs.filter((p) => !p.archivedAt)); else setError(r.data.error ?? 'Could not load the Scene Packs.'); }); }, []);
  useEffect(() => {
    const kept = recsKept.get(base);
    if (kept && Date.now() - kept.at < 10 * 60_000) { setRecs(kept.recs); setRecState('ready'); return; }
    void post(`${base}/broll-selection/recommendations`).then((r) => { if (r.ok) { const list = (r.data as { recommendations: Rec[] }).recommendations; recsKept.set(base, { at: Date.now(), recs: list }); setRecs(list); setRecState('ready'); } else setRecState('unavailable'); }).catch(() => setRecState('unavailable'));
  }, [base]);

  const focusScene = scenes.find((s) => s.screenId === focus) ?? null;
  const fits = (r: Rec, dialogue: string) => { const w = words(dialogue); return r.moments.some((m) => [...words(m)].some((x) => w.has(x))); };
  const suggestedScenes = (packId: number): number[] => { const r = recs?.find((x) => x.packId === packId); return r ? scenes.filter((s) => fits(r, s.dialogue)).map((s) => s.screenId) : []; };
  // The packs the script points to, best first (those that fit the chosen scene come first). Changing the scene only changes this order: the first page is read again, not the library.
  const hot = useMemo(() => (recs ?? []).filter((r) => packs.length === 0 || packs.some((p) => p.id === r.packId)).sort((a, b2) => (focusScene ? Number(fits(b2, focusScene.dialogue)) - Number(fits(a, focusScene.dialogue)) : 0) || b2.score - a.score),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recs, packs, focus]);
  const order = hot.map((r) => r.packId).join(',');
  const recOf = new Map(hot.map((r) => [r.packId, r]));

  // ONE page (15 images) from the server; "Load more" reads the next page. Nothing is read until what the script points to is known.
  const fetchPage = async (page: number) => {
    const mine = ++seq.current;
    const r = await cachedGet<{ assets: StudioAsset[]; total: number; hasMore: boolean }>(`${base}/character-library?page=${page}&pageSize=15&packIds=${order}`);
    if (mine !== seq.current) return;
    if (!r.ok) { setError(r.data.error ?? 'Could not load the images.'); setLoading(false); setLoadingMore(false); return; }
    setError('');
    setItems((cur) => (page === 1 ? r.data.assets : [...cur, ...r.data.assets.filter((a) => !cur.some((x) => x.id === a.id))]));
    setKnown((cur) => ({ ...cur, ...Object.fromEntries(r.data.assets.map((a) => [a.id, a])) }));
    setMeta({ page, total: r.data.total, hasMore: r.data.hasMore }); setLoading(false); setLoadingMore(false);
  };
  useEffect(() => { if (recState === 'loading') return; setLoading(true); void fetchPage(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [recState, order, base]);

  const packName = (id: number) => packs.find((p) => p.id === id)?.name ?? `Pack ${id}`;
  // consecutive images of one pack are shown under that pack's name
  const groups = useMemo(() => { const out: Array<{ packId: number; items: StudioAsset[] }> = []; for (const a of items) { const last = out[out.length - 1]; if (last && last.packId === a.packId) last.items.push(a); else out.push({ packId: a.packId, items: [a] }); } return out; }, [items]);
  const firstOther = groups.findIndex((g) => !recOf.has(g.packId));
  const counts: Record<number, number> = {}; for (const c of sel.character) counts[c.screenId] = (counts[c.screenId] ?? 0) + 1;
  const sceneNo = (sid: number) => scenes.find((s) => s.screenId === sid)?.sceneNumber ?? '?';
  // The picture of every picked image is handed to the landing cards right away.
  useEffect(() => { const m: Record<number, string | null> = {}; for (const c of sel.character) { const u = known[c.assetId]?.thumbUrl; if (u) m[c.assetId] = u; } if (Object.keys(m).length) addPreviews(m); }, [sel.character, known, addPreviews]);
  const tray: TrayItem[] = sel.character.map((c) => ({ key: `${c.assetId}:${c.screenId}`, url: known[c.assetId]?.thumbUrl ?? b.previews[c.assetId] ?? null, kind: 'image', sceneNumber: sceneNo(c.screenId), onRemove: () => removeAsset(c.assetId, c.screenId) }));
  const started = (assetId: number, screenId: number) => sel.character.find((c) => c.assetId === assetId && c.screenId === screenId)?.itemId !== undefined;

  const open = (a: StudioAsset, packId: number) => setPicker({ assetIds: [a.id], title: codeOf(a), subtitle: a.originalFilename ?? undefined, thumb: a.thumbUrl, packId });
  // "Select all" is a deliberate action, so only now are the rest of that pack's images read.
  const selectAll = async (packId: number) => {
    setSelectingAll(packId);
    try {
      const all: StudioAsset[] = []; let after: number | null = null;
      do { const q = new URLSearchParams({ limit: '200' }); if (after) q.set('after', String(after)); const r: { assets: StudioAsset[]; nextCursor: number | null } = await studioApi(`/api/v1/studio/packs/${packId}/assets?${q}`); all.push(...r.assets.filter((a) => !a.archived)); after = r.nextCursor; } while (after);
      setPicker({ assetIds: all.map((i) => i.id), title: `All ${all.length} images in ${packName(packId)}`, thumb: all[0]?.thumbUrl ?? null, packId });
    } catch (e) { setError(`Could not load the images of ${packName(packId)}: ${(e as Error).message}`); }
    setSelectingAll(null);
  };
  const pk = picker ? picker : null;
  const existing = pk && pk.assetIds.length === 1 ? sel.character.filter((c) => c.assetId === pk.assetIds[0]).map((c) => c.screenId) : [];
  const pickerInitial = existing.length || !focus ? existing : [focus];
  const pickerAction = pk && pk.assetIds.length === 1 ? sel.character.find((c) => c.assetId === pk.assetIds[0])?.action ?? '' : '';

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <ScriptRail scenes={scenes} counts={counts} focus={focus} onFocus={setFocus} />
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '16px 20px 40px' }}>
          <SceneHint scene={focusScene} onClear={() => setFocus(null)} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '0 0 12px', font: '500 13px/1.4 Satoshi', color: '#5E5E65' }}>
            {recState === 'loading' ? <><Loader2 size={14} className="spin" /> Finding the Scene Packs your script points to…</> : recState === 'unavailable' ? 'Recommendations are not available right now. Every pack is below.' : <><Sparkles size={14} color="#6C47FF" /> Recommended images come first. Nothing is chosen for you.</>}
          </div>
          {error && <div role="alert" style={{ padding: '10px 14px', borderRadius: 10, background: '#FEF2F2', border: '1px solid #FECACA', color: '#DC2626', font: '500 13px/1.4 Satoshi', marginBottom: 12 }}>{error}</div>}
          {message && <div role="alert" style={{ padding: '10px 14px', borderRadius: 10, background: '#FEF2F2', border: '1px solid #FECACA', color: '#DC2626', font: '500 13px/1.4 Satoshi', marginBottom: 12 }}>{message}</div>}
          {(recState === 'loading' || loading) && !error && <div style={{ font: '400 13px/1.5 Satoshi', color: '#75757C' }}>Loading…</div>}
          {!loading && items.length === 0 && recState !== 'loading' && !error && <div style={{ font: '400 13px/1.5 Satoshi', color: '#75757C' }}>No images in the Scene Packs yet.</div>}
          {groups.map((grp, idx) => {
            const rec = recOf.get(grp.packId) ?? null;
            const hl = !!(rec && focusScene && fits(rec, focusScene.dialogue));
            return (
              <div key={`${grp.packId}-${idx}`} style={{ marginBottom: 12, background: hl ? '#F5F3FF' : 'transparent', borderRadius: 14, padding: 12 }}>
                {idx === firstOther && idx > 0 && <div style={{ font: '600 11px/1 Satoshi', letterSpacing: '0.06em', textTransform: 'uppercase', color: '#9A9AA0', margin: '4px 0 18px' }}>All packs</div>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                  <div style={{ font: '700 16px/1.3 Satoshi', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{packName(grp.packId)}</div>
                  {rec && <span title={rec.reasons.join(' ')} style={{ height: 20, padding: '0 8px', borderRadius: 999, background: '#EFEBFF', color: '#6C47FF', font: '500 11px/20px Satoshi', whiteSpace: 'nowrap' }}>Recommended</span>}
                  <div style={{ flex: 1 }} />
                  <button disabled={selectingAll !== null} onClick={() => void selectAll(grp.packId)} style={smallBtn}>{selectingAll === grp.packId ? 'Loading…' : 'Select all'}</button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(120px,1fr))', gap: 12 }}>
                  {grp.items.map((g) => {
                    const mine = sel.character.filter((c) => c.assetId === g.id); const on = mine.length > 0; const c0 = chipOf(g); const c = c0 && c0.text === 'Needs review' ? null : c0;
                    return (
                      <div key={g.id} role="button" tabIndex={0} aria-pressed={on} aria-label={`${on ? 'Change' : 'Choose'} ${codeOf(g)}`} onClick={() => open(g, grp.packId)} onKeyDown={(e) => { if (e.key === 'Enter') open(g, grp.packId); }}
                        style={{ position: 'relative', aspectRatio: '9/16', borderRadius: 14, background: bg(g.thumbUrl), border: `2px solid ${on ? '#6C47FF' : 'transparent'}`, boxSizing: 'border-box', overflow: 'hidden', cursor: 'pointer' }}>
                        <span style={{ position: 'absolute', top: 8, left: 8, width: 22, height: 22, borderRadius: 6, background: on ? '#6C47FF' : 'rgba(0,0,0,0.35)', border: `1.5px solid ${on ? '#6C47FF' : 'rgba(255,255,255,0.85)'}`, color: '#fff', display: 'grid', placeItems: 'center' }}>{on && <Check size={14} />}</span>
                        {c && <TileChip text={c.text} bg={c.bg} fg={c.fg} />}
                        <CodeChip code={codeOf(g)} />
                        {on && <span style={{ position: 'absolute', bottom: 8, right: 8, background: '#6C47FF', color: '#fff', font: '600 10px/1 Satoshi', padding: '4px 6px', borderRadius: 6 }}>{mine.length === 1 ? `Scene ${sceneNo(mine[0].screenId)}` : `${mine.length} scenes`}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {meta.hasMore && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, margin: '8px 12px' }}>
              <button onClick={() => { setLoadingMore(true); void fetchPage(meta.page + 1); }} disabled={loadingMore} style={{ height: 38, padding: '0 18px', borderRadius: 10, border: '1px solid #E4E4E0', background: '#fff', font: '600 14px/1 Satoshi', cursor: loadingMore ? 'wait' : 'pointer' }}>{loadingMore ? 'Loading…' : 'Load more'}</button>
              <span style={{ font: '400 13px/1 Satoshi', color: '#75757C' }}>Showing {items.length} of {meta.total}</span>
            </div>
          )}
        </div>
      </div>
      <Tray items={tray} saving={saving} onClear={() => { if (sel.character.every((c) => c.itemId === undefined)) save({ ...sel, character: [] }); else save({ ...sel, character: sel.character.filter((c) => c.itemId !== undefined) }); }} onDone={onDone} doneLabel={sel.character.length ? `Add ${sel.character.length} to project` : 'Done'} />
      {pk && (
        <ScenePicker title={pk.title} subtitle={pk.subtitle ?? (pk.assetIds.length > 1 ? 'Choose the scene(s) for every image in this pack' : undefined)} thumb={{ kind: 'image', url: pk.thumb }} scenes={scenes}
          initial={pickerInitial} suggested={suggestedScenes(pk.packId)} withAction initialAction={pickerAction}
          onSave={(screens, action) => {
            // a pick that already started on the Generation screen cannot be taken off its scene here
            const keep = pk.assetIds.length === 1 ? [...new Set([...screens, ...existing.filter((sid) => started(pk.assetIds[0], sid))])] : screens;
            setAssetScenes(pk.assetIds, keep, action, pk.assetIds.length === 1);
          }}
          onClose={() => setPicker(null)} />
      )}
      <style>{`.spin{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}
