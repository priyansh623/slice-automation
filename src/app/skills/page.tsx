'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import AppShell from '@/components/AppShell';
import { CLIP_SECONDS, type ClipLengths } from '@/lib/skills/lengths';

interface Skill { id: number; key: string; name: string; content: string; clipLengths: ClipLengths; isDefault: boolean; updatedBy: string | null; updatedAt: number }
interface Revision { id: number; name: string; content: string; clipLengths: ClipLengths; savedBy: string | null; createdAt: number }
type Draft = Pick<Skill, 'name' | 'content' | 'clipLengths'>;

const button = { height: 38, padding: '0 14px', borderRadius: 9, border: '1px solid #E4E4E0', background: '#fff', font: '500 13.5px/1 Satoshi', cursor: 'pointer' } as const;
const field = { border: '1px solid #E4E4E0', borderRadius: 9, background: '#fff', boxSizing: 'border-box' } as const;
const note = { font: '400 13px/1.5 Satoshi', color: '#75757C' } as const;
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const same = (a: Draft, b: Draft) => a.name === b.name && a.content === b.content && CLIP_SECONDS.every((s) => Number(a.clipLengths[s]) === Number(b.clipLengths[s]));

async function send(url: string, method: string, body: unknown): Promise<Skill> {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? 'That did not work.');
  return data;
}

