'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { api, type V1State } from '@/lib/v1/client';
import { DownloadScenes, Icon, PlayGlyph, Stage, card, clock, muted, title } from '../../kit';
import { Loading, Notes, useV1, type V1 } from '../../ui';

type Cut = V1State['videos'][number];

/** The first cut, the updated video, and the export of exactly the approved file. */
export default function Review() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const v1 = useV1(id);
  if (!v1.state) return <Loading v1={v1} />;
  const videos = v1.state.videos.filter((v) => v.kind !== 'export');
  const latest = videos.find((v) => v.status === 'completed');
  const tasks = v1.progress?.tasks ?? [];
  const making = videos[0] && ['pending', 'processing'].includes(videos[0].status) ? videos[0] : undefined;
  const waiting = tasks.some((t) => t.key === 'video:waiting');
  const failed = videos[0]?.status === 'failed' ? videos[0] : undefined;
  if (making || waiting || failed) return <Preparing id={id} v1={v1} previous={latest} failed={failed} making={!!making} />;
  if (!latest) {
    return (
      <Stage width={640} height={240}>
        <div style={{ textAlign: 'center' }}>
          <h1 style={title(28)}>No finished video yet</h1>
          <button className="primary" onClick={() => router.push(`/v1/${id}/progress`)} style={{ marginTop: 20, height: 50, padding: '0 30px', borderRadius: 12, font: '500 16px/1 Satoshi' }}>See progress</button>
        </div>
      </Stage>
    );
  }
  return <Ready key={latest.id} id={id} v1={v1} state={v1.state} cut={latest} />;
}

