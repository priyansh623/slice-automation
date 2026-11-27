import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { localFlowBaseUrl } from '../../lib/local-safety';
import type { ImageRequest, VideoGenerationProvider } from './interface';
import {
  AuthenticationError,
  ConfigurationError,
  OutputExpiredError,
  PermanentDownloadError,
  RateLimitError,
  SubmissionOutcomeUnknownError,
  TemporaryDownloadError,
  UnexpectedProviderError,
} from './errors';

const REFERENCE_UPLOAD_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const BASE_URL = localFlowBaseUrl() ?? 'https://api.useapi.net/v1/google-flow';

/** A call that never answers must not hold a worker slot for ever. */
const SUBMIT_TIMEOUT_MS = Number(process.env.FLOW_SUBMIT_TIMEOUT_MS) > 0 ? Number(process.env.FLOW_SUBMIT_TIMEOUT_MS) : 60_000;
const POLL_TIMEOUT_MS = Number(process.env.FLOW_POLL_TIMEOUT_MS) > 0 ? Number(process.env.FLOW_POLL_TIMEOUT_MS) : 30_000;
const withTimeout = (ms: number): { signal: AbortSignal; done: () => void } => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); return { signal: c.signal, done: () => clearTimeout(t) }; };

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.USEAPI_TOKEN}` };
}

const ENCODED_KEY = '"encodedVideo":"';
/**
 * Decodes the `encodedVideo` base64 field of a concatenation answer straight into a file, chunk by chunk, so the memory used is one network chunk,
 * not the whole body three times over (the text, the parsed JSON string and the decoded bytes). Returns the number of bytes written, or -1 when the
 * answer has no such field (the body is then returned in `rest` for an error message).
 */
export async function decodeEncodedVideoStream(body: ReadableStream<Uint8Array>, outputPath: string): Promise<{ bytes: number; rest: string }> {
  const reader = body.getReader();
  const out = fs.createWriteStream(outputPath);
  const write = (b: Buffer) => new Promise<void>((resolve, reject) => out.write(b, (e) => (e ? reject(e) : resolve())));
  let head = ''; let found = false; let done = false; let carry = ''; let bytes = 0;
  try {
    while (!done) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      let text = Buffer.from(value).toString('latin1');
      if (!found) {
        head += text;
        const at = head.indexOf(ENCODED_KEY);
        if (at === -1) { if (head.length > 4096) head = head.slice(-(ENCODED_KEY.length + 8)); if (head.length > 200_000) break; continue; }
        found = true; text = head.slice(at + ENCODED_KEY.length); head = '';
      }
      const end = text.indexOf('"');
      if (end !== -1) { text = text.slice(0, end); done = true; }
      carry += text.replace(/\\\//g, '/').replace(/[\r\n]/g, '');
      const usable = carry.length - (carry.length % 4);
      if (usable > 0) { const b = Buffer.from(carry.slice(0, usable), 'base64'); bytes += b.length; await write(b); carry = carry.slice(usable); }
    }
    // The closing quote never arrived: the answer was cut off. A shortened video must never be taken for the finished one.
    if (found && !done) throw new Error('The joined video arrived incomplete.');
    if (found && carry.length > 0) { const b = Buffer.from(carry, 'base64'); bytes += b.length; await write(b); }
  } finally {
    await new Promise<void>((resolve) => out.end(() => resolve()));
    reader.cancel().catch(() => {});
  }
  return { bytes: found ? bytes : -1, rest: found ? '' : head.slice(0, 500) };
}

export class UseapiGoogleFlowProvider implements VideoGenerationProvider {
  async upscaleVideo(params: { mediaGenerationId: string; resolution: '1080p' | '720p'; correlationId: string }): Promise<{ jobId: string }> {
    const t = withTimeout(SUBMIT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/videos/upscale`, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaGenerationId: params.mediaGenerationId, resolution: params.resolution, async: true, replyRef: params.correlationId }), signal: t.signal });
    } catch (e) {
      throw new SubmissionOutcomeUnknownError(`No answer from the video provider for the upscale (${(e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message}). It may have been accepted.`);
    } finally { t.done(); }
    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (res.status === 596) throw new RateLimitError('Google Flow session error (596)', 60_000);
    if (res.status === 503) throw new RateLimitError('Google Flow is temporarily unavailable (503)', 10_000);
    if (res.status === 429) {
      const header = parseInt(res.headers.get('retry-after') ?? '', 10);
      throw new RateLimitError(`Google Flow is rate-limited (429): ${(await res.text().catch(() => '')).slice(0, 200)}`, (Number.isFinite(header) && header > 0 ? header : 30) * 1000);
    }
    if (!res.ok) throw new UnexpectedProviderError(`Upscale rejected: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`, res.status);
    const json = (await res.json()) as Record<string, unknown>;
    const jobId = (json.jobid ?? json.jobId) as string | undefined;     // documented: `jobid` for an async 201, `jobId` for a synchronous 200
    if (!jobId) throw new UnexpectedProviderError(`upscaleVideo: no job id in response: ${JSON.stringify(json).slice(0, 200)}`, res.status);
    return { jobId };
  }

  async concatenateVideos(params: { mediaGenerationIds: string[]; outputPath: string; trims?: Array<{ trimStartMs: number; trimEndMs: number } | undefined> }): Promise<{ bytes: number }> {
    if (params.mediaGenerationIds.length < 2 || params.mediaGenerationIds.length > 10) throw new UnexpectedProviderError(`Concatenation takes 2-10 clips (got ${params.mediaGenerationIds.length})`, 400);
    const t = withTimeout(4 * 60_000);            // documented: answers within about a minute, 408 after 3 minutes
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/videos/concatenate`, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ media: params.mediaGenerationIds.map((id, i) => {
        const trim = params.trims?.[i];   // documented: trimStart / trimEnd in seconds
        return { mediaGenerationId: id, ...(trim?.trimStartMs ? { trimStart: trim.trimStartMs / 1000 } : {}), ...(trim?.trimEndMs ? { trimEnd: trim.trimEndMs / 1000 } : {}) };
      }) }), signal: t.signal });
    } catch (e) { throw new UnexpectedProviderError(`Concatenation did not answer: ${(e as Error).message}`, 0); } finally { t.done(); }
    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (!res.ok || !res.body) throw new UnexpectedProviderError(`Concatenation failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`, res.status);
    const { bytes, rest } = await decodeEncodedVideoStream(res.body, params.outputPath);
    if (bytes <= 0) throw new UnexpectedProviderError(`Concatenation answered without video data. ${rest}`, res.status);
    return { bytes };
  }

  async uploadReferenceImage(params: {
    imagePath: string;
    contentType: string;
    email: string;
  }): Promise<{ mediaGenerationId: string }> {
    const fileBuffer = fs.readFileSync(params.imagePath);
    const filename = path.basename(params.imagePath);

    const url = `${BASE_URL}/assets/${encodeURIComponent(params.email)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': params.contentType },
      body: fileBuffer,
      signal: AbortSignal.timeout(REFERENCE_UPLOAD_TIMEOUT_MS),
    });

    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (res.status === 596) throw new ConfigurationError('Google Flow not configured or Google session expired');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UnexpectedProviderError(`Upload failed: ${res.status} ${text}`, res.status);
    }

    const json = (await res.json()) as Record<string, unknown>;
    // mediaGenerationId is a nested object: { mediaGenerationId: "user:...-image:..." }
    const mid = json.mediaGenerationId as Record<string, string> | string | undefined;
    const mediaGenerationId = typeof mid === 'object' && mid !== null ? mid.mediaGenerationId : (mid ?? json.id as string | undefined);
    if (!mediaGenerationId) throw new UnexpectedProviderError(`uploadReferenceImage: no media id in response: ${JSON.stringify(json)}`, res.status);
    return { mediaGenerationId };
  }

  /** One image from two reference images. Returns where to fetch it (the link is valid for a few hours). */
  async generateImage(request: ImageRequest): Promise<{ url: string; mediaGenerationId: string }> {
    const t = withTimeout(4 * 60_000);
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/images`, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal: t.signal });
    } catch (e) {
      throw new SubmissionOutcomeUnknownError(`No answer from the image provider (${(e as Error).message}). The request may have been accepted.`);
    } finally { t.done(); }
    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (res.status === 429 || res.status === 503 || res.status === 596) {
      const header = parseInt(res.headers.get('retry-after') ?? '', 10);
      throw new RateLimitError(`The image provider is not taking requests (${res.status})`, (Number.isFinite(header) && header > 0 ? header : 30) * 1000);
    }
    if (!res.ok) throw new UnexpectedProviderError(`Image request rejected: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`, res.status);
    const json = (await res.json()) as { media?: Array<{ image?: { generatedImage?: { fifeUrl?: string; mediaGenerationId?: string } } }> };
    const image = json.media?.[0]?.image?.generatedImage;
    if (!image?.mediaGenerationId) throw new UnexpectedProviderError('The image answer has no image.', res.status);
    let url = image.fifeUrl;
    if (!url) {                                        // documented: the link can be empty; it is then read from /assets/{id}
      const a = await fetch(`${BASE_URL}/assets/${encodeURIComponent(image.mediaGenerationId)}`, { headers: authHeaders() });
      url = a.ok ? ((await a.json()) as { url?: string }).url : undefined;
    }
    if (!url) throw new UnexpectedProviderError('The image was made but has no link.', res.status);
    return { url, mediaGenerationId: image.mediaGenerationId };
  }

  async submitGeneration(params: {
    prompt: string;
    model: string;
    referenceImageMediaId: string;
    duration: number;
    aspectRatio: string;
    seed?: number;
    correlationId: string;
    resolution?: string;
  }): Promise<{ jobId: string; videoUrl?: string; mediaGenerationId?: string }> {
    const body: Record<string, unknown> = {
      prompt: params.prompt,
      model: params.model,
      referenceImage_1: params.referenceImageMediaId,
      duration: params.duration,
      aspectRatio: params.aspectRatio,
      // async: the answer is a job id at once (documented: 201 with `jobid`), never a request held open for the whole generation.
      async: true,
      // replyRef is the one correlation value the API offers (no idempotency key exists); it is stored with the generation.
      replyRef: params.correlationId,
    };
    if (params.resolution) body.resolution = params.resolution;
    if (params.seed !== undefined) body.seed = params.seed;

    const t = withTimeout(SUBMIT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/videos`, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: t.signal });
    } catch (e) {
      // No answer at all: the request may have been accepted and a paid job started. Never retried automatically.
      throw new SubmissionOutcomeUnknownError(`No answer from the video provider (${(e as Error).name === 'AbortError' ? `timed out after ${SUBMIT_TIMEOUT_MS / 1000} s` : (e as Error).message}). The request may have been accepted.`);
    } finally { t.done(); }

    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (res.status === 596) throw new ConfigurationError('Google Flow not configured or Google session expired');
    if (res.status === 429) {
      const header = parseInt(res.headers.get('retry-after') ?? '', 10);
      const text = await res.text().catch(() => '');
      // Retry-After is the documented cooldown (seconds); 30 s only when the answer did not say.
      throw new RateLimitError(`All Google Flow accounts busy (429): ${text}`, (Number.isFinite(header) && header > 0 ? header : 30) * 1000);
    }
    if (res.status === 503 || res.status === 596) {
      // Documented transient outages (Google side / session): nothing was accepted, so this is safe to try again later.
      throw new RateLimitError(`Google Flow is temporarily unavailable (${res.status})`, (res.status === 503 ? 10 : 60) * 1000);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UnexpectedProviderError(`Submit failed: ${res.status} ${text}`, res.status);
    }

    const json = (await res.json()) as Record<string, unknown>;
    const jobId = (json.jobId ?? json.jobid ?? json.job_id ?? json.id ?? json.videoId) as string | undefined;
    if (!jobId) throw new UnexpectedProviderError(`submitGeneration: no job id in response: ${JSON.stringify(json)}`, res.status);

    // This API often returns a completed video synchronously — extract it if present
    type MediaItem = { videoUrl?: string; mediaGenerationId?: string; mediaMetadata?: { mediaStatus?: { mediaGenerationStatus?: string } } };
    const firstMedia = ((json.media as MediaItem[] | undefined) ?? [])[0];
    const immediateVideoUrl = firstMedia?.videoUrl as string | undefined;
    const immediateMediaId = firstMedia?.mediaGenerationId as string | undefined;
    const isImmediate = firstMedia?.mediaMetadata?.mediaStatus?.mediaGenerationStatus === 'MEDIA_GENERATION_STATUS_SUCCESSFUL';

    // Return video + mediaGenerationId when either the status flag confirms success
    // or when both a URL and a mediaGenerationId are present (some responses omit the status field).
    const hasImmediateVideo = isImmediate || (!!immediateVideoUrl && !!immediateMediaId);
    return { jobId, videoUrl: hasImmediateVideo ? immediateVideoUrl : undefined, mediaGenerationId: hasImmediateVideo ? immediateMediaId : undefined };
  }

  async pollJob(jobId: string): Promise<{
    status: 'created' | 'started' | 'completed' | 'failed';
    videoUrl?: string;
    outputMediaGenerationId?: string;
    remainingCredits?: number;
    errorMessage?: string;
    errorCode?: string;
    retryAfterMs?: number;
  }> {
    const t = withTimeout(POLL_TIMEOUT_MS);
    let res: Response;
    try { res = await fetch(`${BASE_URL}/jobs/${encodeURIComponent(jobId)}`, { headers: authHeaders(), signal: t.signal }); }
    catch (e) { throw new TemporaryDownloadError(`Status check did not answer (${(e as Error).message})`, 15_000); }
    finally { t.done(); }

    if (res.status === 401) throw new AuthenticationError('USEAPI_TOKEN invalid or expired');
    if (res.status === 596) throw new ConfigurationError('Google Flow not configured');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UnexpectedProviderError(`Poll failed: ${res.status} ${text}`, res.status);
    }

    const json = (await res.json()) as Record<string, unknown>;

    // API returns media[] array; status is derived from mediaGenerationStatus
    type MediaItem = { videoUrl?: string; thumbnailUrl?: string; mediaGenerationId?: string; mediaMetadata?: { mediaStatus?: { mediaGenerationStatus?: string } }; url?: string };
    // A finished async job keeps its media under `response` (documented); a synchronous answer has it at the top level. Both are read.
    const inner = (json.response && typeof json.response === 'object' ? (json.response as Record<string, unknown>) : null);
    const media = (inner?.media ?? json.media ?? json.videos) as MediaItem[] | undefined;
    const firstMedia = media?.[0];

    // Derive status: explicit json.status, or from mediaGenerationStatus
    const rawStatus = json.status as string | undefined;
    const genStatus = firstMedia?.mediaMetadata?.mediaStatus?.mediaGenerationStatus ?? '';
    let status: 'created' | 'started' | 'completed' | 'failed';
    if (rawStatus === 'completed' || genStatus === 'MEDIA_GENERATION_STATUS_SUCCESSFUL') {
      status = 'completed';
    } else if (rawStatus === 'failed' || genStatus === 'MEDIA_GENERATION_STATUS_FAILED') {
      status = 'failed';
    } else if (rawStatus === 'started') {
      status = 'started';
    } else {
      status = 'created';
    }

    const videoUrl = firstMedia?.videoUrl ?? firstMedia?.url;
    const outputMediaGenerationId = firstMedia?.mediaGenerationId;

    return {
      status,
      videoUrl,
      outputMediaGenerationId,
      remainingCredits: (inner?.remainingCredits ?? json.remainingCredits) as number | undefined,
      errorMessage: (json.errorMessage ?? (Array.isArray(inner?.failureReasons) ? (inner!.failureReasons as unknown[]).join(', ') : undefined) ?? json.error) as string | undefined,
      errorCode: json.errorCode as string | undefined,
    };
  }

  async downloadVideo(params: {
    jobId: string;
    signedUrl: string | null;
    outputMediaGenerationId: string | null;
    jobCompletedAt: number;
  }): Promise<{ tempPath: string; contentType: string }> {
    const url = params.signedUrl;
    if (!url) throw new OutputExpiredError('No video URL available for download');

    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });

    if (res.status === 401) throw new AuthenticationError('Download URL auth failed');
    if (res.status === 403 || res.status === 404) {
      throw new PermanentDownloadError(`Video no longer accessible: ${res.status}`);
    }
    if (res.status === 429 || res.status === 503) {
      const retryAfter = parseInt(res.headers.get('retry-after') ?? '30', 10) * 1000;
      throw new TemporaryDownloadError(`Rate limited: ${res.status}`, retryAfter);
    }
    if (!res.ok) {
      throw new UnexpectedProviderError(`Download failed: ${res.status}`, res.status);
    }

    const contentType = res.headers.get('content-type') ?? 'video/mp4';
    const ext = contentType.includes('webm') ? 'webm' : 'mp4';

    const storageDir = process.env.STORAGE_DIR ?? './storage';
    fs.mkdirSync(storageDir, { recursive: true });
    const tempName = `${params.jobId}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const tempPath = path.join(storageDir, tempName);

    // Streamed to disk, so several downloads at once do not each hold a whole video in the worker's memory.
    if (!res.body) throw new UnexpectedProviderError('Download failed: empty answer', res.status);
    try {
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(tempPath));
    } catch (err) {
      fs.rmSync(tempPath, { force: true });
      throw err;
    }

    return { tempPath, contentType };
  }
}

export const useapiProvider: VideoGenerationProvider = new UseapiGoogleFlowProvider();
