'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import AppShell from '@/components/AppShell';

interface Service { at: number; ok?: boolean; detail?: string | null; credits?: number | null }
interface Status {
  now: number; worker: Service | null; flow: Service | null; claude: Service | null; flowPerProject: number | null;
  claudeSpend: { day: number; month: number; perProject: number | null };
  claudeBalance: { entered: number; at: number; left: number } | null;
  running: { videos: number; writing: number; assembling: number };
  problems: Array<{ project: string | null; projectId: number | null; what: string; error: string | null; at: number }>;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const ago = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129_600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`; };
const card = { background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, padding: '20px 22px' } as const;
const small = { font: '400 13px/1.5 Satoshi', color: '#75757C' } as const;
const heading = { font: '500 14px/1 Satoshi', color: '#5E5E65', margin: 0 } as const;

export default function StatusPage() {
  const [s, setS] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [balance, setBalance] = useState('');
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/status', { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error();
      setS(await r.json()); setError('');
    } catch { setError('The status could not be refreshed. Trying again.'); }
  }, []);
  useEffect(() => { void load(); const t = setInterval(() => { if (!document.hidden) void load(); }, 15_000); return () => clearInterval(t); }, [load]);

  async function saveBalance() {
    setSaving(true);
    const r = await fetch('/api/v1/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claudeBalance: balance }) }).catch(() => null);
    setSaving(false);
    if (r?.ok) { setBalance(''); void load(); } else setError('Enter the balance in dollars, for example 25.50.');
  }

  // The worker reports every minute; rendering a video can hold a report up for a while.
  const workerOk = !!s?.worker && s.now - s.worker.at < 4 * 60_000;
  const service = (x: Service | null | undefined) => (!x ? { state: 'unknown', text: 'No report yet' } : !workerOk ? { state: 'unknown', text: `Last checked ${ago(s!.now - x.at)}` } : x.ok ? { state: 'ok', text: 'Working' } : { state: 'bad', text: x.detail ?? 'Not working' });
  const services = s ? [
    { name: 'Video worker', note: 'Makes, checks and edits the videos', ...(workerOk ? { state: 'ok', text: 'Working' } : { state: 'bad', text: s.worker ? `No sign of life since ${ago(s.now - s.worker.at)}` : 'No report yet' }) },
    { name: 'Google Flow', note: 'Generates scenes and character B-roll', ...service(s.flow) },
    { name: 'Claude', note: 'Writes prompts and picks B-roll', ...service(s.claude) },
  ] : [];
  const broken = services.some((x) => x.state !== 'ok');
  const credits = s?.flow?.credits ?? null;
  const left = s?.claudeBalance?.left ?? null;
  const projects = (have: number | null, each: number | null) => (have !== null && each ? Math.max(0, Math.floor(have / each)) : null);
  const flowProjects = projects(credits, s?.flowPerProject ?? null);
  const claudeProjects = projects(left, s?.claudeSpend.perProject ?? null);

  const figure = (label: string, value: string, lines: ReactNode) => <section style={card}><h2 style={heading}>{label}</h2><div style={{ font: '700 34px/1 Satoshi', letterSpacing: '-0.02em', margin: '14px 0 10px' }}>{value}</div><div style={small}>{lines}</div></section>;

  return (
    <AppShell>
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ maxWidth: 1000, margin: '0 auto', padding: '44px 40px 80px' }}>
          <h1 style={{ margin: 0, font: '700 30px/1.1 Satoshi', letterSpacing: '-0.025em' }}>Status</h1>
          <p style={{ margin: '8px 0 28px', font: '400 15px/1.4 Satoshi', color: broken ? '#B42318' : '#75757C' }}>{!s ? 'Loading…' : broken ? 'Something needs attention.' : 'Everything is working.'}</p>
          {error && <div role="alert" style={{ ...small, color: '#B42318', marginBottom: 14 }}>{error}</div>}
          {s && <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
              {figure('Google Flow credits', credits === null ? 'Unknown' : credits.toLocaleString('en-US'), <>
                {flowProjects !== null && <div>Enough for about {flowProjects} more {flowProjects === 1 ? 'project' : 'projects'} (a project uses about {s.flowPerProject}).</div>}
                {s.flow && <div>Checked {ago(s.now - s.flow.at)}</div>}
              </>)}
              {figure('Claude balance (estimated)', left === null ? 'Not set' : usd(Math.max(0, left)), <>
                {claudeProjects !== null && <div>Enough for about {claudeProjects} more {claudeProjects === 1 ? 'project' : 'projects'}.</div>}
                <div>Spent by this app: {usd(s.claudeSpend.day)} in the last day, {usd(s.claudeSpend.month)} in 30 days.</div>
                {s.claudeBalance && <div>From the {usd(s.claudeBalance.entered)} entered {ago(s.now - s.claudeBalance.at)}.</div>}
                <form onSubmit={(e) => { e.preventDefault(); void saveBalance(); }} style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                  <input aria-label="Claude balance in dollars" inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} placeholder="Balance in Claude Console, $" style={{ flex: 1, minWidth: 0, height: 36, border: '1px solid #E4E4E0', borderRadius: 9, padding: '0 12px', font: '400 13px/1 Satoshi' }} />
                  <button disabled={saving || !balance.trim()} style={{ height: 36, padding: '0 14px', borderRadius: 9, border: '1px solid #E4E4E0', background: '#fff', font: '500 13px/1 Satoshi' }}>Update</button>
                </form>
              </>)}
            </div>
            <section style={card}>
              <h2 style={{ ...heading, marginBottom: 8 }}>Services</h2>
              {services.map((x) => (
                <div key={x.name} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 0', borderTop: '1px solid #F3F3F1' }}>
                  <span aria-hidden style={{ width: 10, height: 10, borderRadius: '50%', flexShrink: 0, background: x.state === 'ok' ? '#16A34A' : x.state === 'bad' ? '#DC2626' : '#A3A3A9' }} />
                  <div style={{ flex: 1, minWidth: 0 }}><div style={{ font: '500 15px/1.3 Satoshi' }}>{x.name}</div><div style={small}>{x.note}</div></div>
                  <div style={{ font: '500 13px/1.4 Satoshi', color: x.state === 'bad' ? '#B42318' : '#5E5E65', textAlign: 'right', maxWidth: '50%' }}>{x.text}</div>
                </div>
              ))}
            </section>
            <section style={card}>
              <h2 style={heading}>Running now</h2>
              <div style={{ font: '400 15px/1.6 Satoshi', marginTop: 12 }}>{s.running.videos + s.running.writing + s.running.assembling === 0 ? 'Nothing is running.' : `${s.running.videos} clips generating · ${s.running.writing} writing tasks · ${s.running.assembling} final videos`}</div>
            </section>
            <section style={card}>
              <h2 style={{ ...heading, marginBottom: 8 }}>Problems in the last 24 hours</h2>
              {s.problems.length === 0 ? <div style={{ font: '400 15px/1.6 Satoshi' }}>None.</div> : s.problems.map((p, i) => (
                <div key={i} style={{ display: 'flex', gap: 14, padding: '12px 0', borderTop: '1px solid #F3F3F1' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ font: '500 14px/1.4 Satoshi' }}>{p.projectId ? <Link href={`/v1/${p.projectId}`} style={{ color: '#5B3DF5' }}>{p.project}</Link> : null}{p.projectId ? ' · ' : ''}{p.what}</div>
                    <div style={{ ...small, overflowWrap: 'anywhere' }}>{p.error ?? 'No reason given.'}</div>
                  </div>
                  <div style={{ ...small, whiteSpace: 'nowrap' }}>{ago(s.now - p.at)}</div>
                </div>
              ))}
            </section>
          </div>}
        </div>
      </div>
    </AppShell>
  );
}
