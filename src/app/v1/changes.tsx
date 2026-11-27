'use client';

/** The pending-changes list shared by Make Changes and B-rolls, and the confirmation shown when Apply is pressed. Only "Approve changes" can start paid work. */
import { useState } from 'react';
import { Dialog } from './kit';

export interface Change { key: string; heading: string; detail: string; paid?: boolean; edit?: () => void; remove?: () => void }

export function ChangesMenu({ changes, empty }: { changes: Change[]; empty: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ position: 'relative' }}>
      <button className="secondary" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{ height: 44, padding: '0 16px 0 18px', borderRadius: 12, font: '500 15px/1 Satoshi', display: 'flex', alignItems: 'center', gap: 10 }}>
        Changes<span style={{ minWidth: 24, height: 24, borderRadius: 999, background: changes.length ? '#5B3DF5' : '#A1A1AA', color: '#fff', font: '500 12.5px/24px Satoshi', textAlign: 'center' }}>{changes.length}</span>
      </button>
      {open && (
        <div style={{ position: 'absolute', right: 0, top: 54, width: 440, maxHeight: 460, overflow: 'auto', background: '#fff', border: '1px solid #E2E2DD', borderRadius: 16, boxShadow: '0 18px 48px rgba(20,16,40,.18)', padding: 16, zIndex: 30, textAlign: 'left' }}>
          <div style={{ font: '500 16px/1 Satoshi', marginBottom: 12 }}>Changes to apply</div>
          {changes.length ? <List changes={changes} actions /> : <div style={{ font: '400 14px/1.5 Satoshi', color: '#71717A' }}>{empty}</div>}
        </div>
      )}
    </div>
  );
}

function List({ changes, actions }: { changes: Change[]; actions?: boolean }) {
  const small = { height: 28, padding: '0 10px', borderRadius: 8, font: '500 12px/1 Satoshi' } as const;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {changes.map((c) => (
        <div key={c.key} style={{ border: '1px solid #ECECE8', borderRadius: 12, padding: '12px 14px', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ font: '500 12px/1 Satoshi', color: '#5B3DF5' }}>{c.heading}</div>
            <div style={{ font: '400 13.5px/1.45 Satoshi', marginTop: 6 }}>{c.detail}</div>
          </div>
          {actions && <div style={{ display: 'flex', gap: 4 }}>
            {c.edit && <button className="secondary" onClick={c.edit} style={small}>Edit</button>}
            {c.remove && <button aria-label="Remove this change" onClick={c.remove} style={{ ...small, width: 28, padding: 0, border: 'none', background: '#F4F4F1', fontSize: 15 }}>×</button>}
          </div>}
        </div>
      ))}
    </div>
  );
}

export function ConfirmApply({ changes, busy, error, onApprove, onClose }: { changes: Change[]; busy: boolean; error: string; onApprove: () => void; onClose: () => void }) {
  const paid = changes.filter((c) => c.paid).length;
  return (
    <Dialog title="Apply these changes?" width={520} onClose={onClose}>
      <List changes={changes} />
      <div style={{ font: '400 13.5px/1.55 Satoshi', color: '#52525B', marginTop: 14 }}>
        {paid ? `${paid} paid video ${paid === 1 ? 'generation' : 'generations'} will start when you approve. A new take does not replace your chosen one: pick it in Alternatives.` : 'No new videos will be generated.'}
      </div>
      {error && <div role="alert" style={{ font: '400 13px/1.5 Satoshi', color: '#B42318', marginTop: 10 }}>{error}</div>}
      <div style={{ display: 'flex', gap: 12, marginTop: 20 }}>
        <button className="secondary" onClick={onClose} style={{ flex: 1, height: 46, borderRadius: 12, font: '500 15px/1 Satoshi' }}>Make more changes</button>
        <button className="primary" disabled={busy} onClick={onApprove} style={{ flex: 1, height: 46, borderRadius: 12, font: '500 15px/1 Satoshi' }}>Approve changes</button>
      </div>
    </Dialog>
  );
}
