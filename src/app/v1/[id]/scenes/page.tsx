'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { api, type PendingChange, type Take, type V1State } from '@/lib/v1/client';
import { Dialog, DownloadScenes, Icon, PlayGlyph, Shimmer, Stage, Video, card, tenths } from '../../kit';
import { ChangesMenu, ConfirmApply, type Change } from '../../changes';
import { Loading, Notes, useV1, type V1 } from '../../ui';

type Scene = V1State['scenes'][number];
const SECONDS = Array.from({ length: 13 }, (_, i) => i + 3);
const barButton = { height: 44, padding: '0 16px', borderRadius: 11, font: '500 14.5px/1 Satoshi', display: 'flex', alignItems: 'center', gap: 8 } as const;

export default function Scenes() {
  const { id } = useParams<{ id: string }>();
  const v1 = useV1(id);
  return v1.state ? <MakeChanges id={id} v1={v1} state={v1.state} /> : <Loading v1={v1} />;
}

function MakeChanges({ id, v1, state }: { id: string; v1: V1; state: V1State }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const row = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(() => {
    const editN = searchParams.get('edit');
    if (editN) { const s = state.scenes.find((x) => x.number === parseInt(editN, 10)); if (s) return s.id; }
    return state.scenes[0]?.id;
  });
  const [held, setHeld] = useState<PendingChange[]>([]);
  const [dialog, setDialog] = useState<'takes' | 'prompt' | 'apply' | null>(() => searchParams.get('edit') ? 'prompt' : null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [playing, setPlaying] = useState(-1);
  const [elapsed, setElapsed] = useState(0);
  const scene = state.scenes.find((s) => s.id === selected) ?? state.scenes[0];
  const loadHeld = useCallback(() => api.pending(id).then((r) => setHeld(r.changes)).catch(() => {}), [id]);
  useEffect(() => { void loadHeld(); }, [loadHeld, state]);

  const length = seconds ?? held.find((h) => h.screenId === scene?.id)?.durationSeconds ?? scene?.duration ?? 8;
  const hold = (s: Scene, secs: number) => v1.run(async () => { setHeld((await api.stage(id, s.id, secs)).changes); });
  const select = (sceneId: number) => { setSelected(sceneId); setSeconds(null); };
  const changes: Change[] = [
    ...held.map((h) => ({ key: `r${h.screenId}`, heading: `Scene ${h.sceneNumber} · Regenerate`, detail: `${h.durationSeconds} seconds, prompt version ${h.promptVersion}`, paid: true, edit: () => { select(h.screenId); setDialog('prompt'); }, remove: () => void v1.run(async () => { setHeld((await api.unstage(id, h.screenId)).changes); }) })),
    ...state.scenes.filter((s) => s.pendingInVideo).map((s) => ({ key: `t${s.id}`, heading: `Scene ${s.number} · Take`, detail: 'A different take is chosen than the one in your video.' })),
  ];

  const videos = () => Array.from(row.current?.querySelectorAll('video') ?? []);
  const playFrom = (i: number) => {
    const all = videos();
    all.forEach((v) => { v.pause(); v.onended = null; v.ontimeupdate = null; });
    if (i < 0 || !all[i]) { setPlaying(-1); return; }
    setPlaying(i);
    all[i].currentTime = 0;
    all[i].scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    const before = state.scenes.slice(0, i).reduce((n, s) => n + (s.playSeconds ?? 0), 0);
    setElapsed(before);
    all[i].ontimeupdate = () => setElapsed(before + all[i].currentTime);
    all[i].onended = () => playFrom(i + 1 < all.length ? i + 1 : -1);
    void all[i].play();
  };
  const total = state.scenes.reduce((n, s) => n + (s.playSeconds ?? 0), 0);
  const apply = () => { if (changes.length) setDialog('apply'); else router.push(`/v1/${id}/broll`); };
  // The new takes and the updated video are made in the background; the person carries on with B-roll.
  const approve = () => void v1.run(async () => { if (held.length) { await api.approvePending(id, held); setHeld([]); } await api.applyChanges(id); }, true).then((ok) => { if (ok) router.push(`/v1/${id}/broll`); else void loadHeld(); });

  if (!scene) return <Loading v1={v1} />;
  return (
    <Stage width={1240} height={720} max={1.5} overlay={<Notes v1={v1} />}>
      <div style={{ width: 1080, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12, height: 48 }}>
        <DownloadScenes href={api.scenesHref(id)} ready={state.scenes.every((s) => !!s.selectedGenerationId)} style={{ height: 44, padding: '0 18px', borderRadius: 12, font: '500 15px/1 Satoshi' }} />
        <ChangesMenu changes={changes} empty="Nothing queued yet. Select a scene, then compare takes, edit the prompt or manage its B-roll." />
        <button className="primary" disabled={v1.busy} onClick={apply} style={{ height: 44, padding: '0 22px', borderRadius: 12, font: '500 15px/1 Satoshi' }}>Apply changes &amp; select B-rolls</button>
      </div>
      <div ref={row} style={{ width: 1180, margin: '20px auto 0', overflowX: 'auto', padding: '6px 10px 12px', boxSizing: 'border-box' }}>
        <div style={{ display: 'flex', gap: 20, width: 'max-content', margin: '0 auto', alignItems: 'flex-start' }}>
          {state.scenes.map((s) => {
            const busy = ['queued', 'submitting', 'pending', 'processing', 'downloading'].includes(s.latestGeneration?.status ?? '');
            const dirty = s.pendingInVideo || held.some((h) => h.screenId === s.id);
            return (
              <div key={s.id} role="button" tabIndex={0} aria-pressed={s.id === scene.id} onClick={() => select(s.id)} onKeyDown={(e) => { if (e.key === 'Enter') select(s.id); }} style={{ cursor: 'pointer', width: 200, flexShrink: 0 }}>
                <div style={{ width: 200, height: 356, position: 'relative', outline: s.id === scene.id ? '3px solid #5B3DF5' : s.latestError ? '2px solid #B42318' : 'none', outlineOffset: 3 }}>
                  <Video key={s.selectedGenerationId ?? 0} width={200} height={356} load={s.selectedGenerationId ? () => api.takeUrl(id, s.number, s.selectedGenerationId!).then((r) => r.signedUrl) : undefined}>
                    {busy && <Shimmer />}
                  </Video>
                  {dirty && <span aria-label="Pending change" style={{ position: 'absolute', right: 6, bottom: 6, width: 10, height: 10, borderRadius: '50%', background: '#5B3DF5', border: '2px solid #fff' }} />}
                </div>
                <div style={{ marginTop: 12, font: '500 16px/1.25 Satoshi' }}>Scene {s.number}</div>
                <div style={{ font: '400 13px/1.4 Satoshi', color: s.latestError ? '#B42318' : '#71717A', marginTop: 3 }}>{s.latestError ?? (busy ? 'Generating a new take' : `${s.pendingInVideo ? 'Changed' : 'Original'} · ${s.playSeconds ?? '?'}s`)}</div>
              </div>
            );
          })}
        </div>
      </div>
      <div style={{ ...card, width: 1000, margin: '12px auto 0', padding: '10px 12px 10px 22px', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ font: '500 17px/1 Satoshi', flex: 1 }}>Scene {scene.number}</div>
        <button className="secondary" onClick={() => setDialog('takes')} style={barButton}>Alternatives</button>
        <button className="secondary" onClick={() => setDialog('prompt')} style={barButton}><Icon name="pencil" size={16} />Edit prompt</button>
        <div style={{ height: 44, border: '1px solid #E2E2DD', borderRadius: 11, display: 'flex', alignItems: 'center', overflow: 'hidden' }}>
          <button disabled={v1.busy || !scene.prompt} onClick={() => void hold(scene, length)} style={{ ...barButton, height: '100%', border: 'none', background: '#fff', borderRadius: 0 }}><Icon name="regen" size={16} />Regenerate</button>
          <div style={{ width: 1, height: 24, background: '#E2E2DD' }} />
          <div style={{ padding: '0 8px' }}>
            <select aria-label="Length" value={length} onChange={(e) => { const v = Number(e.target.value); setSeconds(v); if (held.some((h) => h.screenId === scene.id)) void hold(scene, v); }} style={{ height: 34, border: '1px solid #E2E2DD', borderRadius: 8, background: '#fff', font: '500 14px/1 Satoshi', padding: '0 8px' }}>
              {SECONDS.map((s) => <option key={s} value={s}>{s} seconds</option>)}
            </select>
          </div>
        </div>
      </div>
      <div style={{ ...card, width: 1000, margin: '16px auto 0', height: 84, padding: '0 24px', display: 'flex', alignItems: 'center', gap: 14 }}>
        <button aria-label={playing >= 0 ? 'Pause' : 'Play all scenes'} onClick={() => playFrom(playing >= 0 ? -1 : 0)} style={{ width: 42, height: 42, border: 'none', borderRadius: '50%', background: '#111113', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}><PlayGlyph size={14} playing={playing >= 0} color="#fff" /></button>
        <button aria-label="Back to the start" onClick={() => { playFrom(-1); videos().forEach((v) => { v.currentTime = 0; }); setElapsed(0); }} style={{ width: 32, height: 32, border: 'none', background: 'transparent', padding: 0 }}><Icon name="reset" size={18} /></button>
        <div style={{ flex: 1, display: 'flex', gap: 2, height: 38, position: 'relative' }}>
          <span style={{ position: 'absolute', top: -5, bottom: -5, width: 2, background: '#111113', pointerEvents: 'none', zIndex: 1, left: `${total ? Math.min(100, (elapsed / total) * 100) : 0}%` }} />
          {state.scenes.map((sc, i) => (
            <button key={sc.id} aria-label={`Scene ${sc.number}`} onClick={() => { select(sc.id); playFrom(i); }}
              style={{ flex: `${sc.playSeconds ?? 1} 1 0`, minWidth: 0, border: 'none', padding: 0, overflow: 'hidden', background: i === playing ? '#5B3DF5' : '#D9D9D3', color: i === playing ? '#fff' : '#52525B', outline: sc.id === scene.id ? '2px solid #111113' : 'none', outlineOffset: -2, font: '500 11px/1 Satoshi' }}>
              S{sc.number}
            </button>
          ))}
        </div>
        <span style={{ font: '500 14px/1 Satoshi', fontVariantNumeric: 'tabular-nums' }}>{tenths(elapsed)} / {tenths(total)}</span>
      </div>
      {dialog === 'takes' && <CompareTakes id={id} v1={v1} scene={scene} onClose={() => setDialog(null)} />}
      {dialog === 'prompt' && <EditPrompt id={id} v1={v1} scene={scene} seconds={length} onHold={(s) => hold(scene, s)} onClose={() => setDialog(null)} />}
      {dialog === 'apply' && <ConfirmApply changes={changes} busy={v1.busy} error={v1.error} onApprove={approve} onClose={() => setDialog(null)} />}
    </Stage>
  );
}

function CompareTakes({ id, v1, scene, onClose }: { id: string; v1: V1; scene: Scene; onClose: () => void }) {
  const [takes, setTakes] = useState<Take[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api.takes(id, scene.number).then((r) => setTakes(r.candidates)).catch((e) => setError(e.message)), [id, scene.number]);
  useEffect(() => { void load(); }, [load, scene.latestGeneration?.status, scene.takes]);
  const retry = (t: Take) => {
    const unconfirmed = t.status === 'needs_confirmation';
    if (unconfirmed && !window.confirm('The last request may have been accepted. Generating again could be charged twice. Continue?')) return;
    void v1.run(() => api.retryTake(id, t.generationId, unconfirmed)).then(load);
  };
  return (
    <Dialog title={`Compare takes · Scene ${scene.number}`} width={Math.min(960, Math.max(520, (takes?.length ?? 2) * 220 + 56))} onClose={onClose}>
      {error && <div role="alert" style={{ color: '#B42318' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 26, overflowX: 'auto', padding: '6px 6px 8px' }}>
        {!takes ? 'Loading…' : takes.map((t, i) => {
          const current = t.generationId === scene.selectedGenerationId;
          return (
            <div key={t.generationId} style={{ width: 200, flexShrink: 0 }}>
              {t.status === 'ready' && t.mediaUrl ? <div style={{ outline: current ? '3px solid #111113' : 'none', outlineOffset: 3 }}><Video width={200} height={356} url={t.mediaUrl} /></div> : (
                <div style={{ width: 200, height: 356, background: '#ECECE8', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, boxSizing: 'border-box', textAlign: 'center', font: '400 13px/1.45 Satoshi', color: '#71717A' }}>
                  {t.status === 'failed' ? t.error ?? 'Failed' : t.status === 'needs_confirmation' ? 'Not confirmed' : <Shimmer />}
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
                <span style={{ font: '500 15px/1 Satoshi' }}>Take {i + 1}</span>
                <span style={{ font: '500 11.5px/20px Satoshi', padding: '0 8px', borderRadius: 6, background: current ? '#111113' : '#F4F4F1', color: current ? '#fff' : '#52525B' }}>{current ? 'In video' : 'Alternative'}</span>
              </div>
              <div style={{ font: '400 12.5px/1.4 Satoshi', color: '#71717A', margin: '4px 0 10px' }}>{t.durationSeconds ?? '?'}s · prompt version {t.promptVersion ?? '?'}</div>
              {t.status === 'failed' || t.status === 'needs_confirmation'
                ? <button className="secondary" disabled={v1.busy} onClick={() => retry(t)} style={{ width: '100%', height: 38, borderRadius: 10, font: '500 13.5px/1 Satoshi' }}>Try again</button>
                : <button className="secondary" disabled={v1.busy || current || t.status !== 'ready'} onClick={() => void v1.run(() => api.selectTake(id, scene.number, t.generationId)).then((ok) => { if (ok) onClose(); })} style={{ width: '100%', height: 38, borderRadius: 10, font: '500 13.5px/1 Satoshi' }}>{current ? 'Current take' : 'Use this take'}</button>}
            </div>
          );
        })}
      </div>
    </Dialog>
  );
}

function EditPrompt({ id, v1, scene, seconds, onHold, onClose }: { id: string; v1: V1; scene: Scene; seconds: number; onHold: (seconds: number) => Promise<boolean>; onClose: () => void }) {
  const [text, setText] = useState(scene.prompt?.text ?? '');
  const [secs, setSecs] = useState(seconds);
  const dirty = !!scene.prompt && text !== scene.prompt.text;
  const save = () => (dirty ? v1.run(() => api.savePrompt(id, scene.number, text)) : Promise.resolve(true));
  return (
    <Dialog title={`Edit prompt · Scene ${scene.number}`} width={900} onClose={onClose}>
      <textarea aria-label="Prompt" value={text} onChange={(e) => setText(e.target.value)} style={{ width: '100%', height: 340, boxSizing: 'border-box', resize: 'vertical', border: '1px solid #E2E2DD', borderRadius: 12, padding: '14px 16px', font: '400 15px/1.7 Satoshi' }} />
      {v1.error && <div role="alert" style={{ color: '#B42318', font: '400 13px/1.5 Satoshi' }}>{v1.error}</div>}
      <div style={{ display: 'flex', gap: 12, marginTop: 16, alignItems: 'center' }}>
        <label style={{ font: '500 14px/1 Satoshi', display: 'flex', alignItems: 'center', gap: 8 }}>Length
          <select value={secs} onChange={(e) => setSecs(Number(e.target.value))} style={{ height: 36, border: '1px solid #E2E2DD', borderRadius: 8, padding: '0 8px' }}>{SECONDS.map((s) => <option key={s} value={s}>{s} seconds</option>)}</select>
        </label>
        <span style={{ flex: 1 }} />
        <button className="secondary" disabled={v1.busy || !dirty || !text.trim()} onClick={() => void save().then((ok) => { if (ok) onClose(); })} style={barButton}>Save prompt only</button>
        <button className="primary" disabled={v1.busy || !scene.prompt || !text.trim()} onClick={() => void save().then(async (ok) => { if (ok && await onHold(secs)) onClose(); })} style={barButton}>Regenerate with this prompt</button>
      </div>
      <div style={{ font: '400 13px/1.5 Satoshi', color: '#71717A', marginTop: 10, textAlign: 'right' }}>Regeneration is added to your changes. Nothing is generated until you approve it.</div>
    </Dialog>
  );
}
