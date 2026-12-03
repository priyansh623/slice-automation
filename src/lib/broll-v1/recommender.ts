/**
 * The B-roll skill run with Claude, in two requests: read the script and both catalogues and shortlist; then look at the shortlisted media and place.
 * The model only proposes. This module checks every record, and it (not the model) states what was actually looked at.
 */
import Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import { getStorage } from '@/lib/object-store';
import { recordClaude } from '@/services/claude-usage';
import { findLookalikes } from './lookalike';
import { loadBrollCatalogue, type BrollCatalogue } from './catalogue';
import { FRAME_POINTS, libraryMedia, type BrollMedia } from './media';
import type { BrollRecommendation, BrollRecommender, BrollSkillInput } from './skill';
import { BROLL_SKILL } from './skill-text';

export const MAX_SHORTLIST_CLIPS = 14;
export const MAX_SHORTLIST_IMAGES = 18;
const MIN_INSERT_MS = 1000;

export interface ClaudeLike { messages: { stream(body: Anthropic.MessageCreateParamsNonStreaming): { finalMessage(): Promise<Anthropic.Message> } } }
const model = () => process.env.BROLL_SKILL_MODEL || process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';

const ids = { type: 'array', items: { type: 'integer' } } as const;
const SHORTLIST: Anthropic.Tool = { name: 'shortlist_assets', description: 'The assets worth looking at before deciding.', input_schema: { type: 'object', properties: { clipIds: ids, imageIds: ids }, required: ['clipIds', 'imageIds'] } };
const RECORD: Anthropic.Tool = { name: 'record_broll', description: 'The B-roll inserts, one record per timeline insert. An empty list is a valid answer.', input_schema: { type: 'object', properties: { recommendations: { type: 'array', items: { type: 'object', properties: { sceneNumber: { type: 'integer' }, kind: { type: 'string', enum: ['generic', 'character'] }, assetId: { type: 'integer' }, startMs: { type: 'integer' }, durationMs: { type: 'integer' }, category: { type: 'string' }, action: { type: 'string' }, details: { type: 'object', properties: { dialoguePhrase: { type: 'string' }, reason: { type: 'string' }, alternativeAssetIds: ids, sourceStartMs: { type: 'integer', description: 'Generic only: where inside the clip the insert starts playing.' } } } }, required: ['sceneNumber', 'kind', 'assetId', 'startMs', 'durationMs'] } } }, required: ['recommendations'] } };

async function ask(client: ClaudeLike, tool: Anthropic.Tool, content: Anthropic.ContentBlockParam[]): Promise<Record<string, unknown>> {
  const res = await client.messages.stream({ model: model(), max_tokens: 16000, system: BROLL_SKILL, tools: [tool], messages: [{ role: 'user', content }] }).finalMessage();
  if (res.usage) recordClaude(model(), { usage: res.usage });
  if (res.stop_reason === 'max_tokens' || res.stop_reason === 'refusal') throw new Error(`The B-roll skill did not finish (${res.stop_reason}).`);
  const call = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && b.name === tool.name);
  if (!call) throw new Error('The B-roll skill did not return a structured answer.');
  return call.input as Record<string, unknown>;
}

const numbers = (v: unknown): number[] => (Array.isArray(v) ? [...new Set(v.filter((n): n is number => Number.isInteger(n)))] : []);
// One short line per asset: the whole library is read on every run, so nothing is repeated or empty.
const line = (parts: Array<unknown>) => parts.filter((p) => p !== null && p !== undefined && p !== '').join(' | ');
const flagsOf = (notes: string | null): string => { try { return ((JSON.parse(notes ?? '{}') as { flags?: string[] }).flags ?? []).join(','); } catch { return ''; } };
export const describeClip = (c: BrollCatalogue['clips'][number]) => line([`clip ${c.id}`, c.title, c.description, c.activity, c.setting, c.brand, c.categories.join('; '), c.durationSeconds ? `${c.durationSeconds}s` : '', flagsOf(c.notes)]);
export const describeImage = (i: BrollCatalogue['images'][number]) => {
  const m = i.metadata as { description?: string; activity?: string; camera_angle?: string; framing?: string };
  const p = i.composition as { gaze?: string; face_visibility?: string };
  return line([`image ${i.id}`, i.pack, m.description, m.activity, m.camera_angle, m.framing, p.gaze && `gaze ${p.gaze}`, p.face_visibility && `face ${p.face_visibility}`, i.flags.join(',')]);
};

