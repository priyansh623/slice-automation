'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cachedGet } from '@/lib/client-cache';

interface Status { active: boolean; analysis: string | null; scenes: unknown[] }

/**
 * Watches a project's work in progress with the lightweight status read (never the full project or composition).
 *  - It only runs while `watch` says something may be active, or after `kick()`, and stops by itself as soon as the server reports nothing active.
 *  - It slows down the longer the work takes (3 s, then 6 s after 30 s, then 12 s after 2 min) and does not ask while the tab is hidden.
 *  - `onChange` runs when the status differs from the previous answer (the screen then reads what it needs, once), including the final change.
 *  - Leaving the screen stops it.
 */
export function useProjectStatus(projectId: string, watch: boolean, onChange: () => void) {
  const [live, setLive] = useState(false);
  const signature = useRef<string | null>(null);
  const callback = useRef(onChange); callback.current = onChange;
  useEffect(() => { if (watch) setLive(true); }, [watch]);
  useEffect(() => {
    if (!live) return;
    let stopped = false; let timer: ReturnType<typeof setTimeout> | undefined; const started = Date.now();
    const tick = async () => {
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) { timer = setTimeout(tick, 5000); return; }
      const r = await cachedGet<Status>(`/api/v1/video-projects/${projectId}/status`, 0);
      if (stopped) return;
      if (r.ok) {
        const sig = JSON.stringify([r.data.analysis, r.data.scenes]);
        if (signature.current !== null && signature.current !== sig) callback.current();
        signature.current = sig;
        if (!r.data.active) { setLive(false); return; }
      }
      const age = Date.now() - started;
      timer = setTimeout(tick, age > 120_000 ? 12_000 : age > 30_000 ? 6_000 : 3_000);
    };
    signature.current = null;
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [live, projectId]);
  const kick = useCallback(() => setLive(true), []);
  return { live, kick };
}
