import { describe, expect, it } from 'vitest';
import { createClaudeBrollRecommender, validateRecommendations, type ClaudeLike } from '@/lib/broll-v1/recommender';
import type { BrollCatalogue } from '@/lib/broll-v1/catalogue';

const catalogue: BrollCatalogue = {
  clips: [{ id: 1, title: 'Paying', description: null, subject: null, activity: null, setting: null, brand: null, tags: null, categories: ['Payments'], durationSeconds: 3, notes: null, storagePath: 'secret/path.mp4' }],
  images: [5, 6, 7].map((id) => ({ id, packId: 2, pack: 'Eating Out', metadata: {}, composition: {}, flags: [], nearDuplicates: [], width: 1, height: 1, thumbKey: 'secret-thumb', storageKey: 'secret-key' })),
};
const input = { script: 's', scenes: [{ sceneNumber: 1, dialogue: 'd', durationMs: 10_000 }] };
const rec = (over: object) => ({ sceneNumber: 1, kind: 'generic' as const, assetId: 1, startMs: 0, durationMs: 2000, ...over });
const none = { clips: new Set<number>(), images: new Set<number>() };

describe('B-roll skill', () => {
  it('drops invented assets, unknown scenes, overlaps and out-of-scene inserts; trims to the clip and scene', () => {
    const out = validateRecommendations([
      rec({ durationMs: 8000 }), rec({ startMs: 1000 }), rec({ assetId: 99, startMs: 4000 }), rec({ sceneNumber: 2 }), rec({ startMs: 9500 }),
      rec({ kind: 'character', assetId: 5, startMs: 8000, durationMs: 5000, details: { alternativeAssetIds: [5, 6, 99, 7], visuallyInspected: true } }),
    ], input, catalogue, none);
    expect(out.map((r) => [r.kind, r.startMs, r.durationMs])).toEqual([['generic', 0, 3000], ['character', 8000, 2000]]);
    // What was looked at is stated by the application, whatever the model claims.
    expect(out[1].details).toMatchObject({ alternativeAssetIds: [6, 7], packId: 2, visuallyInspected: false, source: 'skill' });
  });

  it('starts a clip where the skill says, never past its end', () => {
    const at = (sourceStartMs: unknown) => validateRecommendations([rec({ durationMs: 2000, details: { sourceStartMs } })], input, catalogue, none)[0].details!.sourceStartMs;
    expect([at(500), at(2500), at(-4), at(undefined)]).toEqual([500, 1000, 0, 0]);
  });

  it('shortlists from text, then looks at only those, and marks unreadable media', async () => {
    const asked: string[] = [];
    const answers = [['shortlist_assets', { clipIds: [1, 99], imageIds: [5] }], ['record_broll', { recommendations: [rec({}), rec({ kind: 'character', assetId: 5, startMs: 4000 }), rec({ kind: 'character', assetId: 6, startMs: 7000 })] }]] as const;
    const client: ClaudeLike = { messages: { stream: (body) => { asked.push(JSON.stringify(body.messages)); const [name, input_] = answers[asked.length - 1]; return { finalMessage: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name, input: input_ }] }) as never }; } } };
    const out = await createClaudeBrollRecommender({ client, catalogue: async () => catalogue, media: { clipFrames: async () => [], imagePreview: async () => ['aaaa'] } }).recommend(input);
    expect(asked).toHaveLength(2);
    expect(asked.join()).not.toContain('secret');
    expect(asked[1]).toContain('metadata only');
    // Image 6 was not shortlisted, so it cannot be recommended.
    expect(out.map((r) => [r.assetId, r.details!.visuallyInspected])).toEqual([[1, false], [5, true]]);
  });
});