/** Keeps only records that name a real asset and fit their scene without overlapping an earlier one. Nothing is moved to another asset. */
export function validateRecommendations(raw: unknown, input: BrollSkillInput, catalogue: BrollCatalogue, inspected: { clips: Set<number>; images: Set<number> }): BrollRecommendation[] {
  const scenes = new Map(input.scenes.map((s) => [s.sceneNumber, s]));
  const clips = new Map(catalogue.clips.map((c) => [c.id, c]));
  const images = new Map(catalogue.images.map((i) => [i.id, i]));
  const out: BrollRecommendation[] = [];
  const list = (Array.isArray(raw) ? raw : []) as BrollRecommendation[];
  for (const r of [...list].sort((a, b) => a.sceneNumber - b.sceneNumber || a.startMs - b.startMs)) {
    const scene = scenes.get(r?.sceneNumber);
    const clip = r?.kind === 'generic' ? clips.get(r.assetId) : undefined;
    const image = r?.kind === 'character' ? images.get(r.assetId) : undefined;
    if (!scene || (!clip && !image) || !Number.isFinite(r.startMs) || !Number.isFinite(r.durationMs) || r.startMs < 0) continue;
    const startMs = Math.round(r.startMs);
    const details = (r.details ?? {}) as Record<string, unknown>;
    const clipMs = clip?.durationSeconds ? clip.durationSeconds * 1000 : null;
    const durationMs = Math.round(Math.min(r.durationMs, scene.durationMs - startMs, clipMs ?? Infinity));
    if (durationMs < MIN_INSERT_MS || out.some((o) => o.sceneNumber === r.sceneNumber && startMs < o.startMs + o.durationMs && o.startMs < startMs + durationMs)) continue;
    // Where in the clip to start: never so late that the insert would run past its end. Unknown length: from the beginning.
    const wanted = Number(details.sourceStartMs);
    const sourceStartMs = clip ? Math.max(0, Math.min(Number.isFinite(wanted) ? Math.round(wanted) : 0, clipMs === null ? 0 : clipMs - durationMs)) : undefined;
    const alternativeAssetIds = image ? numbers(details.alternativeAssetIds).filter((id) => id !== r.assetId && images.has(id)).slice(0, 2) : undefined;
    out.push({ sceneNumber: r.sceneNumber, kind: r.kind, assetId: r.assetId, startMs, durationMs, category: r.category, action: r.action, details: {
      ...details, sourceStartMs, ...(image ? { alternativeAssetIds, packId: image.packId, generationRequired: true } : {}),
      visuallyInspected: clip ? inspected.clips.has(clip.id) : inspected.images.has(r.assetId), source: 'skill',
    } });
  }
  return out;
}