/** The prompt skills: anyone can edit one, and the next prompt written uses the saved text. */
export default function SkillsPage() {
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [id, setId] = useState<number | null>(null);          // null while a new one is being written
  const [draft, setDraft] = useState<Draft | null>(null);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const current = skills?.find((s) => s.id === id) ?? null;
  const changed = !!draft && (!current || !same(draft, current));

  const show = useCallback((s: Skill) => {
    setId(s.id); setDraft({ name: s.name, content: s.content, clipLengths: s.clipLengths }); setRevisions([]);
    fetch(`/api/v1/skills/${s.id}`).then((r) => r.json()).then((r) => setRevisions(r.revisions ?? [])).catch(() => {});
  }, []);
  const load = useCallback(async (select?: number) => {
    const r = await fetch('/api/v1/skills').catch(() => null);
    if (!r?.ok) { setMessage({ text: 'The skills could not be loaded. Reload the page.', bad: true }); return; }
    const list = ((await r.json()) as { skills: Skill[] }).skills;
    setSkills(list);
    const next = list.find((s) => s.id === select) ?? list[0];
    if (next) show(next);
  }, [show]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);

  const leave = () => !changed || window.confirm('Your changes to this skill are not saved. Leave them?');
  const act = async (work: () => Promise<Skill>, done: string, keep = true) => {
    setBusy(true); setMessage(null);
    try { const s = await work(); await load(keep ? s.id : undefined); setMessage({ text: done }); }
    catch (e) { setMessage({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  const save = () => act(() => (current ? send(`/api/v1/skills/${current.id}`, 'PUT', { ...draft, updatedAt: current.updatedAt }) : send('/api/v1/skills', 'POST', draft)), 'Saved. The next prompt uses it.');
  const create = (name: string, content: string) => {
    const from = current ?? skills?.[0];
    setId(null); setRevisions([]); setMessage(null);
    setDraft({ name, content, clipLengths: from?.clipLengths ?? { 4: 62, 6: 92, 8: 112, 10: 160, 12: 190 } });
  };
  const upload = async (f: File | undefined) => { if (f && leave()) create(f.name.replace(/\.[^.]+$/, ''), await f.text()); };

  return (
    <AppShell>
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ maxWidth: 1240, margin: '0 auto', padding: '44px 40px 60px' }}>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, marginBottom: 24, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 260 }}>
              <h1 style={{ margin: 0, font: '700 30px/1.1 Satoshi', letterSpacing: '-0.025em' }}>Skills</h1>
              <p style={{ margin: '8px 0 0', font: '400 15px/1.4 Satoshi', color: '#75757C' }}>The instructions Claude follows to write video prompts. Choose one when you start a project.</p>
            </div>
            <input ref={file} type="file" accept=".md,.txt,text/markdown,text/plain" hidden onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ''; }} />
            <button style={button} onClick={() => file.current?.click()}>Upload a skill</button>
            <button style={button} disabled={!current} onClick={() => { if (leave()) create(`${current!.name} (copy)`, current!.content); }}>Copy this skill</button>
          </div>
          {!skills || !draft ? <p style={{ ...note, color: message?.bad ? '#B42318' : note.color }}>{message?.text ?? 'Loading…'}</p> : (
            <div style={{ display: 'flex', gap: 24, alignItems: 'flex-start' }}>
              <nav aria-label="Skills" style={{ width: 240, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {skills.map((s) => (
                  <button key={s.id} aria-pressed={s.id === id} onClick={() => { if (s.id !== id && leave()) { setMessage(null); show(s); } }} style={{ textAlign: 'left', padding: '12px 14px', borderRadius: 10, border: '1px solid', borderColor: s.id === id ? '#6C47FF' : '#ECECE8', background: '#fff', cursor: 'pointer' }}>
                    <div style={{ font: '500 14px/1.35 Satoshi' }}>{s.name}</div>
                    <div style={{ ...note, fontSize: 12 }}>{s.isDefault ? 'Default for new projects' : `Saved ${when(s.updatedAt)}`}</div>
                  </button>
                ))}
                {id === null && <div style={{ padding: '12px 14px', borderRadius: 10, border: '1px solid #6C47FF', font: '500 14px/1.35 Satoshi' }}>{draft.name || 'New skill'}<div style={{ ...note, fontSize: 12 }}>Not saved yet</div></div>}
              </nav>
              <div style={{ flex: 1, minWidth: 0, background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, padding: 20 }}>
                <input aria-label="Skill name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={{ ...field, width: '100%', height: 42, padding: '0 14px', font: '500 16px/1 Satoshi' }} />
                <textarea aria-label="Skill instructions" spellCheck={false} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} style={{ ...field, width: '100%', height: 'max(320px, calc(100vh - 470px))', marginTop: 12, padding: 14, resize: 'vertical', font: '400 13px/1.6 ui-monospace, Menlo, monospace' }} />
                <fieldset style={{ border: 'none', margin: '14px 0 0', padding: 0 }}>
                  <legend style={{ font: '500 13.5px/1.4 Satoshi', padding: 0 }}>Clip length</legend>
                  <div style={{ ...note, margin: '2px 0 10px' }}>The longest line, in characters, for each clip. Anything longer gets 15 seconds. The app uses these numbers, not the ones in the text.</div>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    {CLIP_SECONDS.map((s) => (
                      <label key={s} style={{ ...note, display: 'flex', alignItems: 'center', gap: 6 }}>{s} sec
                        <input type="number" min={1} max={1000} value={draft.clipLengths[s]} onChange={(e) => setDraft({ ...draft, clipLengths: { ...draft.clipLengths, [s]: Number(e.target.value) } })} style={{ ...field, width: 70, height: 34, padding: '0 8px', font: '400 14px/1 Satoshi' }} />
                      </label>
                    ))}
                  </div>
                </fieldset>
                {message && <div role={message.bad ? 'alert' : 'status'} style={{ ...note, marginTop: 14, color: message.bad ? '#B42318' : '#15803D' }}>{message.text}</div>}
                <div style={{ display: 'flex', gap: 10, marginTop: 16, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button disabled={busy || !changed} onClick={() => void save()} style={{ ...button, border: 'none', background: busy || !changed ? '#D9D2F5' : '#6C47FF', color: '#fff' }}>Save</button>
                  {current && !current.isDefault && <button style={button} disabled={busy || changed} onClick={() => void act(() => send(`/api/v1/skills/${current.id}`, 'PUT', { makeDefault: true }), 'New projects now start with this skill.')}>Make default</button>}
                  {current && !current.isDefault && <button style={{ ...button, color: '#B42318' }} disabled={busy} onClick={() => { if (window.confirm(`Remove "${current.name}" from the list? Projects already using it keep it.`)) void act(() => send(`/api/v1/skills/${current.id}`, 'PUT', { archive: true }), 'Removed.', false); }}>Remove</button>}
                  <span style={{ flex: 1 }} />
                  {revisions.length > 0 && <select aria-label="Earlier versions" value="" onChange={(e) => { const r = revisions.find((x) => x.id === Number(e.target.value)); if (r) { setDraft({ name: r.name, content: r.content, clipLengths: r.clipLengths }); setMessage({ text: `This is the version from ${when(r.createdAt)}. Save to bring it back.` }); } }} style={{ ...button, maxWidth: 240 }}>
                    <option value="">Earlier versions</option>
                    {revisions.map((r) => <option key={r.id} value={r.id}>{when(r.createdAt)}{r.savedBy ? ` · ${r.savedBy.split('@')[0]}` : ''}</option>)}
                  </select>}
                </div>
                {current && <div style={{ ...note, fontSize: 12, marginTop: 12 }}>Last saved {when(current.updatedAt)}{current.updatedBy ? ` by ${current.updatedBy.split('@')[0]}` : ''}. Changes also apply to prompts written later in projects already using this skill.</div>}
              </div>
            </div>
          )}
        </div>
      </div>
    </AppShell>
  );
}
