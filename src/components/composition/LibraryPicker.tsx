'use client';

import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { api, C } from './types';

interface Clip { id: number; title: string; signedUrl: string | null; durationSeconds: number | null; userTags: string | null; subject: string | null; activity: string | null; setting: string | null; brand: string | null; description: string | null; categoryIds: number[]; brands?: { brandName: string | null; role: string }[]; createdAt: number }

/** The existing B-roll library (same endpoint and search as the library page). Choosing a clip adds it, or replaces the selected one. */
export default function LibraryPicker({ base, title, onPick, onClose }: { base: string; title: string; onPick: (clipId: number) => void; onClose: () => void }) {
  // Opened on purpose, so only now is anything read: ONE page (20 clips) at a time from the server, searched there, with Load more.
  const [clips, setClips] = useState<Clip[] | null>(null);
  const [q, setQ] = useState(''); const [debounced, setDebounced] = useState('');
  const [meta, setMeta] = useState({ page: 0, total: 0, hasMore: false }); const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);
  useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 300); return () => clearTimeout(t); }, [q]);
  const fetchPage = async (page: number) => {
    const mine = ++seq.current;
    const qs = new URLSearchParams({ page: String(page), pageSize: '20' }); if (debounced) qs.set('q', debounced);
    const r = await api<{ clips: Clip[]; total: number; hasMore: boolean }>(`${base}/broll-library?${qs}`);
    if (mine !== seq.current) return;
    if (!r.ok) { setError(r.data.error ?? 'Could not load the library.'); setMore(false); return; }
    setError(''); setClips((cur) => (page === 1 || !cur ? r.data.clips : [...cur, ...r.data.clips.filter((c) => !cur.some((x) => x.id === c.id))]));
    setMeta({ page, total: r.data.total, hasMore: r.data.hasMore }); setMore(false);
  };
  useEffect(() => { void fetchPage(1); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [debounced, base]);
  const shown = clips ?? [];
  return (
    <div role="dialog" aria-label={title} style={backdrop} onClick={onClose}>
      <div style={sheet} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div style={{ font: '700 16px/1.2 Satoshi' }}>{title}</div>
          <button aria-label="Close" onClick={onClose} style={{ border: 'none', background: 'none', cursor: 'pointer' }}><X size={18} /></button>
        </div>
        <div style={{ position: 'relative', marginBottom: 12 }}>
          <Search size={14} style={{ position: 'absolute', left: 10, top: 11, color: C.muted }} />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the B-roll library" style={{ width: '100%', height: 36, borderRadius: 9, border: `1px solid ${C.borderStrong}`, padding: '0 12px 0 30px', font: '400 13px/1 Satoshi', boxSizing: 'border-box' }} />
        </div>
        {error && <div className="alert alert-error">{error}</div>}
        {!clips && !error && <div style={{ color: C.muted, font: '400 13px/1 Satoshi' }}>Loading…</div>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 10, overflow: 'auto', maxHeight: '55vh' }}>
          {shown.map((c) => (
            <button key={c.id} onClick={() => onPick(c.id)} style={{ textAlign: 'left', border: `1px solid ${C.border}`, borderRadius: 10, background: '#fff', padding: 0, cursor: 'pointer', overflow: 'hidden' }}>
              {c.signedUrl ? <video src={c.signedUrl} muted preload="metadata" style={{ width: '100%', aspectRatio: '9 / 16', objectFit: 'cover', background: '#000', display: 'block' }} /> : <div style={{ aspectRatio: '9 / 16', background: C.soft }} />}
              <div style={{ padding: '6px 8px', font: '500 12px/1.3 Satoshi', color: C.text }}>{c.title}<div style={{ color: C.muted, font: '400 11px/1.3 Satoshi' }}>{c.durationSeconds ? `${c.durationSeconds}s` : ''}</div></div>
            </button>
          ))}
          {clips && shown.length === 0 && <div style={{ color: C.muted, font: '400 13px/1.4 Satoshi' }}>No clips match.</div>}
        </div>
        {meta.hasMore && <button onClick={() => { setMore(true); void fetchPage(meta.page + 1); }} disabled={more} style={{ marginTop: 12, height: 34, padding: '0 16px', borderRadius: 9, border: `1px solid ${C.borderStrong}`, background: '#fff', font: '600 13px/1 Satoshi', cursor: 'pointer' }}>{more ? 'Loading…' : `Load more (${shown.length} of ${meta.total})`}</button>}
      </div>
    </div>
  );
}
export const backdrop: React.CSSProperties = { position: 'fixed', inset: 0, background: 'rgba(17,17,19,.45)', display: 'grid', placeItems: 'center', zIndex: 50, padding: 16 };
export const sheet: React.CSSProperties = { width: 'min(760px, 100%)', maxHeight: '85vh', background: '#fff', borderRadius: 14, padding: 20, boxShadow: '0 20px 60px rgba(0,0,0,.25)' };
