/**
 * Identity replacer backed by UseAPI Google Flow nano-banana-pro.
 * Flow:
 *  1. Upload template image to /v1/google-flow/assets/:email → templateMediaId
 *  2. Upload identity image → identityMediaId
 *  3. POST /v1/google-flow/images with nano-banana-pro + both references → async jobId
 *  4. Poll /v1/google-flow/jobs/:jobId until completed
 *  5. Fetch the result image URL and return the bytes
 */
import type { IdentityReplacer } from './identity';

const BASE_URL = 'https://api.useapi.net/v1/google-flow';
const POLL_INTERVAL_MS = 5_000;
const TIMEOUT_MS = 5 * 60_000;

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${process.env.USEAPI_TOKEN}` };
}

async function uploadImage(imageBytes: Buffer, contentType: string, email: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/assets/${encodeURIComponent(email)}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': contentType },
    body: imageBytes as unknown as BodyInit,
  });
  if (!res.ok) throw new Error(`UseAPI upload failed: ${res.status} ${await res.text().catch(() => '')}`);
  const json = (await res.json()) as Record<string, unknown>;
  const mid = json.mediaGenerationId as Record<string, string> | string | undefined;
  const id = typeof mid === 'object' && mid !== null ? mid.mediaGenerationId : (mid ?? json.id as string | undefined);
  if (!id) throw new Error(`UseAPI upload: no mediaGenerationId in response: ${JSON.stringify(json)}`);
  return id;
}

async function submitImageJob(templateMediaId: string, identityMediaId: string, correlationId: string): Promise<string> {
  const body = {
    model: 'nano-banana-pro',
    aspectRatio: '9:16',
    count: 1,
    reference_1: templateMediaId,
    reference_2: identityMediaId,
    prompt: 'Replace the face of the person in image 1 with the face of the person in image 2. Keep everything else in image 1 exactly as it is: pose, clothing, setting, framing, lighting and action.',
    replyRef: correlationId,
    async: true,
  };
  const res = await fetch(`${BASE_URL}/images`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`UseAPI images submit failed: ${res.status} ${await res.text().catch(() => '')}`);
  const json = (await res.json()) as Record<string, unknown>;
  const jobId = (json.jobid ?? json.jobId ?? json.job_id) as string | undefined;
  if (!jobId) throw new Error(`UseAPI images: no jobId in response: ${JSON.stringify(json)}`);
  return jobId;
}

async function pollForImageUrl(jobId: string): Promise<string> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const res = await fetch(`${BASE_URL}/jobs/${encodeURIComponent(jobId)}`, { headers: authHeaders() });
    if (!res.ok) continue;
    const json = (await res.json()) as Record<string, unknown>;
    const rawStatus = json.status as string | undefined;
    type MediaItem = { url?: string; imageUrl?: string; thumbnailUrl?: string; mediaMetadata?: { mediaStatus?: { mediaGenerationStatus?: string } } };
    const inner = json.response && typeof json.response === 'object' ? (json.response as Record<string, unknown>) : null;
    const media = (inner?.media ?? json.media ?? json.images) as MediaItem[] | undefined;
    const first = media?.[0];
    const genStatus = first?.mediaMetadata?.mediaStatus?.mediaGenerationStatus ?? '';
    if (rawStatus === 'failed' || genStatus === 'MEDIA_GENERATION_STATUS_FAILED') {
      throw new Error(`UseAPI image job ${jobId} failed: ${(json.errorMessage ?? json.error ?? 'no details') as string}`);
    }
    if (rawStatus === 'completed' || genStatus === 'MEDIA_GENERATION_STATUS_SUCCESSFUL') {
      const url = first?.url ?? first?.imageUrl ?? first?.thumbnailUrl;
      if (!url) throw new Error(`UseAPI image job ${jobId} completed but no image URL in response: ${JSON.stringify(json)}`);
      return url;
    }
  }
  throw new Error(`UseAPI image job ${jobId} did not complete within ${TIMEOUT_MS / 1000}s`);
}

export class UseapiNanoBananaProReplacer implements IdentityReplacer {
  readonly name = 'useapi-nano-banana-pro';

  async replace(input: { template: Buffer; identity: Buffer; correlationId: string }): Promise<{ image: Buffer; contentType: string }> {
    const email = process.env.GOOGLE_FLOW_EMAIL;
    if (!email) throw new Error('GOOGLE_FLOW_EMAIL env var is not set');

    const [templateMediaId, identityMediaId] = await Promise.all([
      uploadImage(input.template, 'image/png', email),
      uploadImage(input.identity, 'image/jpeg', email),
    ]);

    const jobId = await submitImageJob(templateMediaId, identityMediaId, input.correlationId);
    const imageUrl = await pollForImageUrl(jobId);

    const res = await fetch(imageUrl);
    if (!res.ok) throw new Error(`Failed to download result image: ${res.status}`);
    const image = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') ?? 'image/jpeg';
    return { image, contentType };
  }
}
