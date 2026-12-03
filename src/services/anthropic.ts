import Anthropic from '@anthropic-ai/sdk';
import type { MessageParam } from '@anthropic-ai/sdk/resources/messages';
import { getStorage, toLogicalBucket } from '@/lib/object-store';
import { db } from '@/db';
import { claudeConversations } from '@/db/schema.pg';
import { and, eq, isNull } from 'drizzle-orm';
import { recordClaude } from '@/services/claude-usage';
import {
  hydrateConversationImages,
  makeImageRef,
  validateImageRef,
  type ImageRefBlock,
} from '@/lib/conversation-images';

const MODEL = () => process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5';

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!_client) {
    _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return _client;
}

const SUPPORTED_IMAGE_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
} as const;

type SupportedMimeType = (typeof SUPPORTED_IMAGE_TYPES)[keyof typeof SUPPORTED_IMAGE_TYPES];

export interface EncodedImage {
  base64: string;
  mimeType: SupportedMimeType;
  /** Where the file lives in object storage. Conversations store this instead of the base64 data. */
  ref?: ImageRefBlock;
}

const uploadsBucket = () => process.env.SUPABASE_BUCKET_UPLOADS || 'uploads';

// Module-level image cache for the worker process (runs as a persistent Render process, not
// Vercel serverless — instances are not shared and won't survive a restart, but within a single
// worker process this avoids re-downloading the same base image for every single-screen call).
const IMAGE_CACHE_MAX = 100;
const _imageCache = new Map<string, EncodedImage>();

/**
 * Downloads a file from Supabase Storage and encodes it as base64 for Claude.
 * storagePath: the path stored in the DB, e.g. "uploads/my-image.jpg"
 * bucket: the Supabase Storage bucket name
 */
export async function encodeImageFromStorage(storagePath: string, bucket: string): Promise<EncodedImage> {
  const cacheKey = `${bucket}:${storagePath}`;
  const cached = _imageCache.get(cacheKey);
  if (cached) return cached;

  // `bucket` is the logical bucket name; the storage layer finds the provider holding the file.
  let bytes: Buffer;
  try {
    bytes = await getStorage().download(toLogicalBucket(bucket), storagePath);
  } catch (err) {
    throw new Error(`Failed to download ${storagePath} from bucket ${bucket}: ${(err as Error).message}`);
  }

  const ext = storagePath.split('.').pop()?.toLowerCase() ?? '';
  const mimeType = SUPPORTED_IMAGE_TYPES[ext as keyof typeof SUPPORTED_IMAGE_TYPES] ?? 'image/jpeg';

  // Claude's API limit is 10 MB of base64-encoded image data. base64 is ~4/3 the raw size,
  // so compress/resize when the raw bytes exceed ~7.5 MB to stay safely under the limit.
  const CLAUDE_MAX_RAW_BYTES = 7.5 * 1024 * 1024;
  let finalBytes = bytes;
  let finalMimeType: SupportedMimeType = mimeType;
  if (bytes.length > CLAUDE_MAX_RAW_BYTES) {
    try {
      const sharp = (await import('sharp')).default;
      finalBytes = await sharp(bytes)
        .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
      finalMimeType = 'image/jpeg';
      console.log(`[anthropic] compressed image ${storagePath}: ${bytes.length} -> ${finalBytes.length} bytes`);
    } catch (err) {
      console.warn(`[anthropic] could not compress image ${storagePath}, using original:`, (err as Error).message);
      finalBytes = bytes;
    }
  }

  const base64 = finalBytes.toString('base64');
  const result: EncodedImage = { base64, mimeType: finalMimeType, ref: makeImageRef(bucket, storagePath, mimeType) };
  if (_imageCache.size >= IMAGE_CACHE_MAX) {
    // Evict oldest entry (Map preserves insertion order, so the first key is oldest).
    const firstKey = _imageCache.keys().next().value;
    if (firstKey !== undefined) _imageCache.delete(firstKey);
  }
  _imageCache.set(cacheKey, result);
  return result;
}

export async function loadConversation(
  videoProjectId: number,
  videoScreenId?: number,
): Promise<MessageParam[]> {
  let rows;
  if (videoScreenId) {
    rows = await db
      .select()
      .from(claudeConversations)
      .where(eq(claudeConversations.videoScreenId, videoScreenId))
      .limit(1);
  } else {
    rows = await db
      .select()
      .from(claudeConversations)
      .where(
        and(
          eq(claudeConversations.videoProjectId, videoProjectId),
          isNull(claudeConversations.videoScreenId),
        ),
      )
      .limit(1);
  }
  const row = rows[0];
  if (!row) return [];
  try {
    return JSON.parse(row.messagesJson) as MessageParam[];
  } catch {
    return [];
  }
}