function Preparing({ id, v1, previous, failed, making }: { id: string; v1: V1; previous?: Cut; failed?: Cut; making: boolean }) {
  const router = useRouter();
  const tasks = v1.progress?.tasks ?? [];
  const scenes = tasks.filter((t) => t.row === 'scenes');
  const scenesBusy = scenes.filter((t) => ['queued', 'generating', 'saving'].includes(t.state)).length;
  const broll = tasks.filter((t) => t.row === 'broll');
  const brollReady = broll.filter((t) => t.state === 'ready').length;
  const steps = [
    { title: 'Scenes', note: scenesBusy ? `${scenesBusy} still generating` : 'Your chosen takes are ready', done: scenes.length - scenesBusy, total: scenes.length || 1, state: scenesBusy ? 'run' : 'done' },
    { title: 'B-roll', note: broll.length ? `${brollReady} of ${broll.length} ready` : 'Your timeline is saved', done: broll.length ? brollReady : 1, total: broll.length || 1, state: !broll.length || brollReady === broll.length ? 'done' : 'run' },
    { title: 'Assembling the video', note: failed ? failed.error ?? 'It could not be assembled.' : making ? tasks.find((t) => t.row === 'video' && t.state === 'generating')?.label ?? 'Starting' : 'Starts when the rest is ready', done: 0, total: 1, state: failed ? 'failed' : making ? 'run' : 'pending' },
  ];
  return (
    <Stage width={880} height={620} overlay={<Notes v1={v1} />}>
      <div style={{ ...card, borderRadius: 20, width: 640, margin: '0 auto', padding: '34px 36px 36px' }}>
        <h1 style={title(28)}>{previous ? 'Preparing your updated video' : 'Preparing your video'}</h1>
        <div style={{ ...muted, marginTop: 8 }}>Soma is working on every change at the same time. This page moves on by itself, and the work carries on if you leave it.</div>
        <div style={{ marginTop: 28, display: 'flex', flexDirection: 'column', gap: 22 }}>
          {steps.map((s) => (
            <div key={s.title}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div style={{ width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  {s.state === 'run' ? <svg className="spin" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#5B3DF5" strokeWidth="2.5" strokeLinecap="round"><path d="M12 3a9 9 0 1 0 9 9" /></svg>
                    : s.state === 'done' ? <span style={{ width: 22, height: 22, borderRadius: '50%', background: '#111113', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="check" size={12} width={3.5} /></span>
                      : <span style={{ width: 20, height: 20, borderRadius: '50%', border: `2px solid ${s.state === 'failed' ? '#B42318' : '#D4D4CE'}`, boxSizing: 'border-box' }} />}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}><div style={{ font: '500 16px/1.3 Satoshi' }}>{s.title}</div><div style={{ font: '400 13px/1.4 Satoshi', color: s.state === 'failed' ? '#B42318' : '#71717A', marginTop: 2 }}>{s.note}</div></div>
                <div style={{ font: '500 13px/1 Satoshi', color: '#52525B' }}>{s.state === 'done' ? 'Done' : s.state === 'run' ? 'In progress' : s.state === 'failed' ? 'Failed' : 'Waiting'}</div>
              </div>
              <div style={{ height: 4, background: '#ECECE8', margin: '10px 0 0 42px' }}><div style={{ height: '100%', width: `${Math.round(((s.state === 'done' ? s.total : s.done) / s.total) * 100)}%`, background: '#111113' }} /></div>
            </div>
          ))}
        </div>
        {failed && <button className="primary" disabled={v1.busy} onClick={() => void v1.run(() => api.applyChanges(id))} style={{ marginTop: 24, height: 46, padding: '0 22px', borderRadius: 11, font: '500 15px/1 Satoshi' }}>Try again</button>}
        {previous && <div style={{ font: '400 13px/1.5 Satoshi', color: '#71717A', marginTop: 26 }}>Your previous video stays available until the new one is ready. <a href={api.downloadHref(id, previous.id)} style={{ color: '#5B3DF5' }} hidden={!previous.approvedAt}>Download it</a></div>}
        <div style={{ display: 'flex', gap: 12, marginTop: 20 }}>
          <button className="secondary" onClick={() => router.push(`/v1/${id}/broll`)} style={{ flex: 1, height: 46, borderRadius: 11, font: '500 15px/1 Satoshi' }}>Back to B-rolls</button>
          <button className="primary" onClick={() => router.push('/v1/new')} style={{ flex: 1, height: 46, borderRadius: 11, font: '500 15px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}><Icon name="plus" size={16} width={2.4} />Start another project</button>
        </div>
      </div>
    </Stage>
  );
}

function Ready({ id, v1, state, cut }: { id: string; v1: V1; state: V1State; cut: Cut }) {
  const router = useRouter();
  const video = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState(0);
  useEffect(() => { api.videoUrl(id, cut.id).then((r) => setUrl(r.signedUrl)).catch((e) => setError(e.message)); }, [id, cut.id]);

  const first = cut.kind === 'first_cut';
  const approved = !!cut.approvedAt;
  const scenes = state.latest?.sceneCount ?? 0;
  const broll = state.latest?.brollCount ?? 0;
  const done = length ? (at / length) * 100 : 0;
  // Marks where each scene starts, from the scene lengths.
  const total = state.scenes.reduce((n, s) => n + (s.duration ?? 0), 0);
  const ticks = total ? state.scenes.slice(1).map((_, i) => (state.scenes.slice(0, i + 1).reduce((n, s) => n + (s.duration ?? 0), 0) / total) * 100) : [];
  const toggle = () => { const v = video.current; if (v) { if (v.paused) void v.play(); else v.pause(); } };
  const scrub = (e: React.MouseEvent<HTMLElement>) => { const r = e.currentTarget.getBoundingClientRect(); if (video.current && length) video.current.currentTime = ((e.clientX - r.left) / r.width) * length; };
  const approve = () => void v1.run(() => api.approveVideo(id, cut.id));

  // "Export without B-roll" was already the decision, so the finished video is exported without asking again.
  const wanted = useSearchParams().get('export') === '1' && !approved && !cut.stale && broll === 0 && !state.latest?.brollChanged;
  const asked = useRef(false);
  useEffect(() => { if (wanted && !asked.current) { asked.current = true; approve(); } });

  const player = (w: number, h: number, play: number, overlayBar: boolean) => (
    <div style={{ width: w, height: h, flexShrink: 0, position: 'relative', overflow: 'hidden', background: '#111', boxShadow: '0 8px 24px rgba(20,16,40,.14)' }}>
      {url && <video ref={video} src={url} playsInline preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)} onLoadedMetadata={(e) => setLength(e.currentTarget.duration)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
      <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggle} style={{ position: 'absolute', inset: 0, width: '100%', border: 'none', background: 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {!playing && url && <span style={{ width: play, height: play, borderRadius: '50%', background: 'rgba(255,255,255,.94)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><PlayGlyph size={24} /></span>}
      </button>
      {error && <div role="alert" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: '#fff', padding: 20, textAlign: 'center' }}>{error}</div>}
      {overlayBar && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 2, padding: '44px 14px 12px', background: 'linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.65))', display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div onClick={scrub} style={{ height: 5, background: 'rgba(255,255,255,.35)', cursor: 'pointer' }}><div style={{ height: '100%', width: `${done}%`, background: '#fff' }} /></div>
        <div style={{ font: '500 12.5px/1 Satoshi', color: '#fff', fontVariantNumeric: 'tabular-nums' }}>{clock(at)} / {clock(length)}</div>
      </div>}
    </div>
  );
  const download = (height: number) => <a className="primary" href={api.downloadHref(id, cut.id)} download style={{ height, borderRadius: 14, font: '500 17px/1 Satoshi' }}>Download video</a>;
  const more = <button className="secondary" onClick={() => router.push(`/v1/${id}/scenes`)} style={{ height: 56, borderRadius: 14, font: '500 17px/1 Satoshi' }}>Make More Changes</button>;
  const stale = cut.stale && !approved;
  // Choices made after the export are not in the exported file; say so rather than calling it current.
  const outdated = approved && (cut.stale || state.scenes.some((s) => s.pendingInVideo));

  if (approved || !first) {
    return (
      <Stage width={1000} height={760} overlay={<Notes v1={v1} />}>
        <div style={{ width: 960, margin: '0 auto', display: 'flex', gap: 64, alignItems: 'center' }}>
          <div style={{ width: 360, flexShrink: 0 }}>
            {player(360, 640, 68, false)}
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 14 }}>
              <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggle} style={{ width: 40, height: 40, border: 'none', borderRadius: '50%', background: '#111113', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}><PlayGlyph size={14} playing={playing} color="#fff" /></button>
              <div onClick={scrub} style={{ flex: 1, height: 24, display: 'flex', alignItems: 'center', cursor: 'pointer' }}><div style={{ flex: 1, height: 5, background: '#DDDDD8', position: 'relative' }}><div style={{ height: '100%', width: `${done}%`, background: '#5B3DF5' }} />{ticks.map((t) => <span key={t} style={{ position: 'absolute', top: -3, bottom: -3, width: 2, background: '#fff', left: `${t}%` }} />)}</div></div>
              <span style={{ font: '500 13px/1 Satoshi', fontVariantNumeric: 'tabular-nums' }}>{clock(at)} / {clock(length)}</span>
            </div>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 style={{ ...title(36), lineHeight: 1.15 }}>{approved ? 'Your video is exported' : 'Your updated video is ready'}</h1>
            <div style={{ font: '400 16px/1.55 Satoshi', color: '#52525B', marginTop: 14 }}>{approved ? (outdated ? 'This is the video you approved. Changes made since then are not in it.' : 'This is the exact video you approved.') : stale ? 'You have made changes since this video was assembled. Apply them in Make Changes first.' : 'Every change is in. Watch it through, then approve it or make more changes.'}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 32 }}>
              {approved ? download(56) : <button className="primary" disabled={v1.busy || stale} onClick={approve} style={{ height: 56, borderRadius: 14, font: '500 17px/1 Satoshi' }}>Approve and Export</button>}
              {more}
              <DownloadScenes href={api.scenesHref(id)} ready={state.scenes.every((s) => !!s.selectedGenerationId)} style={{ height: 48, borderRadius: 14, font: '500 15px/1 Satoshi' }} />
            </div>
            <div style={{ font: '400 13px/1.5 Satoshi', color: '#71717A', marginTop: 16 }}>Making more changes keeps everything you selected.</div>
          </div>
        </div>
      </Stage>
    );
  }

  const checklist = [['film', 'Scenes assembled in script order'], ...(broll ? [['layers', 'B-roll overlays placed on matching scenes']] : [])] as Array<['film' | 'layers', string]>;
  return (
    <Stage width={1041} height={760} overlay={<Notes v1={v1} />}>
      <div style={{ width: 1001, margin: '0 auto', padding: '40px 0 0' }}>
        <h1 style={{ ...title(28), marginBottom: 23 }}>Review your first cut</h1>
        <div style={{ display: 'flex', gap: 24, height: 647 }}>
          <div style={{ ...card, borderRadius: 20, padding: '21px 22px 22px', width: 363, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            {player(297, 529, 64, true)}
            <div style={{ display: 'flex', gap: 6, background: '#ECECE8', borderRadius: 14, padding: 3, marginTop: 16, alignSelf: 'stretch' }}>
              {[[length ? clock(length) : '–', 'Duration'], [scenes, 'Scenes'], [broll, 'B-roll']].map(([v, l]) => (
                <div key={l} style={{ flex: 1, height: 51, borderRadius: 10, background: '#fff', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3 }}><span style={{ font: '500 17px/1 Satoshi' }}>{v}</span><span style={{ font: '400 12px/1 Satoshi', color: '#71717A' }}>{l}</span></div>
              ))}
            </div>
          </div>
          <div style={{ ...card, borderRadius: 20, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '26px 26px 8px' }}>
              <div style={{ ...title(26), marginBottom: 22 }}>Your first cut is ready</div>
              {checklist.map(([icon, line]) => (
                <div key={line} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '18px 0', borderTop: '1px solid #F0F0EC' }}>
                  <span style={{ width: 40, height: 40, flexShrink: 0, borderRadius: '50%', background: '#111113', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon name={icon} size={19} width={1.8} /></span>
                  <span style={{ font: '500 16.5px/1.35 Satoshi', flex: 1 }}>{line}</span><Icon name="check" size={18} width={2.6} />
                </div>
              ))}
              {stale && <div style={{ font: '400 13.5px/1.5 Satoshi', color: '#B42318' }}>Changes were made after this video was assembled. Apply them in Make Changes before approving.</div>}
            </div>
            <div style={{ display: 'flex', gap: 12, padding: '16px 22px', borderTop: '1px solid #ECECE8', flexShrink: 0 }}>
              <button className="secondary" onClick={() => router.push(`/v1/${id}/scenes`)} style={{ height: 50, width: 170, borderRadius: 12, font: '500 16px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}><Icon name="pencil" />Make Changes</button>
              <button className="primary" disabled={v1.busy || stale} onClick={approve} style={{ flex: 1, height: 50, borderRadius: 12, font: '500 16px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}><Icon name="check" size={18} width={2.4} />Approve Video</button>
            </div>
          </div>
        </div>
      </div>
    </Stage>
  );
}
