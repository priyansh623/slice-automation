'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api, type Take, type V1State } from '@/lib/v1/client';
import { v4Seconds } from '@/lib/skills';
import { Icon, Shimmer, Stage, Video, card, muted, title } from '../../kit';
import { Loading, Notes, useV1, type V1 } from '../../ui';
import Link from 'next/link';

const BUSY = ['queued', 'generating', 'saving'];

export default function Scene1() {
  const { id } = useParams<{ id: string }>();
  const v1 = useV1(id);
  if (!v1.state) return <Loading v1={v1} />;
  const first = v1.state.scenes[0];
  const failed = v1.progress?.tasks.find((t) => t.row === 'script' && t.state === 'failed');
  const sceneTask = first && v1.progress?.tasks.find((t) => t.key === `scene:${first.id}`);
  // The comparison opens once every take has finished or failed for good.
  const generating = !failed && (!first || (!first.approvedGenerationId && (first.takes === 0 || (first.takes <= 3 && BUSY.includes(sceneTask?.state ?? '')))));
  if (generating || !first) return <Generating id={id} v1={v1} failed={failed} />;
  return <Review id={id} v1={v1} state={v1.state} />;
}

const SCRIPT_STEPS = [
  { type: 'analyze_script', label: 'Analysing script' },
  { type: 'extract_briefs', label: 'Extracting scene briefs' },
  { type: 'generate_prompts', label: 'Writing prompts' },
];

function ScriptProgress({ v1 }: { v1: V1 }) {
  const tasks = v1.progress?.tasks.filter((t) => t.row === 'script') ?? [];
  const stateOf = (type: string) => tasks.find((t) => t.key.includes(type))?.state ?? null;
  const done = SCRIPT_STEPS.filter((s) => stateOf(s.type) === 'ready').length;
  const active = SCRIPT_STEPS.find((s) => { const st = stateOf(s.type); return st && st !== 'ready'; });
  // If no task visible yet, show first step as in-progress
  const label = active ? active.label : done === SCRIPT_STEPS.length ? 'Wrapping up…' : SCRIPT_STEPS[done]?.label ?? 'Starting up…';
  const pct = Math.round((done / SCRIPT_STEPS.length) * 100);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, width: '100%' }}>
      <div style={{ font: '400 13px/1 Satoshi', color: '#71717A' }}>{label}</div>
      <div style={{ width: '100%', height: 4, borderRadius: 2, background: '#E4E4E0', overflow: 'hidden' }}>
        <div style={{ height: '100%', borderRadius: 2, background: '#5B3DF5', width: `${Math.max(8, pct)}%`, transition: 'width 0.5s ease' }} />
      </div>
      <div style={{ font: '400 12px/1 Satoshi', color: '#A1A1AA' }}>{done} of {SCRIPT_STEPS.length} steps done</div>
    </div>
  );
}

function Generating({ id, v1, failed }: { id: string; v1: V1; failed?: { key: string; label: string; error: string | null } }) {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => { api.characterImage(id).then((r) => setImage(r.url)).catch(() => {}); }, [id]);
  return (
    <Stage width={600} height={760} overlay={<Notes v1={v1} />}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20, padding: '12px 24px 24px', textAlign: 'center' }}>
        <div>
          <h1 style={title(30)}>{failed ? 'Scene 1 could not be generated' : 'Generating Scene 1'}</h1>
          <div style={{ ...muted, marginTop: 8 }}>{failed ? `${failed.label}: ${failed.error}` : 'You can leave this page. It carries on.'}</div>
        </div>
        <div style={{ height: 480, aspectRatio: '9 / 16', borderRadius: 16, overflow: 'hidden', position: 'relative', background: image ? `#222 url('${image}') center/cover` : '#ECECE8', boxShadow: '0 10px 30px rgba(20,16,40,.16)' }}>{!failed && <Shimmer />}</div>
        {failed
          ? <button className="primary" disabled={v1.busy} onClick={() => void v1.run(() => api.retryTask(id, failed.key))} style={{ height: 50, padding: '0 30px', borderRadius: 12, font: '500 16px/1 Satoshi' }}>Try again</button>
          : <div style={{ width: '100%', maxWidth: 320 }}><ScriptProgress v1={v1} /></div>}
        {!failed && (
          <Link href="/v1/new" style={{ font: '500 13.5px/1 Satoshi', color: '#5B3DF5', textDecoration: 'none', padding: '8px 16px', borderRadius: 8, border: '1px solid #DDD8F5', display: 'inline-block' }}>
            + Start another project
          </Link>
        )}
      </div>
    </Stage>
  );
}

