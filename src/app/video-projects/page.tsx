'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { fetchJson, RequestError } from '@/lib/client/fetch-json';
import AppShell from '@/components/AppShell';
import { Plus, Clapperboard, Search, ChevronRight, Trash2 } from 'lucide-react';

interface VideoProject {
  id: number;
  name: string;
  originalScript: string;
  breakdownApprovedAt: number | null;
  createdAt: number;
  approvedSceneCount: number;
  totalSceneCount: number;
  ownerEmail: string | null;
  baseImagePreviewUrl?: string | null;
}

type StatusKey = 'breakdown-review' | 'in-production' | 'ready-to-compile';
type FilterKey = 'all' | 'needs-attention' | 'in-production' | 'compiled';

const FILTER_LABELS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'needs-attention', label: 'Needs attention' },
  { key: 'in-production', label: 'In production' },
  { key: 'compiled', label: 'Compiled' },
];

function getStatus(p: VideoProject): StatusKey {
  if (!p.breakdownApprovedAt) return 'breakdown-review';
  if (p.totalSceneCount > 0 && p.approvedSceneCount === p.totalSceneCount) return 'ready-to-compile';
  return 'in-production';
}

function getFilterKey(status: StatusKey): FilterKey {
  if (status === 'breakdown-review' || status === 'ready-to-compile') return 'needs-attention';
  return 'in-production';
}

function getStatusPill(key: StatusKey) {
  if (key === 'breakdown-review') return { label: 'Breakdown review', bg: '#F0F0EC', fg: '#111113' };
  if (key === 'ready-to-compile') return { label: 'Ready to compile', bg: '#6C47FF', fg: '#FFFFFF' };
  return { label: 'In production', bg: '#EFEFEC', fg: '#5E5E65' };
}

