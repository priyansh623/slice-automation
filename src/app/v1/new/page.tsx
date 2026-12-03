'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useRouter } from 'next/navigation';
import { api, uploadImage } from '@/lib/v1/client';
import { Icon, Shimmer, Stage } from '@/app/v1/kit';

const field: CSSProperties = { width: '100%', boxSizing: 'border-box', border: '1px solid #E2E2DD', borderRadius: 12, background: '#fff', color: '#111113' };
const label = (top: number): CSSProperties => ({ display: 'block', font: '500 14px/1 Satoshi', margin: `${top}px 0 8px` });

/** New project: script and character in, then Scene 1 is made for approval. */
export default function NewVideoProjectPage() {
  const router = useRouter();
  const picker = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [script, setScript] = useState('');
  const [description, setDescription] = useState('');
  const [image, setImage] = useState<{ path: string; preview: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [skills, setSkills] = useState<Array<{ key: string; name: string; isDefault: boolean }>>([]);
  const [skill, setSkill] = useState('');
  useEffect(() => { api.skillNames().then((r) => { setSkills(r.skills); setSkill(r.skills.find((s) => s.isDefault)?.key ?? ''); }).catch(() => {}); }, []);

  async function choose(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith('image/')) { setError('Choose an image file.'); return; }
    setError(''); setUploading(true);
    try { setImage({ path: await uploadImage(file), preview: URL.createObjectURL(file) }); }
    catch (e) { setError(e instanceof Error ? e.message : 'The image could not be uploaded.'); }
    finally { setUploading(false); }
  }

  async function submit() {
    setSaving(true); setError('');
    try {
      const { id } = await api.createProject({ name: name.trim(), originalScript: script, baseImagePath: image!.path, creatorDescription: description.trim() || undefined, skillVersion: skill || undefined });
      router.push(`/v1/${id}/scene1`);
    } catch (e) { setError(e instanceof Error ? e.message : 'The project could not be created.'); setSaving(false); }
  }

  const words = script.trim() ? script.trim().split(/\s+/).length : 0;
  const missing = [!name.trim() && 'a name', words < 15 && (words === 0 ? 'a script' : 'a longer script (at least 15 words)'), !image && 'a character image'].filter(Boolean) as string[];
  const ready = !saving && !uploading && missing.length === 0;

  return (
    <Stage width={1040} height={780}>
      <div style={{ width: 1000, padding: '58px 0 20px 40px', display: 'flex', gap: 62, alignItems: 'flex-start' }}>
        <div style={{ width: 593, flexShrink: 0, marginTop: 4 }}>
          <h1 style={{ margin: 0, font: '500 32px/1.1 Satoshi', letterSpacing: '-0.02em' }}>New project</h1>
          <div style={{ font: '400 15px/1.5 Satoshi', color: '#71717A', marginTop: 8 }}>Add your script and character. Scene 1 comes first, for your approval.</div>
          <label htmlFor="np-name" style={label(26)}>Project name</label>
          <input id="np-name" value={name} onChange={(e) => setName(e.target.value)} style={{ ...field, height: 45, padding: '0 16px', font: '400 15px/1 Satoshi' }} />
          <label htmlFor="np-script" style={label(22)}>Script</label>
          <textarea id="np-script" value={script} onChange={(e) => setScript(e.target.value)} style={{ ...field, height: 190, resize: 'vertical', padding: '14px 16px', font: '400 15px/1.7 Satoshi' }} />
          <div style={{ font: '400 12.5px/1 Satoshi', color: '#71717A', marginTop: 8 }}>{words} {words === 1 ? 'word' : 'words'}</div>
          <label htmlFor="np-desc" style={label(18)}>Character description <span style={{ color: '#A1A1AA' }}>Optional</span></label>
          <textarea id="np-desc" value={description} onChange={(e) => setDescription(e.target.value)} style={{ ...field, height: 83, resize: 'vertical', padding: '12px 16px', font: '400 15px/1.55 Satoshi' }} />
          {skills.length > 0 && <>
            <label htmlFor="np-skill" style={label(18)}>Prompt skill</label>
            <select id="np-skill" value={skill} onChange={(e) => setSkill(e.target.value)} style={{ ...field, height: 45, padding: '0 12px', font: '400 15px/1 Satoshi' }}>
              {skills.map((s) => <option key={s.key} value={s.key}>{s.name}{s.isDefault ? ' (default)' : ''}</option>)}
            </select>
          </>}
        </div>
        <div style={{ width: 316, flexShrink: 0 }}>
          <div style={{ font: '500 14px/1 Satoshi', marginBottom: 12 }}>Character reference <span style={{ color: '#C0392B' }}>*</span></div>
          <div onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void choose(e.dataTransfer.files[0]); }}
            style={{ width: '100%', aspectRatio: '9 / 16', borderRadius: 16, overflow: 'hidden', position: 'relative', background: image ? `#222 url('${image.preview}') center/cover` : '#ECECE8', boxShadow: '0 10px 30px rgba(20,16,40,.14)' }}>
            {(uploading || saving) && <Shimmer />}
            <input ref={picker} type="file" accept="image/*" hidden onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ''; }} />
            <button onClick={() => picker.current?.click()} disabled={uploading || saving} style={{ position: 'absolute', left: '50%', bottom: 16, transform: 'translateX(-50%)', zIndex: 4, height: 34, padding: '0 16px', border: 'none', borderRadius: 999, background: '#fff', font: '500 13px/1 Satoshi' }}>
              {uploading ? 'Uploading…' : image ? 'Replace image' : 'Add image'}
            </button>
          </div>
          {error && <div role="alert" style={{ marginTop: 12, font: '400 13px/1.45 Satoshi', color: '#B42318' }}>{error}</div>}
          <button className="primary" onClick={() => void submit()} disabled={!ready} style={{ marginTop: 16, width: '100%', height: 54, borderRadius: 14, font: '500 16px/1 Satoshi', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
            <Icon name="sparkle" size={18} />{saving ? 'Generating Scene 1…' : 'Generate Scene 1'}
          </button>
          {!ready && !saving && missing.length > 0 && <div style={{ marginTop: 10, textAlign: 'center', font: '400 12.5px/1.45 Satoshi', color: '#71717A' }}>Add {missing.join(', ')} to continue.</div>}
        </div>
      </div>
    </Stage>
  );
}
