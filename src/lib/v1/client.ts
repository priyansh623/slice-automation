/** Every request the V1 screens make, in one place, so each screen action can be checked against its endpoint. */
import type { V1State } from '@/services/v1-view';
import type { ProgressTask, Notice } from '@/services/progress';

export type { V1State, ProgressTask, Notice };
export interface Progress { active: boolean; tasks: ProgressTask[]; notices?: Notice[] }
export class ApiError extends Error { constructor(message: string, public readonly status: number, public readonly code?: string) { super(message); } }

async function call<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(url, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}), ...(method === 'GET' ? { signal: AbortSignal.timeout(30_000) } : {}) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status})`, res.status, data.code);
  return data as T;
}

const p = (id: string | number) => `/api/v1/video-projects/${id}`;
const scene = (id: string | number, n: number) => `${p(id)}/screens/${n}`;

export interface Take { generationId: number; durationSeconds: number | null; status: string; mediaUrl: string | null; prompt: string | null; promptVersion: number | null; error: string | null; dialogueCheck?: { verdict: string; issues: string[] } | null }
export interface Overlay { id: number; kind: 'generic' | 'character'; title: string; anchorScreenId: number; startOffsetMs: number; durationMs: number; sourceStartMs: number; status: string; errorMessage: string | null }
export interface Composition { scenes: Array<{ screenId: number; sceneNumber: number; durationMs: number; startMs: number; clipUrl: string | null }>; overlays: Array<Overlay & { startMs: number | null; endMs: number | null; assetUrl: string | null }>; totalMs: number }
export interface PendingChange { screenId: number; sceneNumber: number; promptVersionId: number; promptVersion: number; durationSeconds: number }
export interface LibraryCategory { id: number; name: string; parentId: number | null; count: number }
export interface Category { id: number; name: string; children: Category[] }
export interface LibraryClip { id: number; title: string; signedUrl: string | null; durationSeconds: number | null; note?: string }
export interface Recommendation { id: number; sceneId: number; kind: string; status: string; note: string | null; selectedTakeId: number | null; startMs: number; durationMs: number; reason: string | null; images: Array<{ id: number; thumbUrl: string | null }>; takes: Array<{ id: number; number: number; status: string; durationSeconds: number }> }

export const api = {
  state: (id: string) => call<V1State>(`${p(id)}/v1`),
  progress: (id: string) => call<Progress>(`${p(id)}/progress`),
  retryTask: (id: string, key: string) => call(`${p(id)}/v1`, 'POST', { retryTask: key }),
  createProject: (body: { name: string; originalScript: string; baseImagePath: string; creatorDescription?: string; skillVersion?: string }) => call<{ id: number }>('/api/v1/video-projects', 'POST', { ...body, workflow: 'v1' }),
  skillNames: () => call<{ skills: Array<{ key: string; name: string; isDefault: boolean }> }>('/api/v1/skills?names=1'),
  characterImage: (id: string) => call<{ url: string | null }>(`${p(id)}/v1?image=1`),
  pending: (id: string) => call<{ changes: PendingChange[] }>(`${p(id)}/pending`),
  stage: (id: string, screenId: number, durationSeconds: number) => call<{ changes: PendingChange[] }>(`${p(id)}/pending`, 'POST', { stage: { screenId, durationSeconds } }),
  unstage: (id: string, screenId: number) => call<{ changes: PendingChange[] }>(`${p(id)}/pending`, 'POST', { remove: screenId }),
  approvePending: (id: string, approve: PendingChange[]) => call<{ queued: number[] }>(`${p(id)}/pending`, 'POST', { approve }),
  markRead: (ids: number[]) => call('/api/v1/notifications', 'POST', { ids }),


  takes: (id: string, n: number) => call<{ candidates: Take[] }>(`${scene(id, n)}/candidates`),
  takeUrl: (id: string, n: number, generationId: number) => call<{ signedUrl: string }>(`${scene(id, n)}/video?generationId=${generationId}`),
  savePrompt: (id: string, n: number, promptText: string) => call(`${scene(id, n)}/prompt`, 'PUT', { promptText }),
  generate: (id: string, n: number, promptVersionId: number, durationOverride: number) => call(`${scene(id, n)}/generate`, 'POST', { promptVersionId, durationOverride }),
  retryTake: (id: string, generationId: number, confirmDuplicate: boolean) => call(`${p(id)}/generations/${generationId}/retry`, 'POST', { confirmDuplicate }),
  approveTake: (id: string, n: number, generationId: number) => call(`${scene(id, n)}/approve`, 'POST', { generationId }),
  selectTake: (id: string, n: number, generationId: number) => call(`${scene(id, n)}/select`, 'POST', { generationId }),
  updateScene: (id: string, n: number, screenId: number, patch: { dialogue?: string; durationSeconds?: number }) => call(`${scene(id, n)}`, 'PATCH', { screenId, ...patch }),
  deleteScene: (id: string, n: number, screenId: number) => call(`${scene(id, n)}?screenId=${screenId}`, 'DELETE'),
  addScene: (id: string, dialogue: string, afterScreenId: number | null, requestId: string) => call(`${p(id)}/screens?skipPrompt=1`, 'POST', { dialogue, afterScreenId, requestId }),

  applyChanges: (id: string) => call<{ compilationId: number | null; created: boolean; waiting?: boolean; waitingForScenes?: number[] }>(`${p(id)}/apply-changes`, 'POST'),
  videoUrl: (id: string, cid: number) => call<{ signedUrl: string }>(`${p(id)}/compilations/${cid}/video`),
  approveVideo: (id: string, cid: number) => call<{ exportId: number; status: string }>(`${p(id)}/compilations/${cid}/approve`, 'POST'),
  scenesHref: (id: string) => `${p(id)}/scenes-download`,
  downloadHref: (id: string, cid: number) => `${p(id)}/compilations/${cid}/download`,

  composition: (id: string) => call<Composition>(`${p(id)}/composition`),
  library: (id: string, screenId: number, q: string, page: number, categoryId?: number | null) => call<{ clips: LibraryClip[]; hasMore: boolean; categories?: LibraryCategory[] }>(`${p(id)}/broll-library?screenId=${screenId}&page=${page}&q=${encodeURIComponent(q)}${categoryId ? `&categoryId=${categoryId}` : ''}`),
  characterLibrary: (id: string, page: number, packId?: number | null) => call<{ assets: Array<{ id: number; name?: string; originalFilename?: string; thumbUrl?: string | null }>; hasMore: boolean; packs?: Array<{ id: number; name: string; count: number }> }>(`${p(id)}/character-library?page=${page}${packId ? `&packId=${packId}` : ''}`),
  categories: () => call<Category[]>('/api/v1/broll/categories'),
  swapOverlays: (id: string, a: { overlayId: number; brollClipId: number }, b: { overlayId: number; brollClipId: number }) => call(`${p(id)}/overlays/swap`, 'POST', { a, b }),
  addOverlay: (id: string, brollClipId: number, anchorScreenId: number, startOffsetMs: number, durationMs: number) => call(`${p(id)}/overlays`, 'POST', { brollClipId, anchorScreenId, startOffsetMs, durationMs }),
  editOverlay: (id: string, oid: number, patch: Record<string, number>) => call(`${p(id)}/overlays/${oid}`, 'PATCH', patch),
  removeAllBroll: (id: string) => call<{ removed: number }>(`${p(id)}/overlays`, 'DELETE'),
  removeOverlay: (id: string, oid: number) => call(`${p(id)}/overlays/${oid}`, 'DELETE'),
  recommendations: (id: string) => call<{ recommendations: Recommendation[] }>(`${p(id)}/broll-takes`),
  characterTakeUrl: (id: string, takeId: number) => call<{ url: string }>(`${p(id)}/broll-takes?take=${takeId}`),
  chooseCharacterTake: (id: string, takeId: number) => call(`${p(id)}/broll-takes`, 'POST', { select: takeId }),
  moreCharacterTakes: (id: string, recommendationId: number) => call(`${p(id)}/broll-takes`, 'POST', { more: recommendationId }),
  addCharacterBroll: (id: string, create: { sceneNumber: number; assetId: number; startMs: number; durationMs: number; takes?: number }) => call<{ status: string }>(`${p(id)}/broll-takes`, 'POST', { create }),
};

/** Which screen a project belongs on right now. */
export function screenFor(s: V1State): 'scene1' | 'progress' {
  if (!s.scenes[0]?.approvedGenerationId) return 'scene1';
  return 'progress';
}

/** Uploads a character image or a B-roll video straight to storage. Two requests, kept outside `api`, whose entries make exactly one. */
export async function uploadImage(file: File): Promise<string> {
  const init = await call<{ signedUploadUrl: string; path: string }>(`/api/v1/uploads/init?contentType=${encodeURIComponent(file.type)}`);
  await put(init.signedUploadUrl, file);
  return init.path;
}
/** The library only lists clips that have a category, so one is saved with the upload. The checksum lets the server verify the stored file. */
export async function uploadBroll(file: File, categoryId: number): Promise<LibraryClip> {
  const title = file.name.replace(/\.[^.]+$/, '');
  // A picture is uploaded like the character image and turned into a short clip by the server.
  if (file.type.startsWith('image/')) return call<LibraryClip>('/api/v1/broll/upload/image', 'POST', { path: await uploadImage(file), title, categoryId });
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const init = await call<{ uploadUrl: string; headers?: Record<string, string>; storagePath: string }>('/api/v1/broll/upload/init', 'POST', { contentType: file.type, fileSize: file.size, fileName: file.name });
  await put(init.uploadUrl, file, init.headers);
  return call<LibraryClip>('/api/v1/broll/upload/complete', 'POST', { title: file.name.replace(/\.[^.]+$/, ''), storagePath: init.storagePath, categoryIds: [categoryId], sha256 });
}
async function put(url: string, file: File, headers?: Record<string, string>) {
  const res = await fetch(url, { method: 'PUT', headers: headers ?? { 'Content-Type': file.type }, body: file });
  if (!res.ok) throw new ApiError(`Upload failed (${res.status})`, res.status);
}
