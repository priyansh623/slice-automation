'use client';

/** One data hook for the V1 screens, and what shows while it loads or when something is wrong. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import LoadError from '@/components/LoadError';
import { visibleInterval } from '@/lib/client/visible-interval';
import { api, ApiError, type Progress, type V1State } from '@/lib/v1/client';
import { noticeAction } from '@/lib/v1/notice-action';
import { Stage } from './kit';

/**
 * A screen's data. The project is read once; while work is running only the small progress read repeats (paused in a hidden tab), and the project is
 * read again only when a task changed. Leaving the screen stops asking; the work continues in the background.
 */
export function useV1(id: string) {
  const [state, setState] = useState<V1State | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const signature = useRef('');

  const reload = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([api.state(id), api.progress(id)]);
      signature.current = JSON.stringify(p.tasks);
      setState(s); setProgress(p); setFailed(null);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'wrong_workflow') window.location.replace('/video-projects');
      else setFailed(e instanceof Error ? e.message : 'Could not load.');
    }
  }, [id]);

  useEffect(() => { signature.current = ''; setState(null); setProgress(null); void reload(); }, [reload]);

  const active = !!progress?.active;
  useEffect(() => {
    if (!active) return;
    return visibleInterval(async () => {
      const p = await api.progress(id).catch(() => null);
      if (!p) return;
      // Both change together: "updating" ends when the new video is on screen, not before.
      if (JSON.stringify(p.tasks) !== signature.current) { const s = await api.state(id).catch(() => null); if (!s) return; signature.current = JSON.stringify(p.tasks); setState(s); }
      setProgress(p);
    }, 4000);
  }, [active, id]);

  /** Runs one action, shows its error, then reads again (not when the person is leaving for another screen). Buttons are disabled meanwhile, so a double click sends one request. */
  const run = useCallback(async (action: () => Promise<unknown>, leaving = false): Promise<boolean> => {
    setBusy(true); setError('');
    try { await action(); if (!leaving) await reload(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : 'That did not work.'); await reload(); return false; }
    finally { setBusy(false); }
  }, [reload]);

  return { state, progress, failed, error, busy, reload, run };
}
export type V1 = ReturnType<typeof useV1>;

export function Loading({ v1 }: { v1: V1 }) {
  return <Stage width={600} height={200}>{v1.failed ? <LoadError message={v1.failed} onRetry={() => void v1.reload()} /> : <p style={{ textAlign: 'center', color: '#71717A' }}>Loading…</p>}</Stage>;
}

const small = { height: 28, borderRadius: 8, padding: '0 12px', fontSize: 12.5, fontWeight: 500 } as const;
const twoLines = { flex: 1, minWidth: 0, overflow: 'hidden', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, font: '400 13px/1.45 Satoshi' } as const;

/**
 * The newest unread notification (and any error) as a compact bar of at most two lines of text. It takes its own space above the screen, so it never
 * covers a button. The others are counted and follow as each one is dismissed or opened.
 */
export function Notes({ v1 }: { v1: V1 }) {
  const router = useRouter();
  const here = usePathname();
  const notices = v1.progress?.notices ?? [];
  const notice = notices[0];
  const state = v1.state;
  const autoRead = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Auto-dismiss the current notification after 30s.
  useEffect(() => {
    if (!notice || !state) return;
    if (autoRead.current) clearTimeout(autoRead.current);
    autoRead.current = setTimeout(() => { void v1.run(() => api.markRead([notice.id])); }, 30_000);
    return () => { if (autoRead.current) clearTimeout(autoRead.current); };
  }, [notice?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!state || (!v1.error && !notice)) return null;
  const action = notice && noticeAction(notice, { productionStarted: state.project.productionStarted, hasVideo: !!state.latest });
  const target = action && `/v1/${state.project.id}${action.path ? `/${action.path}` : ''}`;
  const read = () => v1.run(() => api.markRead([notice!.id]));
  const bar = { pointerEvents: 'auto', width: 560, maxWidth: '100%', boxSizing: 'border-box', background: '#fff', border: '1px solid #ECECE8', borderRadius: 12, padding: '8px 10px 8px 16px', display: 'flex', gap: 10, alignItems: 'center', minHeight: 46 } as const;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '10px 16px 0' }}>
      {v1.error && <div role="alert" style={bar}><span title={v1.error} style={{ ...twoLines, color: '#B42318' }}>{v1.error}</span></div>}
      {notice && (
        <div role="status" style={bar}>
          <span title={notice.message} style={twoLines}>{notice.message}</span>
          {notices.length > 1 && <span style={{ font: '400 12px/1 Satoshi', color: '#71717A', whiteSpace: 'nowrap' }}>+{notices.length - 1} more</span>}
          {target !== here && <button className="primary" style={small} onClick={() => void read().then(() => router.push(target!))}>{action!.label}</button>}
          <button className="secondary" style={small} disabled={v1.busy} onClick={() => void read()}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