async function lookalikesOf(characterImagePath: string, images: BrollCatalogue['images']): Promise<{ excluded: Set<number>; picture: string | null }> {
  const read = (key: string) => getStorage().download('uploads', key);
  const bytes = await read(characterImagePath);
  const picture = (await sharp(bytes).rotate().resize({ width: 512, height: 512, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer()).toString('base64');
  return { excluded: await findLookalikes(bytes, images, read), picture };
}

export function createClaudeBrollRecommender(deps: { client?: ClaudeLike; media?: BrollMedia; catalogue?: () => Promise<BrollCatalogue>; lookalikes?: typeof lookalikesOf } = {}): BrollRecommender {
  return {
    async recommend(input) {
      const { characterImagePath, ...brief } = input;
      const all = await (deps.catalogue ?? loadBrollCatalogue)();
      // A character scene that looks like the talking scene is never offered: it would not read as B-roll.
      const own = characterImagePath ? await (deps.lookalikes ?? lookalikesOf)(characterImagePath, all.images) : { excluded: new Set<number>(), picture: null };
      const catalogue = { clips: all.clips, images: all.images.filter((i) => !own.excluded.has(i.id)) };
      if (!input.scenes.length || (!catalogue.clips.length && !catalogue.images.length)) return [];
      const client = deps.client ?? (new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) as unknown as ClaudeLike);
      const media = deps.media ?? libraryMedia;
      const project = `PROJECT\n${JSON.stringify(brief)}`;

      const picked = await ask(client, SHORTLIST, [
        { type: 'text', text: `${project}\n\nGENERIC CLIPS (broll_clips)\n${catalogue.clips.map(describeClip).join('\n')}\n\nCHARACTER SCENE IMAGES (studio_assets)\n${catalogue.images.map(describeImage).join('\n')}` },
        { type: 'text', text: `Stages 1 to 4: shortlist the assets to look at (at most ${MAX_SHORTLIST_CLIPS} clips and ${MAX_SHORTLIST_IMAGES} images, with 2 or 3 images for each character idea). Call shortlist_assets.` },
      ]);
      const clips = numbers(picked.clipIds).flatMap((id) => catalogue.clips.find((c) => c.id === id) ?? []).slice(0, MAX_SHORTLIST_CLIPS);
      const images = numbers(picked.imageIds).flatMap((id) => catalogue.images.find((i) => i.id === id) ?? []).slice(0, MAX_SHORTLIST_IMAGES);
      if (!clips.length && !images.length) return [];

      const inspected = { clips: new Set<number>(), images: new Set<number>() };
      const content: Anthropic.ContentBlockParam[] = [{ type: 'text', text: project }];
      if (own.picture) content.push({ type: 'text', text: 'THE PROJECT CHARACTER, as seen in the talking scenes. A character B-roll must look clearly different from this picture (setting, framing and pose), and the template person must be one whose build and appearance would be convincing with this face.' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: own.picture } });
      const show = (label: string, pictures: string[]) => {
        content.push({ type: 'text', text: pictures.length ? label : `${label}\n(media could not be read: metadata only)` });
        for (const data of pictures) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
      };
      // One at a time: originals can be large.
      for (const c of clips) { const frames = await media.clipFrames(c); if (frames.length) inspected.clips.add(c.id); show(`GENERIC CLIP, frames at ${FRAME_POINTS.map((p) => `${((c.durationSeconds ?? 3) * p).toFixed(1)}s`).join(', ')}\n${describeClip(c)}`, frames); }
      for (const i of images) { const preview = await media.imagePreview(i); if (preview.length) inspected.images.add(i.id); show(`CHARACTER SCENE IMAGE\n${describeImage(i)}`, preview); }
      content.push({ type: 'text', text: 'Stages 5 and 6: choose from these assets only and place the inserts. Inserts in one scene must not overlap, each at least 1000 ms and inside the scene. Scenes are separate takes, so the jump from one to the next shows: for every scene change also choose one fitting insert on the closing words of the scene before it or the opening words of the scene after it (dialoguePhrase names those words). The editor holds it across the change. Never force an unrelated picture there. For each generic record set details.sourceStartMs so that the moment you chose the clip for is on screen during the insert; an action that completes late in the clip needs a later start. For character records give the other candidate images in details.alternativeAssetIds. Call record_broll.' });
      const answer = await ask(client, RECORD, content);
      return validateRecommendations(answer.recommendations, input, { clips, images }, inspected);
    },
  };
}
