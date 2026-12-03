'use client';

/** The B-roll screen's pieces: the track, the edits and the Add/Replace pop-up. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, uploadBroll, type Composition, type LibraryClip, type LibraryCategory, type Recommendation, type V1State } from '@/lib/v1/client';
import { Dialog, Video } from './kit';
import type { V1 } from './ui';

export type Overlay = Composition['overlays'][number] & { brollClipId?: number | null };
export type Scene = Composition['scenes'][number];
export interface Segment { key: string; scene: Scene; startMs: number; durationMs: number; overlay?: Overlay }
export interface Picking { sceneId: number; startMs: number; durationMs: number; replace?: Overlay }
export const COLOR = { character: '#C2410C', generic: '#3B82F6' };
export const MIN = 1000;

/** One track: each scene's B-roll in order, with the original scene filling the gaps. */
export function segments(c: Composition): Segment[] {
  return c.scenes.flatMap((scene) => {
    const out: Segment[] = [];
    let at = 0;
    for (const o of (c.overlays as Overlay[]).filter((x) => x.anchorScreenId === scene.screenId).sort((a, b) => a.startOffsetMs - b.startOffsetMs)) {
      if (o.startOffsetMs > at) out.push({ key: `s${scene.screenId}-${at}`, scene, startMs: at, durationMs: o.startOffsetMs - at });
      out.push({ key: `o${o.id}`, scene, startMs: o.startOffsetMs, durationMs: o.durationMs, overlay: o });
      at = o.startOffsetMs + o.durationMs;
    }
    if (scene.durationMs > at) out.push({ key: `s${scene.screenId}-${at}`, scene, startMs: at, durationMs: scene.durationMs - at });
    return out;
  });
}

export interface Edit { scene: number; text: string }

/** The timeline and the person's edits to it. Edits are free and saved at once; the video itself only changes on Apply. */
export function useBroll(id: string, v1: V1, state: V1State) {
  const [comp, setComp] = useState<Composition | null>(null);
  const [error, setError] = useState('');
  const [edits, setEdits] = useState<Edit[]>([]);
  const store = `v1-broll-changes-${id}`;
  const load = useCallback(() => api.composition(id).then((c) => { setComp(c); setError(''); }).catch((e) => setError(e.message)), [id]);
  useEffect(() => { void load(); }, [load, state]);
  useEffect(() => { try { setEdits(JSON.parse(sessionStorage.getItem(store) ?? '[]')); } catch { /* the list is only a reminder */ } }, [store]);
  const remember = (next: Edit[]) => { setEdits(next); try { sessionStorage.setItem(store, JSON.stringify(next)); } catch { /* ignore */ } };
  const edit = (scene: number, text: string, action: () => Promise<unknown>) => v1.run(action).then(async (ok) => { if (ok) remember([...edits, { scene, text }]); await load(); return ok; });

  const segs = comp ? segments(comp) : [];
  /** What can be done with one B-roll segment. */
  const actions = (seg: Segment) => {
    const o = seg.overlay!;
    const siblings = segs.filter((s) => s.scene.screenId === seg.scene.screenId);
    const clips = siblings.filter((s) => s.overlay);
    const i = clips.findIndex((s) => s.overlay!.id === o.id);
    const after = siblings[siblings.findIndex((s) => s.key === seg.key) + 1];
    const room = after && !after.overlay ? after.durationMs : 0;
    const n = seg.scene.sceneNumber;
    const swap = (j: number) => {
      const other = clips[j]?.overlay;
      if (!other || o.kind !== 'generic' || other.kind !== 'generic') return undefined;
      return () => void edit(n, `${o.title} and ${other.title} swapped places.`, () => api.swapOverlays(id, { overlayId: o.id, brollClipId: o.brollClipId! }, { overlayId: other.id, brollClipId: other.brollClipId! }));
    };
    return {
      shorter: o.durationMs - 1000 >= MIN ? () => void edit(n, `${o.title} shortened by 1s.`, () => api.editOverlay(id, o.id, { durationMs: o.durationMs - 1000 })) : undefined,
      longer: room >= 1000 ? () => void edit(n, `${o.title} lengthened by 1s.`, () => api.editOverlay(id, o.id, { durationMs: o.durationMs + 1000 })) : undefined,
      earlier: swap(i - 1), later: swap(i + 1),
      remove: () => void edit(n, `${o.title} removed.`, () => api.removeOverlay(id, o.id)),
    };
  };
  /** The pop-up's choice: replace the clip in a slot, or add one into a gap. */
  const use = (picking: Picking, clip: LibraryClip, scene: Scene) => edit(scene.sceneNumber, picking.replace ? `${picking.replace.title} replaced with ${clip.title}.` : `${clip.title} added.`, () => picking.replace
    ? api.editOverlay(id, picking.replace.id, { replaceWithBrollClipId: clip.id })
    : api.addOverlay(id, clip.id, scene.screenId, picking.startMs, Math.min(picking.durationMs, clip.durationSeconds ? clip.durationSeconds * 1000 : picking.durationMs)));
  const useCharacter = (takeId: number, scene: Scene) => edit(scene.sceneNumber, 'Character B-roll added.', () => api.chooseCharacterTake(id, takeId));

  return { comp, segs, error, edits, remember, actions, use, useCharacter };
}

