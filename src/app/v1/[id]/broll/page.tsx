'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api, type Composition, type PendingChange, type V1State } from '@/lib/v1/client';
import { Dialog, DownloadScenes, PlayGlyph, Icon, Stage, card, tenths } from '../../kit';
import { ChangesMenu, ConfirmApply, type Change } from '../../changes';
import { COLOR, MIN, Picker, useBroll, type Picking, type Segment } from '../../broll';
import { Loading, Notes, useV1, type V1 } from '../../ui';

export default function Broll() {
  const { id } = useParams<{ id: string }>();
  const v1 = useV1(id);
  return v1.state ? <SelectBrolls id={id} v1={v1} state={v1.state} /> : <Loading v1={v1} />;
}

function SelectBrolls({ id, v1, state }: { id: string; v1: V1; state: V1State }) {
  const router = useRouter();
  const broll = useBroll(id, v1, state);
  const { comp, segs, error, edits, remember } = broll;
  const [key, setKey] = useState('');
  const [picking, setPicking] = useState<Picking | null>(null);
  const [held, setHeld] = useState<PendingChange[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [plain, setPlain] = useState(false);
  useEffect(() => { api.pending(id).then((r) => setHeld(r.changes)).catch(() => {}); }, [id, state]);
  const seg = segs.find((s) => s.key === key) ?? segs.find((s) => s.overlay) ?? segs[0];

  const latest = state.videos.find((v) => v.kind !== 'export' && v.status === 'completed');
  const updating = !!v1.progress?.tasks.some((t) => t.row === 'video' && (t.state === 'queued' || t.state === 'generating'));
  const changes: Change[] = [
    ...held.map((h) => ({ key: `r${h.screenId}`, heading: `Scene ${h.sceneNumber} · Regenerate`, detail: `${h.durationSeconds} seconds, prompt version ${h.promptVersion}`, paid: true })),
    ...(updating ? [] : state.scenes.filter((s) => s.pendingInVideo)).map((s) => ({ key: `t${s.id}`, heading: `Scene ${s.number} · Take`, detail: 'A different take is chosen than the one in your video.' })),
    ...edits.map((e, i) => ({ key: `b${i}`, heading: `Scene ${e.scene} · B-roll`, detail: e.text })),
  ];
  if (!changes.length && !updating && (latest?.stale || state.latest?.brollChanged)) changes.push({ key: 'stale', heading: 'Video', detail: 'The B-roll on the timeline is not in your video yet.' });
  const approve = () => void v1.run(async () => {
    if (held.length) { await api.approvePending(id, held); setHeld([]); }
    await api.applyChanges(id);
  }, true).then((ok) => { if (ok) { remember([]); router.push(`/v1/${id}/review`); } });

  const placed = comp?.overlays.length ?? 0;
  const exportPlain = () => void v1.run(async () => { await api.removeAllBroll(id); await api.applyChanges(id); }, true)
    .then((ok) => { if (ok) { remember([]); router.push(`/v1/${id}/review?export=1`); } });

  const total = comp?.totalMs || segs.reduce((n, s) => n + s.durationMs, 0) || 1;
  const o = seg?.overlay;
  const does = o ? broll.actions(seg!) : undefined;
  const free = segs.find((s) => s.scene.screenId === seg?.scene.screenId && !s.overlay && s.durationMs >= MIN);
  const gap = (s: Segment): Picking => ({ sceneId: s.scene.screenId, startMs: s.startMs, durationMs: Math.min(3000, s.durationMs) });
  const btn = { height: 44, padding: '0 16px', borderRadius: 11, font: '500 14.5px/1 Satoshi' } as const;
  const mini = { width: 30, height: 32, border: 'none', borderRadius: 8, background: '#F4F4F1', font: '500 15px/1 Satoshi', padding: 0 } as const;
  const group = { height: 44, border: '1px solid #E2E2DD', borderRadius: 11, display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px' } as const;
  const number = o ? segs.filter((s) => s.overlay).findIndex((s) => s.overlay!.id === o.id) + 1 : 0;

  return (
    <Stage width={1240} height={760} max={1.5} overlay={<Notes v1={v1} />}>
      <div style={{ width: 1160, margin: '0 auto', display: 'flex', alignItems: 'center', gap: 12, height: 48 }}>
        <h1 style={{ flex: 1, margin: 0, font: '500 22px/1.2 Satoshi', letterSpacing: '-0.02em' }}>Select B-rolls</h1>
        {updating && <span style={{ display: 'flex', alignItems: 'center', gap: 8, height: 36, padding: '0 14px', border: '1px solid #E2E2DD', borderRadius: 999, background: '#fff', font: '500 13px/1 Satoshi', color: '#52525B' }}><span style={{ width: 8, height: 8, borderRadius: '50%', background: '#5B3DF5' }} />Updating the video in the background</span>}
        <button className="secondary" onClick={() => router.push(`/v1/${id}/scenes`)} style={{ height: 44, padding: '0 18px', borderRadius: 12, font: '500 15px/1 Satoshi' }}>Back to scenes</button>
        <ChangesMenu changes={changes} empty="Nothing queued yet. Select a segment on the timeline to add, replace or remove B-rolls." />
        <button className="primary" disabled={v1.busy} onClick={() => { if (changes.length) setConfirm(true); else router.push(`/v1/${id}/review`); }} style={{ height: 44, padding: '0 22px', borderRadius: 12, font: '500 15px/1 Satoshi' }}>{changes.length ? 'Apply changes' : 'See final video'}</button>
      </div>
      {!comp ? <p role={error ? 'alert' : undefined} style={{ textAlign: 'center', marginTop: 80, color: error ? '#B42318' : '#71717A' }}>{error || 'Loading…'}</p> : (
        <div style={{ width: 1160, margin: '18px auto 20px', display: 'flex', gap: 36, alignItems: 'center' }}>
          <Player comp={comp} segs={segs} latest={latest ?? null} projectId={id} />
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ ...card, padding: '16px 20px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 18, marginBottom: 10 }}>
                <div style={{ font: '500 15px/1 Satoshi' }}>Timeline</div>
                <div style={{ display: 'flex', gap: 14, font: '400 12px/1 Satoshi', color: '#52525B', marginLeft: 'auto' }}>
                  {[['#E4E4DE', 'Original scene'], [COLOR.character, 'Character B-roll'], [COLOR.generic, 'Generic B-roll']].map(([c, l]) => <span key={l} style={{ display: 'flex', alignItems: 'center', gap: 7 }}><span style={{ width: 10, height: 10, background: c }} />{l}</span>)}
                </div>
              </div>
              <div style={{ display: 'flex', height: 22 }}>{comp.scenes.map((s) => <div key={s.screenId} style={{ flex: s.durationMs, minWidth: 0, borderLeft: '1px solid #D4D4CE', paddingLeft: 6, font: '500 12px/20px Satoshi', color: '#52525B', overflow: 'hidden', whiteSpace: 'nowrap' }}>Scene {s.sceneNumber}</div>)}</div>
              <div style={{ display: 'flex', height: 96, marginTop: 2 }}>
                {segs.map((s) => (
                  <button key={s.key} aria-pressed={s.key === seg?.key} aria-label={`Scene ${s.scene.sceneNumber}, ${s.overlay ? s.overlay.title : 'original'}, ${(s.durationMs / 1000).toFixed(1)} seconds`} onClick={() => setKey(s.key)}
                    style={{ flex: `${s.durationMs / total} 1 0`, minWidth: 0, position: 'relative', overflow: 'hidden', padding: 0, border: 'none', borderRight: '2px solid #fff', background: '#E4E4DE', outline: s.key === seg?.key ? '3px solid #5B3DF5' : 'none', outlineOffset: -3 }}>
                    {s.overlay?.assetUrl && <video src={s.overlay.assetUrl} muted preload="metadata" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: 0.92 }} />}
                    {s.overlay && <span style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 4, background: COLOR[s.overlay.kind] }} />}
                    <span style={s.overlay ? { position: 'absolute', left: 6, bottom: 6, height: 18, padding: '0 6px', font: '500 11px/18px Satoshi', color: '#fff', background: COLOR[s.overlay.kind] } : { position: 'absolute', left: 8, top: 8, font: '400 11.5px/1 Satoshi', color: '#71717A' }}>{Math.round(s.durationMs / 100) / 10}s</span>
                  </button>
                ))}
              </div>
            </div>
            {seg && (
              <div style={{ ...card, padding: '14px 16px 14px 20px', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minHeight: 64 }}>
                <div style={{ font: '500 17px/1.2 Satoshi', flexBasis: '100%', display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
                  {o ? `B-roll ${number} · Scene ${seg.scene.sceneNumber}` : `Original · Scene ${seg.scene.sceneNumber}`}
                  {o && <span style={{ height: 24, padding: '0 10px', borderRadius: 6, background: o.kind === 'character' ? '#FFEDE5' : '#E8F0FE', color: o.kind === 'character' ? COLOR.character : '#1D4ED8', font: '500 12px/24px Satoshi' }}>{o.kind === 'character' ? 'Character' : 'Generic'}</span>}
                  {o && o.status !== 'ready' && <span style={{ font: '400 13px/1 Satoshi', color: o.status === 'failed' ? '#B42318' : '#71717A' }}>{o.status === 'failed' ? o.errorMessage ?? 'Failed' : 'Preparing'}</span>}
                </div>
                {o ? <>
                  <button className="secondary" disabled={v1.busy} onClick={() => setPicking({ sceneId: seg.scene.screenId, startMs: seg.startMs, durationMs: seg.durationMs, replace: o })} style={btn}>Replace</button>
                  <div style={group}>
                    <button aria-label="Shorter" disabled={v1.busy || !does!.shorter} onClick={does!.shorter} style={mini}>−</button>
                    <span style={{ font: '500 14px/1 Satoshi', minWidth: 36, textAlign: 'center' }}>{Math.round(o.durationMs / 100) / 10}s</span>
                    <button aria-label="Longer" disabled={v1.busy || !does!.longer} onClick={does!.longer} style={mini}>+</button>
                  </div>
                  <div style={group}>
                    <button aria-label="Play earlier" disabled={v1.busy || !does!.earlier} onClick={does!.earlier} style={mini}>←</button>
                    <button aria-label="Play later" disabled={v1.busy || !does!.later} onClick={does!.later} style={mini}>→</button>
                  </div>
                  <button className="secondary" disabled={v1.busy || !free} onClick={() => setPicking(gap(free!))} style={btn}>Add another</button>
                  <button className="secondary" disabled={v1.busy} onClick={does!.remove} style={{ ...btn, color: '#B42318' }}>Remove</button>
                </> : <>
                  <span style={{ flex: 1 }} />
                  <button className="primary" disabled={v1.busy || seg.durationMs < MIN} onClick={() => setPicking(gap(seg))} style={{ ...btn, padding: '0 20px' }}>Add B-roll here</button>
                </>}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
              <DownloadScenes href={api.scenesHref(id)} ready={state.scenes.every((s) => !!s.selectedGenerationId)} style={{ height: 44, padding: '0 18px', borderRadius: 12, font: '500 15px/1 Satoshi' }} />
              <button className="secondary" disabled={v1.busy || !comp} onClick={() => setPlain(true)} style={{ height: 44, padding: '0 18px', borderRadius: 12, font: '500 15px/1 Satoshi', whiteSpace: 'nowrap' }}>Export without B-roll</button>
            </div>
          </div>
        </div>
      )}
      {picking && comp && <Picker id={id} v1={v1} picking={picking} scene={comp.scenes.find((s) => s.screenId === picking.sceneId)!} onClose={() => setPicking(null)}
        onUse={(clip, scene) => void broll.use(picking, clip, scene).then((ok) => { if (ok) setPicking(null); })}
        onCharacter={(takeId, scene) => void broll.useCharacter(takeId, scene).then((ok) => { if (ok) setPicking(null); })} />}
      {plain && (
        <Dialog title="Export without B-roll?" width={480} onClose={() => setPlain(false)}>
          <div style={{ font: '400 14.5px/1.55 Satoshi', color: '#52525B' }}>
            {placed ? `This removes all ${placed} B-roll ${placed === 1 ? 'clip' : 'clips'} from the timeline and` : 'This'} makes one video of just your scenes, ready to download in a minute or two. You can add B-roll again later.
          </div>
          {v1.error && <div role="alert" style={{ font: '400 13px/1.5 Satoshi', color: '#B42318', marginTop: 10 }}>{v1.error}</div>}
          <div style={{ display: 'flex', gap: 12, marginTop: 20 }}>
            <button className="secondary" onClick={() => setPlain(false)} style={{ flex: 1, height: 46, borderRadius: 12, font: '500 15px/1 Satoshi' }}>Keep B-roll</button>
            <button className="primary" disabled={v1.busy} onClick={exportPlain} style={{ flex: 1, height: 46, borderRadius: 12, font: '500 15px/1 Satoshi' }}>{placed ? 'Remove and export' : 'Export'}</button>
          </div>
        </Dialog>
      )}
      {confirm && <ConfirmApply changes={changes} busy={v1.busy} error={v1.error} onApprove={approve} onClose={() => setConfirm(false)} />}
    </Stage>
  );
}

/** Plays the scenes in order with the B-roll laid over them, as the timeline describes.
 *  When a completed first-cut video is available, shows that instead to avoid dead-air gaps. */
function Player({ comp, segs, latest, projectId }: { comp: Composition; segs: Segment[]; latest: V1State['videos'][number] | null; projectId: string }) {
  const base = useRef<HTMLVideoElement>(null);
  const compiledRef = useRef<HTMLVideoElement>(null);
  const [index, setIndex] = useState(0);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [compiledUrl, setCompiledUrl] = useState<string | null>(null);
  const wanted = useRef(false);
  const scene = comp.scenes[Math.min(index, comp.scenes.length - 1)];
  const ms = at * 1000;
  const over = scene && segs.find((s) => s.overlay && s.scene.screenId === scene.screenId && ms >= s.startMs && ms < s.startMs + s.durationMs)?.overlay;
  const toggle = () => { const v = base.current; if (!v) return; wanted.current = v.paused; if (v.paused) void v.play(); else v.pause(); };
  const reset = () => { wanted.current = false; base.current?.pause(); setIndex(0); setAt(0); if (base.current) base.current.currentTime = 0; };
  const ended = () => { if (index + 1 < comp.scenes.length) { setIndex(index + 1); setAt(0); } else { wanted.current = false; setPlaying(false); } };

  useEffect(() => {
    if (!latest) { setCompiledUrl(null); return; }
    api.videoUrl(projectId, latest.id).then((r) => setCompiledUrl(r.signedUrl)).catch(() => setCompiledUrl(null));
  }, [latest?.id, projectId]);

  const toggleCompiled = () => { const v = compiledRef.current; if (!v) return; if (v.paused) void v.play(); else v.pause(); };
  const resetCompiled = () => { const v = compiledRef.current; if (!v) return; v.pause(); v.currentTime = 0; };

  if (compiledUrl) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 340, flexShrink: 0 }}>
        <div style={{ width: 340, height: 604, position: 'relative', overflow: 'hidden', background: '#111', boxShadow: '0 14px 36px rgba(20,16,40,.2)' }}>
          <video ref={compiledRef} src={compiledUrl} playsInline preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)} onEnded={() => setPlaying(false)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggleCompiled} style={{ position: 'absolute', inset: 0, width: '100%', border: 'none', background: 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {!playing && <span style={{ width: 60, height: 60, borderRadius: '50%', background: 'rgba(255,255,255,.94)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><PlayGlyph size={22} /></span>}
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 14 }}>
          <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggleCompiled} style={{ width: 42, height: 42, border: 'none', borderRadius: '50%', background: '#111113', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}><PlayGlyph size={14} playing={playing} color="#fff" /></button>
          <button aria-label="Back to the start" onClick={resetCompiled} style={{ width: 32, height: 32, border: 'none', background: 'transparent', padding: 0 }}><Icon name="reset" size={18} /></button>
          <span style={{ font: '500 14px/1 Satoshi', fontVariantNumeric: 'tabular-nums' }}>{tenths(at)} <span style={{ color: '#71717A', font: '400 12px/1 Satoshi' }}>First cut</span></span>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 340, flexShrink: 0 }}>
      <div style={{ width: 340, height: 604, position: 'relative', overflow: 'hidden', background: '#111', boxShadow: '0 14px 36px rgba(20,16,40,.2)' }}>
        {scene?.clipUrl && <video ref={base} key={`scene-${scene.screenId}`} src={scene.clipUrl} playsInline preload="metadata" onLoadedData={(e) => { if (wanted.current) void e.currentTarget.play(); }} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)} onEnded={ended} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
        {over?.assetUrl && <video key={`over-${over.id}`} src={over.assetUrl} muted autoPlay={playing} playsInline style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />}
        <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggle} style={{ position: 'absolute', inset: 0, width: '100%', border: 'none', background: 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {!playing && <span style={{ width: 60, height: 60, borderRadius: '50%', background: 'rgba(255,255,255,.94)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><PlayGlyph size={22} /></span>}
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 14 }}>
        <button aria-label={playing ? 'Pause' : 'Play'} onClick={toggle} style={{ width: 42, height: 42, border: 'none', borderRadius: '50%', background: '#111113', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}><PlayGlyph size={14} playing={playing} color="#fff" /></button>
        <button aria-label="Back to the start" onClick={reset} style={{ width: 32, height: 32, border: 'none', background: 'transparent', padding: 0 }}><Icon name="reset" size={18} /></button>
        <span style={{ font: '500 14px/1 Satoshi', fontVariantNumeric: 'tabular-nums' }}>{tenths((scene?.startMs ?? 0) / 1000 + at)} / {tenths(comp.totalMs / 1000)}</span>
      </div>
    </div>
  );
}

