'use client';

/** The V1 screens' shared pieces, built to the approved design: scale-to-fit stage, icons, video frame, shimmer and pop-up. */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import AppShell from '@/components/AppShell';
import './v1.css';

export const card: CSSProperties = { background: '#fff', border: '1px solid #ECECE8', borderRadius: 16, boxSizing: 'border-box' };
export const title = (size: number): CSSProperties => ({ margin: 0, font: `500 ${size}px/1.2 Satoshi`, letterSpacing: '-0.02em' });
export const muted: CSSProperties = { font: '400 15px/1.5 Satoshi', color: '#71717A' };

export const ICONS = {
  sparkle: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z'],
  prev: ['m15 18-6-6 6-6'], next: ['m9 18 6-6-6-6'], check: ['M20 6 9 17l-5-5'], plus: ['M12 5v14M5 12h14'],
  regen: ['M3 12a9 9 0 0 1 15-6.7L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-15 6.7L3 16', 'M3 21v-5h5'],
  pencil: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  reset: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  film: ['M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z'],
  layers: ['M12 2 22 7 12 12 2 7Z M2 17l10 5 10-5 M2 12l10 5 10-5'],
  image: ['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z M21 15l-3.1-3.1a2 2 0 0 0-2.8 0L6 21'],
  camera: ['m16 13 5.2 3.5a.5.5 0 0 0 .8-.4V7.9a.5.5 0 0 0-.8-.4L16 11 M4 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z'],
  assemble: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z M19 3v4M17 5h4'],
};
export function Icon({ name, size = 17, color = 'currentColor', width = 2 }: { name: keyof typeof ICONS; size?: number; color?: string; width?: number }) {
  return <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">{ICONS[name].map((d) => <path key={d} d={d} />)}</svg>;
}
export const PlayGlyph = ({ size, playing = false, color = '#111' }: { size: number; playing?: boolean; color?: string }) =>
  <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill={color} style={playing ? undefined : { marginLeft: 2 }}><path d={playing ? 'M6 4.5h4v15H6zM14 4.5h4v15h-4z' : 'M7 4.5v15l13-7.5z'} /></svg>;

/** Each screen has a fixed design width and is zoomed to fit what is beside the sidebar. Desktop only. */
export function Stage({ width, height, max = 1, children, overlay }: { width: number; height: number; max?: number; children: ReactNode; overlay?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => setZoom(Math.max(0.4, Math.min(max, el.clientWidth / width, el.clientHeight / height)));
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [width, height, max]);
  return (
    <AppShell fullscreen>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
        {overlay && <div className="v1" style={{ flex: 'none', height: 'auto', overflow: 'visible', display: 'block' }}>{overlay}</div>}
        <div className="v1" ref={ref}><div style={{ zoom, width, flexShrink: 0 }}>{children}</div></div>
      </div>
    </AppShell>
  );
}

export function Dialog({ title: heading, width, onClose, children, head }: { title: string; width: number; onClose: () => void; children: ReactNode; head?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    box.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close.current(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  return (
    <div className="v1" onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(17,17,19,.42)', height: 'auto', padding: 20, boxSizing: 'border-box' }}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={heading} onClick={(e) => e.stopPropagation()} style={{ width, maxWidth: '100%', maxHeight: '100%', overflow: 'auto', background: '#fff', borderRadius: 20, boxShadow: '0 24px 64px rgba(20,16,40,.3)', boxSizing: 'border-box', padding: '24px 28px 26px', outline: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <div style={{ font: '500 20px/1.2 Satoshi', whiteSpace: 'nowrap' }}>{heading}</div>
          {head}
          <button aria-label="Close" onClick={onClose} style={{ marginLeft: head ? 0 : 'auto', width: 34, height: 34, border: 'none', borderRadius: 10, background: '#F4F4F1', fontSize: 18 }}>×</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** All scenes as separate files in one zip. Shown once every scene has a video. */
export function DownloadScenes({ href, ready, style }: { href: string; ready: boolean; style: CSSProperties }) {
  return ready ? <a className="secondary" href={href} download title="Each scene as its own file, for your editor" style={{ ...style, whiteSpace: 'nowrap' }}>Download scenes</a> : null;
}

export const Shimmer = () => <div style={{ position: 'absolute', inset: 0, zIndex: 3 }}><div style={{ position: 'absolute', inset: 0, background: 'rgba(255,255,255,.3)' }} /><div className="sw" /></div>;

/** A square-cornered 9:16 picture that plays on click. Its link is asked for when it appears unless it is already known. */
export function Video({ width, height, url, load, playSize = 52, children }: { width: number; height: number; url?: string | null; load?: () => Promise<string>; playSize?: number; children?: ReactNode }) {
  const video = useRef<HTMLVideoElement>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const loader = useRef(load);
  loader.current = load;
  const lazy = !!load && !url;
  useEffect(() => {
    if (!lazy) return;
    let gone = false;
    loader.current!().then((u) => { if (!gone) setLoaded(u); }).catch((e) => { if (!gone) setError(e.message); });
    return () => { gone = true; };
  }, [lazy]);
  const src = url ?? loaded;
  return (
    <div style={{ width, height, flexShrink: 0, position: 'relative', overflow: 'hidden', background: src ? '#111' : '#ECECE8' }}>
      {src && <video ref={video} src={src} preload="metadata" playsInline onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
      {src && <button aria-label={playing ? 'Pause' : 'Play'} onClick={(e) => { e.stopPropagation(); const v = video.current!; if (v.paused) void v.play(); else v.pause(); }} style={{ position: 'absolute', inset: 0, width: '100%', border: 'none', background: 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {!playing && <span style={{ width: playSize, height: playSize, borderRadius: '50%', background: 'rgba(255,255,255,.94)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><PlayGlyph size={Math.round(playSize * 0.36)} /></span>}
      </button>}
      {error && <div role="alert" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', padding: 14, textAlign: 'center', font: '400 13px/1.4 Satoshi', color: '#B42318' }}>{error}</div>}
      {children}
    </div>
  );
}

export const tenths = (s: number) => `${clock(s)}.${Math.floor((s * 10) % 10)}`;
export const clock = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
