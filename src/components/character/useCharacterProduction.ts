'use client';

import { visibleInterval } from '@/lib/client/visible-interval';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post, type CompItem, type Composition } from '@/components/composition/types';
import { invalidate } from '@/lib/client-cache';

export interface CharRow {
  key: string; assetId: number; screenId: number; sceneNumber: number | string; action: string;
  itemId?: number; item?: CompItem; /** the Scene Pack image the pick came from */ thumb: string | null; startError?: string; starting: boolean;
}
interface SelResponse { items: CompItem[]; imageGeneration: Composition['imageGeneration']; videoGeneration: Composition['videoGeneration']; selection: { character: Array<{ assetId: number; screenId: number; action: string; itemId?: number }> }; scenes: Array<{ screenId: number; sceneNumber: number }>; previews?: { assets: Record<number, string | null> } }

/**
 * The Character B-roll of a project on the Generation screen. Entering the screen only reads. The personalised image of a picked image starts when the
 * person presses its button (`startOne`: the item is created and its single paid image job is queued by the existing process, once per pick), and
 * everything else (approval, motion prompt, video, retries, the outcome-unknown confirmation) works as before.
 */
export function useCharacterProduction(projectId: string) {
  const base = `/api/v1/video-projects/${projectId}`;
  const [rows, setRows] = useState<CharRow[]>([]);
  const [comp, setComp] = useState<Composition | null>(null);
  const [enabled, setEnabled] = useState(false); const [loaded, setLoaded] = useState(false);
  const [startErrors, setStartErrors] = useState<Record<string, string>>({}); const [starting, setStarting] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState('');
  const startErrorsRef = useRef(startErrors); startErrorsRef.current = startErrors;

  const load = useCallback(async () => {
    // ONE narrow read (picks, scenes' words, the Character items and whether generation can run). The whole composition is not read here.
    const s = await api<SelResponse>(`${base}/broll-selection/character-overview`);
    if (!s.ok) { setLoaded(true); return null; }
    const comp2 = { items: s.data.items, imageGeneration: s.data.imageGeneration, videoGeneration: s.data.videoGeneration } as unknown as Composition; setComp(comp2); setEnabled(true);
    const no = new Map(s.data.scenes.map((x) => [x.screenId, x.sceneNumber]));
    const next: CharRow[] = s.data.selection.character.map((p) => ({
      key: `${p.assetId}-${p.screenId}`, assetId: p.assetId, screenId: p.screenId, sceneNumber: no.get(p.screenId) ?? '?', action: p.action, itemId: p.itemId,
      item: p.itemId !== undefined ? comp2.items.find((i) => i.id === p.itemId) : undefined, thumb: s.data.previews?.assets?.[p.assetId] ?? null,
      startError: startErrorsRef.current[`${p.assetId}-${p.screenId}`], starting: false,
    }));
    setRows(next); setLoaded(true);
    return { rows: next, comp: comp2 };
  }, [base]);

  const startOne = useCallback(async (r: Pick<CharRow, 'key' | 'assetId' | 'screenId'>) => {
    setStarting((p) => new Set(p).add(r.key));
    const res = await post(`${base}/broll-selection/character-start`, { assetId: r.assetId, screenId: r.screenId });
    setStarting((p) => { const n = new Set(p); n.delete(r.key); return n; });
    invalidate(`${base}/broll-selection`);
    if (!res.ok && res.data.code !== 'already_started') setStartErrors((p) => ({ ...p, [r.key]: res.data.error ?? 'Could not start this image.' }));
    else setStartErrors((p) => { const { [r.key]: _gone, ...rest } = p; void _gone; return rest; });
    await load();
  }, [base, load]);

  // Entering the screen only READS. Nothing is started until the person presses the button for that image.
  useEffect(() => { void load(); }, [load]);

  const active = rows.some((r) => starting.has(r.key) || r.item?.imageStatus === 'generating' || ['queued', 'submitting', 'processing'].includes(r.item?.clipStatus ?? ''));
  useEffect(() => { if (!active) return; return visibleInterval(() => load(), 4000); }, [active, load]);

  const run = useCallback(async (key: string, fn: () => Promise<{ ok: boolean; data: { error?: string } }>) => {
    setBusy(key); setError('');
    const r = await fn();
    if (!r.ok) setError(r.data.error ?? 'Something went wrong.');
    setBusy(null); await load();
    return r;
  }, [load]);

  const imageReadyNow = comp?.imageGeneration.ready ?? false; const videoReady = comp?.videoGeneration.ready ?? false;
  const rowsRef = useRef(rows); rowsRef.current = rows;
  /** Takes one pick off the project (its overlay too). Nothing is started or charged. */
  const removeOne = useCallback(async (r: Pick<CharRow, 'assetId' | 'screenId'>) => {
    setError('');
    const res = await post(`${base}/broll-selection/character-remove`, { assetId: r.assetId, screenId: r.screenId });
    invalidate(`${base}/broll-selection`);
    if (!res.ok) setError(res.data.error ?? 'Could not remove it.');
    await load();
    return res.ok;
  }, [base, load]);
  /** What "Generate all" would start: the images never started, and the videos whose image is approved and prompt written. */
  const pending = (list: CharRow[]) => ({
    images: imageReadyNow ? list.filter((x) => !x.item && !x.starting) : [],
    videos: videoReady ? list.filter((x) => x.item?.imageStatus === 'approved' && x.item.clipStatus === 'not_started' && !!x.item.motionPrompt?.trim()) : [],
  });
  const startAll = useCallback(async () => {
    setBusy('all'); setError('');
    const first = pending(rowsRef.current);
    for (const r of first.images) await startOne(r);
    const fresh = await load();
    for (const r of pending(fresh?.rows ?? rowsRef.current).videos) {
      const res = await post(`${base}/character-broll/${r.item!.id}/generate`, {});
      if (!res.ok) setError(res.data.error ?? 'Could not start a video.');
    }
    setBusy(null); await load();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, load, startOne, imageReadyNow, videoReady]);

  const withState = rows.map((r) => ({ ...r, starting: starting.has(r.key), startError: startErrors[r.key] }));
  const imageReady = comp?.imageGeneration.ready ?? false;
  return { base, enabled, loaded, rows: withState, comp, imageReady, videoReady, busy, error, setError, run, reload: load, startOne, removeOne, startAll, pending };
}
export type CharacterProduction = ReturnType<typeof useCharacterProduction>;
