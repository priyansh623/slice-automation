'use client';

import { useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api, type ProgressTask } from '@/lib/v1/client';
import { Icon, Stage, card, muted, title } from '../../kit';
import { Loading, Notes, useV1 } from '../../ui';

type Row = { label: string; status: string; done: number; total: number; state: 'done' | 'running' | 'waiting' | 'failed'; error?: string | null; retry?: () => void; editScene?: number };

/** Producing: real counts only, no invented percentages. */
export default function Producing() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const v1 = useV1(id);

  const tasks = v1.progress?.tasks ?? [];
  const scenes = v1.state?.scenes ?? [];
  const planTask = tasks.find((t) => t.key === 'task:plan_remaining:');
  const planned = planTask?.state === 'ready';
  const rest = scenes.slice(1);
  const restTasks = rest.map((s) => tasks.find((t) => t.key === `scene:${s.id}`));
  const ready = restTasks.filter((t) => t?.state === 'ready').length;
  const broken = restTasks.find((t) => t && (t.state === 'failed' || t.state === 'needs_confirmation'));
  const brokenScene = broken && scenes.find((s) => `scene:${s.id}` === broken.key);

  const retryScene = brokenScene?.latestGeneration ? () => {
    const unconfirmed = broken!.state === 'needs_confirmation';
    if (unconfirmed && !window.confirm('The last request may have been accepted. Generating again could be charged twice. Continue?')) return;
    void v1.run(() => api.retryTake(id, brokenScene.latestGeneration!.id, unconfirmed));
  } : undefined;

  // B-roll is chosen by its own task once the scenes are planned; until it has finished, an empty list means "not decided yet", not "nothing".
  const brollTask = tasks.find((t) => t.key === 'task:recommend_broll:');
  const brollChosen = brollTask ? brollTask.state === 'ready' : planned;
  const group = (label: string, items: ProgressTask[], empty: string): Row => {
    const done = items.filter((t) => t.state === 'ready').length;
    const bad = items.find((t) => t.state === 'failed');
    if (!items.length) return brollChosen ? { label, status: empty, done: 1, total: 1, state: 'done' } : { label, status: 'Waiting', done: 0, total: 1, state: 'waiting' };
    return { label, done, total: items.length, status: bad ? 'Failed' : `${done} of ${items.length}`, error: bad?.error, state: bad ? 'failed' : done === items.length ? 'done' : 'running' };
  };
  const broll = tasks.filter((t) => t.row === 'broll');
  const character = broll.filter((t) => t.label === 'Character B-roll');
  const video = tasks.find((t) => t.row === 'video');
  const videoInterrupted = video?.state === 'failed' && (video.error ?? '').includes('worker restarted');
  const sceneRow: Row = broken
    ? { label: 'Generating scenes', status: broken.state === 'failed' ? 'Failed' : 'Not confirmed', done: ready, total: rest.length || 1, state: 'failed', error: `${broken.label}: ${broken.error ?? 'not confirmed'}`, retry: retryScene, editScene: brokenScene?.number }
    : planTask?.state === 'failed'
      ? { label: 'Generating scenes', status: 'Failed', done: 0, total: 1, state: 'failed', error: planTask.error, retry: () => void v1.run(() => api.retryTask(id, planTask.key)) }
      : { label: rest.length > 1 ? `Generating scenes 2 to ${scenes.length}` : 'Generating scene 2', done: ready, total: rest.length || 1, status: planned && !rest.length ? 'Nothing to add' : `${ready} of ${rest.length}`, state: planned && ready === rest.length ? 'done' : 'running' };
  const checks = tasks.filter((t) => t.row === 'check');
  const stopped = checks.find((t) => t.state === 'failed');
  const regenerating = checks.find((t) => t.state === 'generating');
  const passed = checks.filter((t) => t.state === 'ready').length;
  const checkRow: Row[] = checks.length ? [{ label: regenerating ? 'Regenerating failed scenes' : 'Verifying dialogue', done: passed, total: checks.length, status: stopped ? 'Failed' : `${passed} of ${checks.length}`, error: stopped?.error, state: stopped ? 'failed' : passed === checks.length ? 'done' : 'running' }] : [];
  const rows: Row[] = [
    sceneRow,
    ...checkRow,
    brollTask && brollTask.state !== 'ready'
      ? { label: 'Choosing B-roll', done: 0, total: 1, error: brollTask.error, retry: brollTask.state === 'failed' ? () => void v1.run(() => api.retryTask(id, brollTask.key)) : undefined, status: brollTask.state === 'failed' ? 'Failed' : brollTask.state === 'generating' ? 'In progress' : 'Waiting', state: brollTask.state === 'failed' ? 'failed' : brollTask.state === 'generating' ? 'running' : 'waiting' }
      : group('Matching generic B-roll', broll.filter((t) => t.label !== 'Character B-roll'), 'Nothing to add'),
    group('Generating Character B-roll images', character, 'None for this video'),
    group('Generating Character B-roll videos', character, 'None for this video'),
    { label: video?.state === 'generating' ? video.label : checks.length ? 'Editing and rendering the video' : 'Assembling the complete video', retry: video?.state === 'failed' && !videoInterrupted ? () => void v1.run(() => api.applyChanges(id)) : undefined, done: video?.state === 'ready' ? 1 : 0, total: 1, error: video?.error, status: !video ? 'Waiting' : video.state === 'ready' ? 'Done' : video.state === 'failed' ? 'Failed' : 'In progress', state: !video ? 'waiting' : video.state === 'ready' ? 'done' : video.state === 'failed' ? 'failed' : 'running' },
  ];

  const allDone = rows.every((r) => r.state === 'done');
  useEffect(() => { if (allDone) router.replace(`/v1/${id}/scenes`); }, [allDone, id, router]);

  // Auto-retry the final video when the worker restarted mid-compilation (transient, not a real failure).
  useEffect(() => {
    if (!videoInterrupted || v1.busy) return;
    void v1.run(() => api.applyChanges(id));
  }, [videoInterrupted, id, v1]);

  if (!v1.state) return <Loading v1={v1} />;

  return (
    <Stage width={880} height={checks.length ? 850 : 760} overlay={<Notes v1={v1} />}>
      <div style={{ width: 640, margin: '0 auto', padding: '24px 0', textAlign: 'center' }}>
        <h1 style={title(30)}>{allDone ? 'Production complete' : 'Producing your video'}</h1>
        <div style={{ ...muted, fontSize: 15.5, margin: '12px -100px 0' }}>Scene 1 is approved. Soma is generating the remaining scenes and B-roll.</div>
        <div style={{ ...card, borderRadius: 20, marginTop: 30, padding: '6px 24px', textAlign: 'left' }}>
          {rows.map((r, i) => (
            <div key={i} style={{ padding: '18px 0 16px', borderBottom: i < rows.length - 1 ? '1px solid #F0F0EC' : 'none' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <span style={{ width: 38, height: 38, flexShrink: 0, borderRadius: '50%', boxSizing: 'border-box', display: 'flex', alignItems: 'center', justifyContent: 'center', background: r.state === 'done' ? '#111113' : r.state === 'running' ? '#EFEBFF' : '#F4F4F1', color: r.state === 'done' ? '#fff' : r.state === 'running' ? '#5B3DF5' : r.state === 'failed' ? '#B42318' : '#A1A1AA' }}><Icon name={r.state === 'done' ? 'check' : (checks.length ? (['film', 'check', 'layers', 'image', 'camera', 'assemble'] as const) : (['film', 'layers', 'image', 'camera', 'assemble'] as const))[i]} size={18} width={1.8} /></span>
                <span style={{ font: '500 16px/1.3 Satoshi', flex: 1, minWidth: 0, color: r.state === 'waiting' ? '#71717A' : '#111113' }}>{r.label}</span>
                <span style={{ font: '500 14px/1 Satoshi', flexShrink: 0, color: r.state === 'failed' ? '#B42318' : r.state === 'running' ? '#5B3DF5' : '#71717A' }}>{r.status}</span>
              </div>
              <div style={{ height: 4, background: '#ECECE8', margin: '14px 0 0 52px' }}><div style={{ height: '100%', width: `${Math.round((r.done / r.total) * 100)}%`, background: '#111113' }} /></div>
              {r.error && <div style={{ margin: '8px 0 0 52px', font: '400 13px/1.45 Satoshi', color: '#B42318', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>{r.error}{r.retry && <button className="secondary" disabled={v1.busy} onClick={r.retry} style={{ height: 28, padding: '0 10px', borderRadius: 8, fontSize: 12 }}>Try again</button>}{r.editScene != null && <button className="secondary" disabled={v1.busy} onClick={() => router.push(`/v1/${id}/scenes?edit=${r.editScene}`)} style={{ height: 28, padding: '0 10px', borderRadius: 8, fontSize: 12 }}>Edit prompt</button>}</div>}
            </div>
          ))}
        </div>
        {!allDone && <div style={{ font: '400 13.5px/1.5 Satoshi', color: '#71717A', marginTop: 16 }}>Production continues in the background. You can close this tab and come back.</div>}
        {allDone && <div style={{ font: '400 13.5px/1.5 Satoshi', color: '#71717A', marginTop: 16 }}>Redirecting to your scenes…</div>}
        <div style={{ marginTop: 28, background: '#F4F0FE', border: '1px solid #D9CCFA', borderRadius: 16, padding: '16px 18px 16px 24px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, font: '500 15.5px/1.3 Satoshi' }}>
          Have another script ready?
          <button className="primary" onClick={() => router.push('/v1/new')} style={{ height: 46, padding: '0 22px', borderRadius: 11, font: '500 15.5px/1 Satoshi', display: 'flex', alignItems: 'center', gap: 8 }}><Icon name="plus" size={16} width={2.4} />Start a new project</button>
        </div>
      </div>
    </Stage>
  );
}