/** Recommended: what suits this script and scene. Generic: the whole library. Character: the whole reference repository. */
const FILTERS = ['Recommended', 'Generic', 'Character'] as const;
export type Filter = (typeof FILTERS)[number];
type Reference = { id: number; thumbUrl?: string | null; originalFilename?: string };
const hint = { font: '400 14px/1.5 Satoshi', color: '#71717A' } as const;

export function Picker({ id, v1, picking, scene, onClose, onUse, onCharacter, }: { id: string; v1: V1; picking: Picking; scene: Scene; onClose: () => void; onUse: (clip: LibraryClip, scene: Scene) => void; onCharacter: (takeId: number, scene: Scene) => void }) {
  const [filter, setFilter] = useState<Filter>('Recommended');
  const [clips, setClips] = useState<LibraryClip[]>([]);
  const [page, setPage] = useState(1);
  const [library, setLibrary] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [more, setMore] = useState(false);
  const [recs, setRecs] = useState<Recommendation[]>([]);
  const [referencePage, setReferencePage] = useState(0);   // 0 = no more to load
  const [references, setReferences] = useState<Reference[] | null>(null);
  // Generic is filtered by library category, Character by Scene Pack.
  const [libraryCategory, setLibraryCategory] = useState<number | null>(null);
  const [libraryCategories, setLibraryCategories] = useState<LibraryCategory[]>([]);
  const [pack, setPack] = useState<number | null>(null);
  const [packs, setPacks] = useState<Array<{ id: number; name: string; count: number }>>([]);
  const [count, setCount] = useState(3);
  const [scenesPicked, setScenesPicked] = useState<number[]>([]);
  const [takeUrls, setTakeUrls] = useState<Record<number, string>>({});
  const [chosen, setChosen] = useState<{ clip: LibraryClip } | { takeId: number; url: string } | { reference: Reference } | null>(null);
  const [message, setMessage] = useState('');
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<File | null>(null);
  const [categories, setCategories] = useState<Array<{ id: number; name: string }>>([]);
  const [category, setCategory] = useState('');

  const wanted = filter === 'Generic' ? libraryCategory : null;
  useEffect(() => {
    let current = true;                                   // only the newest choice's answer is used
    setLibrary('loading');
    api.library(id, scene.screenId, '', page, wanted).then((r) => { if (!current) return; setClips((c) => (page === 1 ? r.clips : [...c, ...r.clips])); setMore(r.hasMore); if (r.categories) setLibraryCategories(r.categories); setLibrary('ready'); }).catch(() => { if (current) setLibrary('failed'); });
    return () => { current = false; };
  }, [id, scene.screenId, page, wanted, attempt]);
  useEffect(() => { api.recommendations(id).then((r) => { setRecs(r.recommendations); }).catch(() => setMessage('The character B-roll of this scene could not be loaded.')); }, [id, attempt]);

  const mine = recs.filter((r) => r.kind === 'character' && r.sceneId === scene.screenId);
  // Character takes made for this script fill a place of their own; they cannot replace another clip.
  const replacingCharacter = picking.replace?.kind === 'character';
  const character = filter !== 'Recommended' || (picking.replace && !replacingCharacter) ? [] : mine.flatMap((r) => r.takes.filter((t) => t.status === 'completed'));
  const generic = filter === 'Character' || replacingCharacter ? [] : filter === 'Recommended' ? clips.filter((c) => c.note) : clips;
  const choose = (f: File | undefined) => {
    if (!f) return;
    setPending(f); setMessage('');
    api.categories().then((tree) => setCategories(tree.flatMap((c) => [c, ...c.children.map((x) => ({ id: x.id, name: `${c.name} / ${x.name}` }))]))).catch((e) => setMessage(e.message));
  };
  // Scene images the skill suggests for this scene; nothing is made from them until the person asks.
  const suggested = filter !== 'Recommended' || picking.replace ? [] : mine.filter((r) => r.status === 'suggested').flatMap((r) => r.images.map((a) => ({ ...a, rec: r })))
    .filter((a, i, all) => all.findIndex((x) => x.id === a.id) === i);
  const making = filter === 'Character' || (filter === 'Recommended' && scenesPicked.length > 0);
  // A picture for each finished take of this scene; the links are asked for only while the pop-up is open.
  const ready = character.map((t) => t.id).join();
  useEffect(() => {
    for (const takeId of ready ? ready.split(',').map(Number) : []) api.characterTakeUrl(id, takeId).then((r) => setTakeUrls((u) => ({ ...u, [takeId]: r.url }))).catch(() => {});
  }, [id, ready]);
  const upload = async () => {
    if (!pending || !category) return;
    setUploading(true); setMessage('');
    try { const clip = await uploadBroll(pending, Number(category)); setClips((c) => [clip, ...c.filter((x) => x.id !== clip.id)]); setChosen({ clip }); setFilter('Generic'); setPending(null); }
    catch (e) { setMessage(e instanceof Error ? e.message : 'The video could not be uploaded.'); }
    finally { setUploading(false); }
  };
  const loadReferences = (n: number, packId = pack) => api.characterLibrary(id, n, packId).then((r) => { setReferences((old) => (n === 1 ? r.assets : [...(old ?? []), ...r.assets])); setReferencePage(r.hasMore ? n + 1 : 0); if (r.packs) setPacks(r.packs); setMessage(''); }).catch(() => { setReferencePage(n); setMessage('The scene images could not be loaded. Press Load more to try again.'); });
  useEffect(() => { if (filter === 'Character' && !references) void loadReferences(1); }, [filter]); // eslint-disable-line react-hooks/exhaustive-deps
  const seconds = Math.min(15, Math.max(3, Math.round(picking.durationMs / 1000)));
  const total = count * scenesPicked.length;
  // The account's list: 3 a second up to 10 s, then 6 for each further second.
  const credits = total * (seconds <= 10 ? seconds * 3 : 30 + (seconds - 10) * 6);
  // The pop-up closes and nothing is drawn on the timeline until a video exists; the first finished one is placed, the others are options for that spot.
  const create = () => {
    const from = scenesPicked.length > 1 ? ` from ${scenesPicked.length} scene images` : '';
    if (!window.confirm(`Make ${total} ${total === 1 ? 'video' : 'videos'}${from} (about ${credits} credits)? They appear on Scene ${scene.sceneNumber} when ready.`)) return;
    let made = 0;
    void v1.run(async () => {
      for (const assetId of scenesPicked) if ((await api.addCharacterBroll(id, { sceneNumber: scene.sceneNumber, assetId, startMs: picking.startMs, durationMs: picking.durationMs, takes: count })).status !== 'duplicate') made++;
    }).then((ok) => {
      if (!ok) return;
      if (!made) setMessage('These scene images are already being used at this spot. Their videos are under Recommended.');
      else onClose();
    });
  };
  const toggleScene = (a: Reference) => {
    const on = scenesPicked.includes(a.id);
    setScenesPicked(on ? scenesPicked.filter((x) => x !== a.id) : [...scenesPicked, a.id]);
    setChosen(on ? null : { reference: a });
  };
  const pickCategory = (next: number | null) => { setLibraryCategory(next); setPage(1); setClips([]); setChosen(null); };
  const pickPack = (next: number | null) => { setPack(next); setReferences(null); setReferencePage(0); setChosen(null); void loadReferences(1, next); };
  const chosenCategory = libraryCategories.find((c) => c.id === libraryCategory);
  const top = chosenCategory?.parentId ?? chosenCategory?.id ?? null;
  // One row of the side list: name on the left, how many on the right. Sub-categories sit indented under their parent.
  const row = (key: string, label: string, count: number | null, on: boolean, click: () => void, child = false) => (
    <button key={key} aria-pressed={on} onClick={click} title={label} style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: child ? 28 : 32, padding: child ? '0 8px 0 10px' : '0 8px 0 10px', border: 'none', borderRadius: 8, textAlign: 'left', background: on ? '#EFEBFF' : 'transparent', color: on ? '#5B3DF5' : child ? '#52525B' : '#111113', font: `${on || !child ? 500 : 400} ${child ? 12.5 : 13}px/1.3 Satoshi` }}>
      <span style={{ flex: 1, minWidth: 0, whiteSpace: 'normal', padding: '6px 0' }}>{label}</span>
      {count !== null && <span style={{ font: '400 12px/1 Satoshi', color: on ? '#5B3DF5' : '#A1A1AA' }}>{count}</span>}
    </button>
  );
  const sidebar = filter === 'Generic' && libraryCategories.length > 0 ? <>
    {row('all', 'All clips', null, libraryCategory === null, () => pickCategory(null))}
    {libraryCategories.filter((c) => c.parentId === null).map((c) => {
      const kids = top === c.id ? libraryCategories.filter((x) => x.parentId === c.id) : [];
      return (
        <div key={c.id}>
          {row(String(c.id), c.name, c.count, libraryCategory === c.id, () => pickCategory(c.id))}
          {kids.length > 0 && <div style={{ margin: '2px 0 4px 12px', paddingLeft: 6, borderLeft: '1px solid #E2E2DD' }}>{kids.map((x) => row(String(x.id), x.name, x.count, libraryCategory === x.id, () => pickCategory(x.id), true))}</div>}
        </div>
      );
    })}
  </> : filter === 'Character' && packs.length > 0 ? <>
    {row('all', 'All scenes', null, pack === null, () => pickPack(null))}
    {packs.map((x) => row(String(x.id), x.name.replace(/^Plain Backdrop: /, ''), x.count, pack === x.id, () => pickPack(x.id)))}
  </> : null;
  const outline = (on: boolean) => ({ outline: on ? '3px solid #5B3DF5' : 'none', outlineOffset: 2 });
  const small = { height: 36, padding: '0 10px', whiteSpace: 'nowrap', borderRadius: 10, font: '500 13px/1 Satoshi' } as const;
  const reference = chosen && 'reference' in chosen ? chosen.reference : null;
  const preview = chosen && ('clip' in chosen ? chosen.clip.signedUrl : 'url' in chosen ? chosen.url : null);

  return (
    <Dialog title={`${picking.replace ? 'Replace' : 'Add'} B-roll · Scene ${scene.sceneNumber}`} width={1100} onClose={onClose}
      head={<>
        <div style={{ display: 'flex', background: '#ECECE8', borderRadius: 10, padding: 3, gap: 2 }}>
          {FILTERS.map((f) => <button key={f} aria-pressed={filter === f} onClick={() => { setFilter(f); setChosen(null); setScenesPicked([]); setMessage(''); setPage(1); }} style={{ height: 30, padding: '0 10px', border: 'none', borderRadius: 7, background: filter === f ? '#fff' : 'transparent', font: '500 13px/1 Satoshi' }}>{f}</button>)}
        </div>
        <input ref={file} type="file" accept="video/mp4,video/quicktime,video/webm,video/x-msvideo,image/jpeg,image/png,image/webp" hidden onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
        <button className="secondary" disabled={uploading} onClick={() => file.current?.click()} style={{ ...small, marginLeft: 'auto' }}>Upload your own</button>
      </>}>
      {(message || v1.error) && <div role="status" style={{ font: '400 13px/1.5 Satoshi', color: '#B42318', marginBottom: 10 }}>{message || v1.error}</div>}
      {pending && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', border: '1px solid #ECECE8', borderRadius: 12, padding: '10px 14px', marginBottom: 12, font: '400 13.5px/1.4 Satoshi' }}>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pending.name}</span>
          <select aria-label="Library category" value={category} onChange={(e) => setCategory(e.target.value)} style={{ height: 36, border: '1px solid #E2E2DD', borderRadius: 8, padding: '0 8px' }}>
            <option value="">Choose a library category</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <button className="primary" disabled={uploading || !category} onClick={() => void upload()} style={small}>{uploading ? 'Uploading…' : 'Save to library'}</button>
          <button className="secondary" disabled={uploading} onClick={() => setPending(null)} style={small}>Cancel</button>
        </div>
      )}
      <div style={{ display: 'flex', gap: 20 }}>
        {sidebar && <nav aria-label={filter === 'Character' ? 'Scene categories' : 'B-roll categories'} style={{ width: 178, flexShrink: 0, height: 448, overflow: 'auto', borderRight: '1px solid #ECECE8', paddingRight: 10, boxSizing: 'border-box' }}>{sidebar}</nav>}
        <div style={{ flex: 1, minWidth: 0, height: 440, overflow: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(126px, 1fr))', gap: 14, alignContent: 'start', padding: 4 }}>
          {character.map((t) => (
            <button key={`t${t.id}`} onClick={() => void api.characterTakeUrl(id, t.id).then((r) => setChosen({ takeId: t.id, url: r.url })).catch((e) => setMessage(e.message))} style={{ border: 'none', background: 'none', padding: 0, textAlign: 'left', ...outline(!!chosen && 'takeId' in chosen && chosen.takeId === t.id) }}>
              <div style={{ aspectRatio: '9 / 16', background: '#ECECE8', borderTop: `4px solid ${COLOR.character}`, overflow: 'hidden' }}>{takeUrls[t.id] && <video src={takeUrls[t.id]} muted preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}</div>
              <div style={{ font: '500 12px/1.4 Satoshi', marginTop: 8 }}>Take {t.number}</div><div style={{ font: '400 11.5px/1.4 Satoshi', color: '#71717A' }}>Character</div>
            </button>
          ))}
          {suggested.map((a) => (
            <button key={`s${a.id}`} aria-label={`Suggested scene image ${a.id}`} aria-pressed={scenesPicked.includes(a.id)} title={a.rec.reason ?? undefined} onClick={() => toggleScene(a)} style={{ border: 'none', background: 'none', padding: 0, textAlign: 'left', ...outline(scenesPicked.includes(a.id)) }}>
              <div style={{ aspectRatio: '9 / 16', borderTop: `4px solid ${COLOR.character}`, background: a.thumbUrl ? `#ECECE8 url('${a.thumbUrl}') center/cover` : '#ECECE8' }} />
              <div style={{ font: '500 12px/1.4 Satoshi', marginTop: 8 }}>At {Math.round(a.rec.startMs / 1000)}s for {Math.round(a.rec.durationMs / 1000)}s</div><div style={{ font: '400 11.5px/1.4 Satoshi', color: '#5B3DF5' }}>Character · Suggested</div>
            </button>
          ))}
          {filter === 'Character' && (references ?? []).map((a) => (
            <button key={`r${a.id}`} aria-label={a.originalFilename ?? `Reference ${a.id}`} aria-pressed={scenesPicked.includes(a.id)} onClick={() => toggleScene(a)} style={{ position: 'relative', border: 'none', background: 'none', padding: 0, ...outline(scenesPicked.includes(a.id)) }}>
              {scenesPicked.includes(a.id) && <span aria-hidden style={{ position: 'absolute', top: 10, right: 6, zIndex: 1, width: 20, height: 20, borderRadius: '50%', background: '#5B3DF5', color: '#fff', font: '500 12px/20px Satoshi', textAlign: 'center' }}>{scenesPicked.indexOf(a.id) + 1}</span>}
              <div style={{ aspectRatio: '9 / 16', borderTop: `4px solid ${COLOR.character}`, background: a.thumbUrl ? `#ECECE8 url('${a.thumbUrl}') center/cover` : '#ECECE8' }} />
            </button>
          ))}
          {filter === 'Character' && referencePage > 0 && <button className="secondary" onClick={() => void loadReferences(referencePage)} style={{ ...small, gridColumn: '1 / -1' }}>Load more</button>}
          {filter === 'Character' && references?.length === 0 && <div style={{ gridColumn: '1 / -1', ...hint }}>The reference repository is empty.</div>}
          {generic.map((c) => (
            <button key={c.id} onClick={() => setChosen({ clip: c })} style={{ border: 'none', background: 'none', padding: 0, textAlign: 'left', minWidth: 0, ...outline(!!chosen && 'clip' in chosen && chosen.clip.id === c.id) }}>
              <div style={{ aspectRatio: '9 / 16', background: '#ECECE8', borderTop: `4px solid ${COLOR.generic}`, overflow: 'hidden' }}>{c.signedUrl && <video src={c.signedUrl} muted preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}</div>
              <div style={{ font: '500 12px/1.4 Satoshi', marginTop: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</div><div style={{ font: '400 11.5px/1.4 Satoshi', color: c.note ? '#5B3DF5' : '#71717A' }}>{c.note ? 'Generic · Recommended' : 'Generic'}</div>
            </button>
          ))}
          {filter === 'Character' && !references && referencePage === 0 && <div style={{ gridColumn: '1 / -1', ...hint }}>Loading…</div>}
          {filter !== 'Character' && library === 'failed' && <div role="alert" style={{ gridColumn: '1 / -1', ...hint, color: '#B42318' }}>The library could not be loaded. <button className="secondary" onClick={() => { setMessage(''); setAttempt((n) => n + 1); }} style={{ ...small, marginLeft: 8 }}>Try again</button></div>}
          {filter !== 'Character' && library === 'loading' && <div style={{ gridColumn: '1 / -1', ...hint }}>Loading…</div>}
          {filter !== 'Character' && library === 'ready' && !character.length && !generic.length && !suggested.length && <div style={{ gridColumn: '1 / -1', ...hint }}>{filter === 'Recommended' ? 'Nothing recommended for this scene. Look under Generic or Character.' : 'No clips yet. Upload your own.'}</div>}
          {more && filter !== 'Character' && library === 'ready' && <button className="secondary" onClick={() => setPage((p) => p + 1)} style={{ ...small, gridColumn: '1 / -1' }}>Load more</button>}
        </div>
        <div style={{ width: 230, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {reference?.thumbUrl ? <div style={{ width: 230, height: 300, background: `#ECECE8 url('${reference.thumbUrl}') center/contain no-repeat` }} /> : preview ? <Video key={preview} width={230} height={330} url={preview} /> : <div style={{ width: 230, height: 330, background: '#F4F4F1', display: 'grid', placeItems: 'center', padding: 20, boxSizing: 'border-box', textAlign: 'center', font: '400 13px/1.5 Satoshi', color: '#71717A' }}>Pick a clip to preview it in the scene.</div>}
          <div style={{ display: 'flex', height: 20, gap: 2, font: '500 11px/20px Satoshi', textAlign: 'center' }}>
            {picking.startMs > 0 && <span style={{ flex: Math.max(picking.startMs, 900), background: '#E4E4DE', overflow: 'hidden' }}>Original</span>}
            <span style={{ flex: picking.durationMs, background: making || (chosen && 'takeId' in chosen) ? COLOR.character : COLOR.generic, color: '#fff', overflow: 'hidden' }}>B-roll</span>
            {scene.durationMs > picking.startMs + picking.durationMs && <span style={{ flex: Math.max(scene.durationMs - picking.startMs - picking.durationMs, 900), background: '#E4E4DE', overflow: 'hidden' }}>Original</span>}
          </div>
          {making ? <>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, font: '500 13.5px/1.3 Satoshi' }}>Videos per scene
              <select value={count} onChange={(e) => setCount(Number(e.target.value))} style={{ height: 34, border: '1px solid #E2E2DD', borderRadius: 8, background: '#fff', font: '500 13.5px/1 Satoshi', padding: '0 8px' }}>
                {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <div style={{ font: '400 12.5px/1.3 Satoshi', color: '#71717A' }}>{scenesPicked.length ? `${scenesPicked.length} ${scenesPicked.length === 1 ? 'scene' : 'scenes'} picked · ${total} ${total === 1 ? 'video' : 'videos'}` : 'Pick one or more scene images.'}</div>
            <button className="primary" disabled={v1.busy || !scenesPicked.length || !!picking.replace} onClick={create} style={{ height: 44, borderRadius: 11, font: '500 14.5px/1 Satoshi' }}>Make with my character</button>
            {picking.replace && <div style={{ ...hint, fontSize: 12.5, textAlign: 'center' }}>To add Character B-roll, use Add another or Add B-roll here.</div>}
          </> : <button className="primary" disabled={v1.busy || !chosen} onClick={() => { if (!chosen || 'reference' in chosen) return; if ('clip' in chosen) onUse(chosen.clip, scene); else onCharacter(chosen.takeId, scene); }} style={{ height: 44, borderRadius: 11, font: '500 14.5px/1 Satoshi' }}>{picking.replace ? 'Use this B-roll' : 'Add this B-roll'}</button>}
        </div>
      </div>
    </Dialog>
  );
}
