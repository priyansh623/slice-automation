/** The phases of a scene video generation (video_generations.status). Plain constants: safe to import from the browser and the server. */
export const ACTIVE_STATUSES = ['queued', 'submitting', 'submit_unknown', 'pending', 'processing', 'downloading'] as const;
/** At the provider (or being handed to it): counts against the in-flight ceiling. */
export const PROVIDER_STATUSES = ['submitting', 'pending', 'processing'] as const;
export const isActiveStatus = (s: string | null | undefined): boolean => !!s && (ACTIVE_STATUSES as readonly string[]).includes(s);
/** Phases that show as "generating" on a scene (the video is on its way); 'queued' shows as waiting. */
export const isGeneratingStatus = (s: string | null | undefined): boolean => s === 'submitting' || s === 'pending' || s === 'processing' || s === 'downloading';