function Review({ id, v1, state }: { id: string; v1: V1; state: V1State }) {
  const router = useRouter();
  const scene = state.scenes[0];
  const [takes, setTakes] = useState<Take[] | null>(null);
  const [picked, setIndex] = useState<number | null>(null);
  const [text, setText] = useState(scene.prompt?.text ?? '');
  const [view, setView] = useState<'prompt' | 'breakdown'>('prompt');
  const [error, setError] = useState('');
  const refresh = `${scene.takes}:${scene.latestGeneration?.id}:${scene.latestGeneration?.status}`;

  const load = useCallback(() => api.takes(id, scene.number).then((r) => {
    setTakes([...r.candidates].sort((a, b) => (a.durationSeconds ?? 0) - (b.durationSeconds ?? 0) || a.generationId - b.generationId));
  }).catch((e) => setError(e.message)), [id, scene.number]);
  useEffect(() => { void load(); }, [load, refresh]);
  useEffect(() => { setText(scene.prompt?.text ?? ''); }, [scene.prompt?.id, scene.prompt?.text]);

  // One entry per length, the newest usable take of it. Filter out durations too short for the dialogue.
  const minDuration = scene.dialogue ? v4Seconds(scene.dialogue) : 0;
  const lengths = [...new Set((takes ?? []).map((t) => t.durationSeconds))].filter((d) => (d ?? 0) >= minDuration);
  const shown = lengths.map((d) => { const mine = takes!.filter((t) => t.durationSeconds === d); const newest = mine[mine.length - 1];
    // A take being made is shown as such; a failed newer one does not hide a finished one.
    return ['failed', 'needs_confirmation'].includes(newest.status) ? [...mine].reverse().find((t) => t.status === 'ready') ?? newest : newest; });
  // Opens on the length the breakdown recommends.
  const index = picked ?? Math.max(0, lengths.indexOf(scene.duration));
  const take = shown[Math.min(index, shown.length - 1)];
  const names = shown.length === 3 ? ['Short', 'Standard', 'Extended'] : shown.map((_, i) => `Take ${i + 1}`);
  const dirty = !!scene.prompt && text !== scene.prompt.text;
  const approved = !!scene.approvedGenerationId;
  const busyTake = take && ['queued', 'generating'].includes(take.status);

  const regenerate = () => void v1.run(async () => {
    let promptId = scene.prompt!.id;
    if (dirty) { await api.savePrompt(id, scene.number, text); promptId = (await api.state(id)).scenes[0].prompt!.id; }
    await api.generate(id, scene.number, promptId, take?.durationSeconds ?? scene.duration ?? 8);
  }).then(() => load());
  const flagged = take?.dialogueCheck && take.dialogueCheck.verdict !== 'passed' ? take.dialogueCheck : null;
  const approve = () => {
    // Approving does not skip the check: the video is not made from a take that failed it. Nothing is generated again without being asked.
    if (flagged && !window.confirm(`This take did not pass the dialogue check: ${flagged.issues.join(' ')}\n\nThe video will not be made until a Scene 1 take passes. Approve it anyway?`)) return;
    void v1.run(() => api.approveTake(id, scene.number, take!.generationId)).then((ok) => { if (ok) router.push(`/v1/${id}/progress`); });
  };
  const retry = () => {
    const unconfirmed = take!.status === 'needs_confirmation';
    if (unconfirmed && !window.confirm('The last request may have been accepted. Generating again could be charged twice. Continue?')) return;
    void v1.run(() => api.retryTake(id, take!.generationId, unconfirmed)).then(() => load());
  };
  const arrow = (side: 'left' | 'right'): React.CSSProperties => ({ position: 'absolute', [side]: 10, top: '50%', marginTop: -22, width: 44, height: 44, border: 'none', borderRadius: '50%', background: '#fff', boxShadow: '0 2px 10px rgba(0,0,0,.18)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, zIndex: 4 });
  const seg = (on: boolean): React.CSSProperties => ({ height: 30, padding: '0 14px', border: 'none', borderRadius: 7, background: on ? '#fff' : 'transparent', font: '500 13px/1 Satoshi' });

  return (
    <Stage width={1041} height={760} overlay={<Notes v1={v1} />}>
      <div style={{ width: 1001, margin: '0 auto', padding: '40px 0 0' }}>
        <h1 style={{ ...title(28), marginBottom: 23 }}>Choose a take for Scene 1</h1>
        <div style={{ display: 'flex', gap: 24, height: 647 }}>
          <div style={{ ...card, borderRadius: 20, padding: '21px 22px 22px', width: 363, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <div style={{ position: 'relative', width: 297, height: 529, boxShadow: '0 8px 24px rgba(20,16,40,.12)' }}>
              {take?.status === 'ready' && take.mediaUrl ? <Video key={take.generationId} width={297} height={529} url={take.mediaUrl} playSize={64} /> : (
                <div style={{ position: 'absolute', inset: 0, background: '#ECECE8', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, padding: 56, textAlign: 'center', ...muted, fontSize: 13.5 }}>
                  {!takes ? 'Loading…' : !take ? 'No takes yet.' : busyTake ? <Shimmer /> : <><span style={{ color: '#B42318' }}>{take.status === 'needs_confirmation' ? 'This request was not confirmed.' : take.error ?? 'This take failed.'}</span><button className="secondary" disabled={v1.busy} onClick={retry} style={{ height: 36, padding: '0 14px', borderRadius: 10 }}>Try again</button></>}
                </div>
              )}
              {shown.length > 1 && <>
                <button aria-label="Previous take" onClick={() => setIndex((index + shown.length - 1) % shown.length)} style={arrow('left')}><Icon name="prev" size={18} width={2.4} /></button>
                <button aria-label="Next take" onClick={() => setIndex((index + 1) % shown.length)} style={arrow('right')}><Icon name="next" size={18} width={2.4} /></button>
              </>}
            </div>
            {flagged && <div role="alert" style={{ alignSelf: 'stretch', marginTop: 10, font: '500 12.5px/1.4 Satoshi', color: '#B42318', maxHeight: 36, overflow: 'auto' }}>Dialogue check: {flagged.issues.join(' ')}</div>}
            <div style={{ display: 'flex', gap: 6, background: '#ECECE8', borderRadius: 14, padding: 3, marginTop: 16, alignSelf: 'stretch' }}>
              {shown.map((t, i) => { const on = t === take; return (
                <button key={t.generationId} aria-pressed={on} onClick={() => setIndex(i)} className={on ? 'primary' : ''} style={{ flex: 1, height: 51, border: 'none', borderRadius: 10, ...(on ? {} : { background: 'transparent' }), display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3, padding: 0 }}>
                  <span style={{ font: '500 16px/1 Satoshi' }}>{t.durationSeconds}s</span><span style={{ font: '400 12px/1 Satoshi', opacity: 0.85 }}>{names[i]}</span>
                </button>); })}
            </div>
          </div>
          <div style={{ ...card, borderRadius: 20, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ height: 55, padding: '0 22px', borderBottom: '1px solid #ECECE8', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
              <div style={{ font: '500 19px/1 Satoshi' }}>{view === 'prompt' ? 'Prompt' : 'Scene breakdown'}</div>
              <div style={{ display: 'flex', background: '#ECECE8', borderRadius: 10, padding: 3, gap: 2 }}>
                <button aria-pressed={view === 'prompt'} onClick={() => setView('prompt')} style={seg(view === 'prompt')}>Prompt</button>
                <button aria-pressed={view === 'breakdown'} onClick={() => setView('breakdown')} style={seg(view === 'breakdown')}>Scene breakdown</button>
              </div>
            </div>
            {view === 'prompt' ? (
              <textarea aria-label="Prompt" value={text} onChange={(e) => setText(e.target.value)} disabled={!scene.prompt || approved} style={{ flex: 1, minHeight: 0, margin: '16px 22px 8px', resize: 'none', border: '1px solid #E2E2DD', borderRadius: 12, padding: '14px 16px', font: '400 15px/1.7 Satoshi', color: '#111113', background: '#fff' }} />
            ) : (
              <BreakdownEditor id={id} state={state} approved={approved} v1={v1} />
            )}
            {(error || dirty) && <div style={{ padding: '0 22px', font: '400 12.5px/1.5 Satoshi', color: error ? '#B42318' : '#71717A' }}>{error || 'Your prompt edits are used when you press Regenerate.'}</div>}
            <div style={{ display: 'flex', gap: 12, padding: '16px 22px', borderTop: '1px solid #ECECE8', flexShrink: 0 }}>
              {approved ? (
                <button className="primary" onClick={() => router.push(`/v1/${id}`)} style={{ flex: 1, height: 50, borderRadius: 12, font: '500 16px/1 Satoshi' }}>Scene 1 is approved. Continue</button>
              ) : <>
                <button className="secondary" disabled={v1.busy || !scene.prompt || !text.trim()} onClick={regenerate} style={{ height: 50, width: 152, borderRadius: 12, font: '500 16px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}><Icon name="regen" />Regenerate</button>
                <button className="primary" disabled={v1.busy || take?.status !== 'ready'} onClick={approve} style={{ flex: 1, height: 50, borderRadius: 12, font: '500 16px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}><Icon name="check" size={18} width={2.4} />Approve this take</button>
              </>}
            </div>
          </div>
        </div>
      </div>
    </Stage>
  );
}

type Scene = V1State['scenes'][number];

const DUR_OPTIONS = [3,4,5,6,7,8,9,10,11,12,13,14,15];

function SceneRow({ id, s, approved, onReload, onError }: { id: string; s: Scene; approved: boolean; onReload: () => void; onError: (e: string) => void }) {
  const [dialogue, setDialogue] = useState(s.dialogue ?? '');
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addText, setAddText] = useState('');
  const [addBusy, setAddBusy] = useState(false);

  // Keep local state in sync when parent reloads (e.g. after another scene changes).
  useEffect(() => { setDialogue(s.dialogue ?? ''); }, [s.dialogue]);

  const saveDialogue = async () => {
    const trimmed = dialogue.trim();
    if (!trimmed || trimmed === (s.dialogue ?? '')) return;
    setSaving(true);
    try {
      await api.updateScene(id, s.number, s.id, { dialogue: trimmed });
      onReload();
    } catch (e) { onError(e instanceof Error ? e.message : 'Could not save.'); setDialogue(s.dialogue ?? ''); }
    finally { setSaving(false); }
  };

  const saveDuration = async (val: number) => {
    try {
      await api.updateScene(id, s.number, s.id, { durationSeconds: val });
      onReload();
    } catch (e) { onError(e instanceof Error ? e.message : 'Could not save duration.'); }
  };

  const remove = async () => {
    if (!window.confirm(`Delete Scene ${s.number}? This cannot be undone.`)) return;
    try { await api.deleteScene(id, s.number, s.id); onReload(); }
    catch (e) { onError(e instanceof Error ? e.message : 'Could not delete.'); }
  };

  const submitAdd = async () => {
    const dialogue = addText.trim();
    if (!dialogue) return;
    setAddBusy(true);
    try {
      await api.addScene(id, dialogue, s.id, `add-${Date.now()}`);
      setAdding(false); setAddText(''); onReload();
    } catch (e) { onError(e instanceof Error ? e.message : 'Could not add scene.'); }
    finally { setAddBusy(false); }
  };

  return (
    <div style={{ padding: '14px 0', borderBottom: '1px solid #F0F0EC' }}>
      {/* Header row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ font: '600 12px/1 Satoshi', color: '#5B3DF5' }}>Scene {s.number}</span>
        {approved ? (
          <span style={{ font: '500 12px/1 Satoshi', color: '#71717A', background: '#F4F4F1', borderRadius: 6, padding: '2px 8px' }}>{s.duration ?? '?'}s</span>
        ) : (
          <select value={s.duration ?? 6} onChange={(e) => saveDuration(Number(e.target.value))}
            style={{ height: 26, borderRadius: 7, border: '1px solid #E2E2DD', padding: '0 6px', font: '500 12px/1 Satoshi', color: '#111113', background: '#fff', cursor: 'pointer', appearance: 'auto' }}>
            {DUR_OPTIONS.map((d) => <option key={d} value={d}>{d}s</option>)}
          </select>
        )}
        {!approved && (
          <button onClick={remove} style={{ marginLeft: 'auto', height: 24, padding: '0 8px', borderRadius: 6, border: 'none', font: '500 11px/1 Satoshi', cursor: 'pointer', background: '#FEE2E2', color: '#B42318' }}>Delete</button>
        )}
      </div>
      {/* Dialogue */}
      {approved ? (
        <div style={{ font: '400 14px/1.6 Satoshi', color: '#111113' }}>{s.dialogue}</div>
      ) : (
        <textarea
          value={dialogue}
          onChange={(e) => setDialogue(e.target.value)}
          onBlur={saveDialogue}
          disabled={saving}
          rows={Math.max(2, Math.ceil((dialogue.length || 1) / 60))}
          style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #E2E2DD', borderRadius: 10, padding: '10px 12px', font: '400 14px/1.6 Satoshi', color: '#111113', background: saving ? '#FAFAF8' : '#fff', outline: 'none', transition: 'border-color 0.15s' }}
          onFocus={(e) => { e.currentTarget.style.borderColor = '#5B3DF5'; }}
          onBlurCapture={(e) => { e.currentTarget.style.borderColor = '#E2E2DD'; }}
        />
      )}
      {/* Add scene after */}
      {!approved && (
        <div style={{ marginTop: 8 }}>
          {adding ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea value={addText} onChange={(e) => setAddText(e.target.value)} placeholder="Dialogue for the new scene…"
                rows={2} autoFocus style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #5B3DF5', borderRadius: 10, padding: '10px 12px', font: '400 13px/1.5 Satoshi', outline: 'none' }} />
              <div style={{ display: 'flex', gap: 6 }}>
                <button disabled={addBusy || !addText.trim()} onClick={submitAdd}
                  style={{ height: 30, padding: '0 14px', borderRadius: 8, border: 'none', font: '500 12px/1 Satoshi', cursor: 'pointer', background: '#5B3DF5', color: '#fff', opacity: addBusy || !addText.trim() ? 0.5 : 1 }}>
                  {addBusy ? 'Adding… (this takes ~20s)' : 'Add scene'}
                </button>
                <button onClick={() => { setAdding(false); setAddText(''); }} style={{ height: 30, padding: '0 12px', borderRadius: 8, border: 'none', font: '500 12px/1 Satoshi', cursor: 'pointer', background: '#F4F4F1', color: '#5E5E65' }}>Cancel</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setAdding(true)} style={{ height: 24, padding: '0 10px', borderRadius: 6, border: '1px dashed #D4D4D0', font: '400 11.5px/1 Satoshi', cursor: 'pointer', background: 'transparent', color: '#A1A1AA' }}>+ Add scene after</button>
          )}
        </div>
      )}
    </div>
  );
}

function BreakdownEditor({ id, state, approved, v1 }: { id: string; state: V1State; approved: boolean; v1: V1 }) {
  const [localError, setLocalError] = useState('');
  const [addingAtEnd, setAddingAtEnd] = useState(false);
  const [addText, setAddText] = useState('');
  const [addBusy, setAddBusy] = useState(false);

  const submitAddAtEnd = async () => {
    const dialogue = addText.trim();
    if (!dialogue) return;
    setAddBusy(true); setLocalError('');
    try {
      await api.addScene(id, dialogue, null, `add-${Date.now()}`);
      setAddingAtEnd(false); setAddText(''); await v1.reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : 'Could not add scene.'); }
    finally { setAddBusy(false); }
  };

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '4px 22px 16px' }}>
      {localError && <div style={{ font: '400 12.5px/1.4 Satoshi', color: '#B42318', marginBottom: 8 }}>{localError}</div>}
      {state.scenes.map((s) => (
        <SceneRow key={s.id} id={id} s={s} approved={approved} onReload={() => void v1.reload()} onError={setLocalError} />
      ))}
      {!approved && (
        <div style={{ paddingTop: 12 }}>
          {addingAtEnd ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea value={addText} onChange={(e) => setAddText(e.target.value)} placeholder="Dialogue for the new scene at the end…"
                rows={2} autoFocus style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #5B3DF5', borderRadius: 10, padding: '10px 12px', font: '400 13px/1.5 Satoshi', outline: 'none' }} />
              <div style={{ display: 'flex', gap: 6 }}>
                <button disabled={addBusy || !addText.trim()} onClick={submitAddAtEnd}
                  style={{ height: 30, padding: '0 14px', borderRadius: 8, border: 'none', font: '500 12px/1 Satoshi', cursor: 'pointer', background: '#5B3DF5', color: '#fff', opacity: addBusy || !addText.trim() ? 0.5 : 1 }}>
                  {addBusy ? 'Adding… (this takes ~20s)' : 'Add scene'}
                </button>
                <button onClick={() => { setAddingAtEnd(false); setAddText(''); }} style={{ height: 30, padding: '0 12px', borderRadius: 8, border: 'none', font: '500 12px/1 Satoshi', cursor: 'pointer', background: '#F4F4F1', color: '#5E5E65' }}>Cancel</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setAddingAtEnd(true)} style={{ height: 32, padding: '0 14px', borderRadius: 8, border: '1px dashed #D4D4D0', font: '500 12px/1 Satoshi', cursor: 'pointer', background: 'transparent', color: '#71717A' }}>+ Add scene at end</button>
          )}
        </div>
      )}
    </div>
  );
}