export async function saveConversation(
  videoProjectId: number,
  messages: MessageParam[],
  videoScreenId?: number,
): Promise<void> {
  const now = Date.now();
  let existing;
  if (videoScreenId) {
    const rows = await db
      .select({ id: claudeConversations.id }) // only the id: the stored conversation can be large and is about to be replaced
      .from(claudeConversations)
      .where(eq(claudeConversations.videoScreenId, videoScreenId))
      .limit(1);
    existing = rows[0];
  } else {
    const rows = await db
      .select({ id: claudeConversations.id }) // only the id: the stored conversation can be large and is about to be replaced
      .from(claudeConversations)
      .where(
        and(
          eq(claudeConversations.videoProjectId, videoProjectId),
          isNull(claudeConversations.videoScreenId),
        ),
      )
      .limit(1);
    existing = rows[0];
  }

  const json = JSON.stringify(messages);
  if (existing) {
    await db
      .update(claudeConversations)
      .set({ messagesJson: json, updatedAt: now })
      .where(eq(claudeConversations.id, existing.id));
  } else {
    await db
      .insert(claudeConversations)
      .values({ videoProjectId, videoScreenId: videoScreenId ?? null, messagesJson: json, updatedAt: now });
  }
}

export interface CallClaudeOptions {
  /** For answers that do not fit the default (a whole script's scene prompts). */
  maxTokens?: number;
  videoScreenId?: number;
  fresh?: boolean;
  image?: EncodedImage;
  model?: string;
  thinking?: boolean;
}

export async function callClaude(
  videoProjectId: number,
  userMessage: string,
  systemPrompt?: string,
  options?: CallClaudeOptions,
): Promise<string> {
  const { videoScreenId, fresh = false, image, model, thinking = true, maxTokens } = options ?? {};

  // `history` is exactly what is stored (legacy base64 blocks and/or image references). `apiHistory` is the same
  // conversation with every reference replaced by the image Claude originally saw.
  const history = fresh ? [] : await loadConversation(videoProjectId, videoScreenId);
  const apiHistory = await hydrateConversationImages(
    history,
    (bucket, path) => encodeImageFromStorage(path, bucket),
    [uploadsBucket()],
  );

  const text = { type: 'text' as const, text: userMessage };
  const apiUserContent: MessageParam['content'] = image
    ? [
        {
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: image.mimeType, data: image.base64 },
        },
        text,
      ]
    : userMessage;

  // What is saved: a reference to the stored file when the image has a valid one, so the image bytes are not
  // copied into the database on every turn. Without a usable reference the old behaviour (embed) is kept.
  const canReference = image?.ref !== undefined && validateImageRef(image.ref, [uploadsBucket()]) === null;
  const storedUserContent: MessageParam['content'] = image && canReference
    ? ([image.ref, text] as unknown as MessageParam['content'])
    : apiUserContent;

  const messages: MessageParam[] = [
    ...apiHistory,
    { role: 'user', content: apiUserContent },
  ];

  const request = {
    model: model ?? MODEL(),
    max_tokens: maxTokens ?? 8192,
    ...(thinking ? { thinking: { type: 'adaptive' as const } } : {}),
    system: systemPrompt,
    messages,
  };
  // A long answer is streamed, so the request does not time out while it is being written.
  const response = await (maxTokens ? getClient().messages.stream(request).finalMessage() : getClient().messages.create(request))
    .catch((error) => { recordClaude(request.model, { error }, videoProjectId); throw error; });
  recordClaude(request.model, { usage: response.usage }, videoProjectId);
  if (maxTokens && response.stop_reason === 'max_tokens') throw new Error('The answer was too long and was cut off. Split the script or raise the limit.');

  const assistantText = response.content
    .filter((b) => b.type === 'text')
    .map((b) => (b as { type: 'text'; text: string }).text)
    .join('');

  if (!fresh) {
    const updated: MessageParam[] = [
      ...history,
      { role: 'user', content: storedUserContent },
      { role: 'assistant', content: response.content },
    ];
    await saveConversation(videoProjectId, updated, videoScreenId);
  }

  return assistantText;
}
