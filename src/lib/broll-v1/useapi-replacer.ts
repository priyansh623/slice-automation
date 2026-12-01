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

async function fetchJobResult(jobId: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/jobs/${encodeURIComponent(jobId)}`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`UseAPI job fetch failed: ${res.status} ${await res.text().catch(() => '')}`);
  const json = (await res.json()) as Record<string, unknown>;
  type GeneratedImage = { url?: string; imageUrl?: string; gcsUri?: string; fifeUrl?: string; mediaGenerationId?: string };
  type MediaItem = { url?: string; imageUrl?: string; thumbnailUrl?: string; image?: { generatedImage?: GeneratedImage } };
  const inner = json.response && typeof json.response === 'object' ? (json.response as Record<string, unknown>) : null;
  const media = (inner?.media ?? json.media) as MediaItem[] | undefined;
  const first = media?.[0];
  const generated = first?.image?.generatedImage;
  const url = generated?.url ?? generated?.imageUrl ?? generated?.gcsUri ?? generated?.fifeUrl
    ?? first?.url ?? first?.imageUrl ?? first?.thumbnailUrl
    ?? (json.url as string | undefined);
  if (!url) throw new Error(`UseAPI job: no URL for job ${jobId}: ${JSON.stringify(json).slice(0, 500)}`);
  return url;
}

// The /images endpoint is synchronous — it blocks until done and returns the image directly.
async function submitImageJobSync(templateMediaId: string, identityMediaId: string, correlationId: string): Promise<string> {
  const body = {
    model: 'nano-banana-pro',
    aspectRatio: '9:16',
    count: 1,
    reference_1: templateMediaId,
    reference_2: identityMediaId,
    prompt: 'Replace the face of the person in image 1 with the face of the person in image 2. Keep everything else in image 1 exactly as it is: pose, clothing, setting, framing, lighting and action.',
    replyRef: correlationId,
  };
  const res = await fetch(`${BASE_URL}/images`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`UseAPI images submit failed: ${res.status} ${await res.text().catch(() => '')}`);
  const json = (await res.json()) as Record<string, unknown>;
  type GeneratedImage = { url?: string; imageUrl?: string; gcsUri?: string; fifeUrl?: string; mediaGenerationId?: string };
  type MediaItem = { url?: string; imageUrl?: string; thumbnailUrl?: string; image?: { generatedImage?: GeneratedImage } };
  const inner = json.response && typeof json.response === 'object' ? (json.response as Record<string, unknown>) : null;
  const media = (inner?.media ?? json.media ?? json.images) as MediaItem[] | undefined;
  const first = media?.[0];
  // The images endpoint returns the image under media[0].image.generatedImage, not media[0].url
  const generated = first?.image?.generatedImage;
  const url = generated?.url ?? generated?.imageUrl ?? generated?.gcsUri ?? generated?.fifeUrl
    ?? first?.url ?? first?.imageUrl ?? first?.thumbnailUrl
    ?? (json.url as string | undefined);
  if (!url) {
    // Try fetching via jobId from jobs endpoint (assets GET returns 405)
    const jobId = json.jobId as string | undefined;
    if (jobId) return await fetchJobResult(jobId);
    throw new Error(`UseAPI images: no image URL in response (generated=${JSON.stringify(generated)}, jobId=${String(json.jobId)}): ${JSON.stringify(json).slice(0, 600)}`);
  }
  return url;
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

    const imageUrl = await submitImageJobSync(templateMediaId, identityMediaId, input.correlationId);

    const res = await fetch(imageUrl);
    if (!res.ok) throw new Error(`Failed to download result image: ${res.status}`);
    const image = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') ?? 'image/jpeg';
    return { image, contentType };
  }
}