function initials(email: string | null): string {
  if (!email) return '?';
  const name = email.split('@')[0];
  const parts = name.split(/[._-]/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function ownerName(email: string | null): string {
  if (!email) return '-';
  return email.split('@')[0];
}

// Deterministic tone color per project id
function toneColor(id: number): string {
  const tones = ['#E8E3D8', '#D8E3E8', '#E3D8E8', '#D8E8E3', '#E8DDD8', '#E3E8D8'];
  return tones[id % tones.length];
}

interface PaginatedResponse {
  projects: VideoProject[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  counts: Record<FilterKey, number>;
}

export default function VideoProjectsPage() {
  const router = useRouter();
  const [projects, setProjects] = useState<VideoProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filter, setFilter] = useState<FilterKey>('all');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [counts, setCounts] = useState<Record<FilterKey, number>>({ all: 0, 'needs-attention': 0, 'in-production': 0, compiled: 0 });
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);

  // Debounce search so we don't fire on every keystroke
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  // Reset to page 1 when search or filter changes
  useEffect(() => { setPage(1); }, [debouncedSearch, filter]);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setLoadError('');
    const params = new URLSearchParams({ page: String(page), filter });
    if (debouncedSearch) params.set('q', debouncedSearch);
    fetchJson<PaginatedResponse>(`/api/v1/video-projects?${params}`, { signal: abort.signal })
      .then((data) => {
        setProjects(data.projects);
        setTotal(data.total);
        setPageSize(data.pageSize);
        setCounts(data.counts as Record<FilterKey, number>);
        setLoading(false);
      })
      .catch((err) => {
        if (abort.signal.aborted) return;
        if (err instanceof RequestError && err.status === 401) { router.replace('/login'); return; }
        setLoadError((err as Error).message);
        setLoading(false);
      });
    return () => abort.abort();
  }, [page, debouncedSearch, filter, attempt, router]);

  const filtered = projects; // filtering is now server-side
  const totalPages = Math.ceil(total / pageSize);

  const countFor = (key: FilterKey) => counts[key] ?? 0;

  async function handleDelete(projectId: number) {
    setDeletingId(projectId);
    const res = await fetch(`/api/v1/video-projects/${projectId}`, { method: 'DELETE' });
    setDeletingId(null);
    setConfirmDeleteId(null);
    if (res.ok) {
      setProjects((prev) => prev.filter((p) => p.id !== projectId));
    } else {
      const body = await res.json().catch(() => ({}));
      alert(`Failed to delete project: ${body.error ?? res.statusText}`);
    }
  }

  return (
    <AppShell>
      <div style={{ flex: 1, overflow: 'auto' }}>
        <div style={{ maxWidth: 1160, margin: '0 auto', padding: '44px 40px 80px' }}>
          {/* Header row */}
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, marginBottom: 28 }}>
            <div>
              <h1 style={{ margin: 0, font: '700 30px/1.1 Satoshi', letterSpacing: '-0.025em' }}>Projects</h1>
              <p style={{ margin: '8px 0 0', color: '#75757C', font: '400 15px/1.4 Satoshi' }}>
                Start a new UGC video or pick up where you left off.
              </p>
            </div>
            <button
              onClick={() => router.push('/video-projects/new')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 38, padding: '0 16px', borderRadius: 9, background: '#6C47FF', color: '#fff', border: 'none', font: '500 14px/1 Satoshi', cursor: 'pointer', flexShrink: 0 }}
              onMouseEnter={(e) => (e.currentTarget.style.background = '#5A36E8')}
              onMouseLeave={(e) => (e.currentTarget.style.background = '#6C47FF')}
            >
              <Plus size={16} />
              New project
            </button>
          </div>

          {loading ? (
            <div style={{ background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, overflow: 'hidden' }}>
              {[1, 2, 3, 4].map((i) => (
                <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2.3fr) minmax(0,1.5fr) minmax(0,1.6fr) 110px', gap: 20, alignItems: 'center', padding: 20, borderBottom: i < 4 ? '1px solid #F3F3F1' : 'none', animation: 'pulse 1.4s ease-in-out infinite' }}>
                  <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                    <div style={{ width: 34, height: 50, borderRadius: 6, background: '#EFEFEC', flexShrink: 0 }} />
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div style={{ height: 12, width: '70%', borderRadius: 4, background: '#EFEFEC' }} />
                    </div>
                  </div>
                  <div style={{ height: 10, borderRadius: 4, background: '#EFEFEC' }} />
                  <div style={{ height: 20, width: 110, borderRadius: 999, background: '#EFEFEC' }} />
                  <div style={{ height: 10, width: 70, borderRadius: 4, background: '#F3F3F1' }} />
                </div>
              ))}
            </div>
          ) : loadError ? (
            <div style={{ background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, padding: '72px 40px', display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
              <h2 style={{ margin: 0, font: '700 20px/1.3 Satoshi' }}>Your projects could not be loaded</h2>
              <p style={{ margin: '8px 0 28px', maxWidth: 440, color: '#75757C', font: '400 14px/1.55 Satoshi' }}>
                {loadError} Nothing has been lost.
              </p>
              <button
                onClick={() => setAttempt((n) => n + 1)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 38, padding: '0 16px', borderRadius: 9, background: '#6C47FF', color: '#fff', border: 'none', font: '500 14px/1 Satoshi', cursor: 'pointer' }}
              >
                Retry
              </button>
            </div>
          ) : projects.length === 0 ? (
            <div style={{ background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, padding: '72px 40px', display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
              <div style={{ width: 48, height: 48, borderRadius: 12, background: '#F0F0EC', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 20 }}>
                <Clapperboard size={22} />
              </div>
              <h2 style={{ margin: 0, font: '700 20px/1.3 Satoshi' }}>Create your first project</h2>
              <p style={{ margin: '8px 0 28px', maxWidth: 440, color: '#75757C', font: '400 14px/1.55 Satoshi' }}>
                Upload a creator reference and paste a UGC script. Soma breaks it into scenes, writes the prompts and generates clips, you review and approve every one.
              </p>
              <button
                onClick={() => router.push('/video-projects/new')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8, height: 38, padding: '0 16px', borderRadius: 9, background: '#6C47FF', color: '#fff', border: 'none', font: '500 14px/1 Satoshi', cursor: 'pointer' }}
              >
                <Plus size={16} />
                New project
              </button>
            </div>
          ) : (
            <>
              {/* Search + filter */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 14 }}>
                <div style={{ position: 'relative', width: 300 }}>
                  <Search size={15} style={{ position: 'absolute', left: 12, top: 10, color: '#A3A3A9' }} />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search projects or creators"
                    style={{ width: '100%', height: 36, border: '1px solid #E4E4E0', borderRadius: 9, padding: '0 12px 0 34px', font: '400 14px/1 Satoshi', background: '#fff', outline: 'none' }}
                    onFocus={(e) => (e.currentTarget.style.borderColor = '#6C47FF')}
                    onBlur={(e) => (e.currentTarget.style.borderColor = '#E4E4E0')}
                  />
                </div>
                <div style={{ display: 'flex', gap: 4, padding: 3, borderRadius: 10, background: '#EFEFEC' }}>
                  {FILTER_LABELS.map((f) => {
                    const active = filter === f.key;
                    const count = countFor(f.key);
                    return (
                      <button
                        key={f.key}
                        onClick={() => setFilter(f.key)}
                        style={{
                          height: 30, padding: '0 12px', border: 'none', borderRadius: 7,
                          background: active ? '#6C47FF' : 'transparent',
                          color: active ? '#FFFFFF' : '#5E5E65',
                          font: '500 13px/1 Satoshi', cursor: 'pointer',
                          display: 'flex', alignItems: 'center', gap: 6,
                        }}
                      >
                        {f.label}
                        <span style={{ color: active ? '#CFC2FF' : '#A3A3A9' }}>{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Table */}
              <div style={{ background: '#fff', border: '1px solid #ECECE8', borderRadius: 14, overflow: 'hidden' }}>
                {/* Header row */}
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2.4fr) minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.3fr) 20px 32px', gap: 20, padding: '12px 20px', borderBottom: '1px solid #F0F0EE', font: '500 12px/1 Satoshi', color: '#9A9AA0' }}>
                  <span>Project</span>
                  <span>Owner</span>
                  <span>Progress</span>
                  <span>Status</span>
                  <span />
                  <span />
                </div>

                {/* Data rows */}
                {!loading && filtered.length === 0 ? (
                  <div style={{ padding: '48px 20px', textAlign: 'center', color: '#75757C', font: '400 14px/1.5 Satoshi' }}>
                    No projects match your search or filter.
                  </div>
                ) : (
                  filtered.map((p, i) => {
                    const statusKey = getStatus(p);
                    const pill = getStatusPill(statusKey);
                    const pct = p.totalSceneCount > 0 ? Math.round((p.approvedSceneCount / p.totalSceneCount) * 100) : 0;
                    const barColor = statusKey === 'ready-to-compile' ? '#6C47FF' : '#111113';

                    return (
                      <div
                        key={p.id}
                        onClick={() => router.push(`/video-projects/${p.id}`)}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0,2.4fr) minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.3fr) 20px 32px',
                          gap: 20,
                          alignItems: 'center',
                          padding: '16px 20px',
                          borderBottom: i < filtered.length - 1 ? '1px solid #F3F3F1' : 'none',
                          cursor: 'pointer',
                        }}
                        onMouseEnter={(e) => (e.currentTarget.style.background = '#FAFAF8')}
                        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                      >
                        {/* Project col: thumbnail + name */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
                          <div style={{
                            width: 34, height: 50, flexShrink: 0, borderRadius: 6,
                            backgroundColor: toneColor(p.id),
                            overflow: 'hidden',
                          }}>
                            {p.baseImagePreviewUrl && (
                              <img
                                src={p.baseImagePreviewUrl}
                                alt=""
                                loading="lazy"
                                onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                              />
                            )}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ font: '700 15px/1.3 Satoshi', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {p.name}
                            </div>
                          </div>
                        </div>

                        {/* Owner col */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span style={{
                            width: 24, height: 24, flexShrink: 0, borderRadius: '50%',
                            background: '#F0F0EC',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            font: '700 10px/1 Satoshi', color: '#3A3A3F',
                          }}>
                            {initials(p.ownerEmail)}
                          </span>
                          <span style={{ font: '500 13px/1.3 Satoshi', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {ownerName(p.ownerEmail)}
                          </span>
                        </div>

                        {/* Progress col: text + bar */}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                          <div style={{ font: '500 13px/1 Satoshi' }}>
                            {p.totalSceneCount > 0 ? `${p.approvedSceneCount} / ${p.totalSceneCount} approved` : '-'}
                          </div>
                          {p.totalSceneCount > 0 && (
                            <div style={{ height: 4, borderRadius: 2, background: '#EFEFEC', overflow: 'hidden' }}>
                              <div style={{ height: '100%', width: `${pct}%`, background: barColor, borderRadius: 2 }} />
                            </div>
                          )}
                        </div>

                        {/* Status col */}
                        <div>
                          <span style={{
                            display: 'inline-flex', alignItems: 'center',
                            height: 22, padding: '0 9px', borderRadius: 999,
                            font: '500 12px/1 Satoshi',
                            background: pill.bg, color: pill.fg,
                          }}>
                            {pill.label}
                          </span>
                        </div>

                        {/* Chevron */}
                        <ChevronRight size={16} color="#A3A3A9" />

                        {/* Delete button */}
                        <button
                          onClick={(e) => { e.stopPropagation(); setConfirmDeleteId(p.id); }}
                          title="Delete project"
                          style={{
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            width: 32, height: 32, borderRadius: 8, flexShrink: 0,
                            background: 'transparent', border: '1px solid transparent',
                            cursor: 'pointer', color: '#C4C4CC',
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.background = '#FEF2F2'; e.currentTarget.style.borderColor = '#FECACA'; e.currentTarget.style.color = '#DC2626'; }}
                          onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = 'transparent'; e.currentTarget.style.color = '#C4C4CC'; }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Pagination */}
              {totalPages > 1 && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 16 }}>
                  <span style={{ font: '400 13px/1 Satoshi', color: '#75757C' }}>
                    Page {page} of {totalPages} &nbsp;·&nbsp; {total} project{total !== 1 ? 's' : ''}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      disabled={page === 1}
                      style={{ height: 32, padding: '0 14px', borderRadius: 8, border: '1px solid #E4E4E0', background: '#fff', font: '500 13px/1 Satoshi', cursor: page === 1 ? 'not-allowed' : 'pointer', color: page === 1 ? '#C4C4CC' : '#111113' }}
                    >
                      ← Prev
                    </button>
                    <button
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                      disabled={page === totalPages}
                      style={{ height: 32, padding: '0 14px', borderRadius: 8, border: '1px solid #E4E4E0', background: '#fff', font: '500 13px/1 Satoshi', cursor: page === totalPages ? 'not-allowed' : 'pointer', color: page === totalPages ? '#C4C4CC' : '#111113' }}
                    >
                      Next →
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {/* Delete confirmation modal */}
      {confirmDeleteId !== null && (
        <div
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}
          onClick={(e) => e.target === e.currentTarget && setConfirmDeleteId(null)}
        >
          <div style={{ background: '#fff', borderRadius: 16, padding: '28px 28px 24px', width: '100%', maxWidth: 380, boxShadow: '0 16px 48px rgba(0,0,0,0.18)' }}>
            <div style={{ font: '700 18px/1.3 Satoshi', marginBottom: 8 }}>Delete project?</div>
            <div style={{ font: '400 14px/1.55 Satoshi', color: '#5E5E65', marginBottom: 24 }}>
              This removes the project from your list. Its scenes and videos are kept, and it can be restored from the admin dashboard (Show archived).
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                onClick={() => setConfirmDeleteId(null)}
                style={{ height: 38, padding: '0 16px', borderRadius: 9, background: '#fff', border: '1px solid #E4E4E0', font: '500 14px/1 Satoshi', cursor: 'pointer', color: '#111113' }}
              >
                Cancel
              </button>
              <button
                onClick={() => handleDelete(confirmDeleteId)}
                disabled={deletingId === confirmDeleteId}
                style={{ height: 38, padding: '0 16px', borderRadius: 9, background: deletingId === confirmDeleteId ? '#E4E4E0' : '#DC2626', color: deletingId === confirmDeleteId ? '#A3A3A9' : '#fff', border: 'none', font: '700 14px/1 Satoshi', cursor: deletingId === confirmDeleteId ? 'not-allowed' : 'pointer' }}
              >
                {deletingId === confirmDeleteId ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
