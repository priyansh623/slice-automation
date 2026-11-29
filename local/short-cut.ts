// A shorter cut of the paid test: the scenes that passed, with their B-roll, plus ONE new bridging scene (one paid video). The original project is not changed.
import '../src/lib/script-guard';
import { and, asc, desc, eq } from 'drizzle-orm';
import { db } from '../src/db';
import * as t from '../src/db/schema.pg';
import { applyRecommendation } from '../src/services/broll-v1';
import { queueSceneGeneration } from '../src/services/video-jobs';

const SOURCE = 5;
const NEW_LINE = 'Then I got a credit card that works on UPI, and now I just scan and pay with it.';

const section = (prompt: string, name: string, body: string) => {
  const re = new RegExp(`(\\*\\*${name}\\*\\*\\s*\\n)[\\s\\S]*?(?=\\n\\*\\*[A-Z][a-z]+\\*\\*)`);
  if (!re.test(prompt)) throw new Error(`The prompt has no ${name} section.`);
  return prompt.replace(re, `$1\n${body}\n`);
};

async function main() {
  const now = Date.now();
  const [src] = await db.select().from(t.videoProjects).where(eq(t.videoProjects.id, SOURCE));
  const screens = await db.select().from(t.videoScreens).where(eq(t.videoScreens.videoProjectId, SOURCE)).orderBy(asc(t.videoScreens.position));
  const old = (n: number) => screens.find((s) => s.screenNumber === n)!;
  const promptOf = async (id: number) => (await db.select().from(t.screenPromptVersions).where(eq(t.screenPromptVersions.videoScreenId, id)).orderBy(desc(t.screenPromptVersions.version)).limit(1))[0].promptText;
  let bridge = await promptOf(old(4).id);
  bridge = bridge.replace(/^\*\*Scene[^\n]*\*\*/m, '**Scene 3 (8 sec)**');
  bridge = section(bridge, 'Dialogue', `"${NEW_LINE}"\n\nHe starts speaking on the very first frame and says the full line exactly once, with no repeating, restarting or extra words. He says "UPI" as the letters "U-P-I". Warm, pleased, like sharing what finally worked. After "with it" he stops talking completely and holds a confident closed-mouth smile until the clip ends.`);
  bridge = section(bridge, 'Expression', 'His face brightens on "Then I got a credit card". A small, satisfied nod on "scan and pay". His eyes stay on the lens and his hands never touch his face.');
  const lines: Array<{ from?: number; line: string; seconds: number }> = [{ from: 1, line: old(1).dialogue, seconds: 6 }, { from: 2, line: old(2).dialogue, seconds: 8 }, { line: NEW_LINE, seconds: 8 }, ...[4, 5, 6].map((n) => ({ from: n, line: old(n).dialogue, seconds: old(n).durationSeconds! }))];

  const [p] = await db.insert(t.videoProjects).values({ userId: src.userId, name: 'Credit score, short cut', baseImagePath: src.baseImagePath, baseImageMediaId: src.baseImageMediaId, originalScript: lines.map((l) => l.line).join(' '), workflow: 'v1', skillVersion: 'v4', breakdownApprovedAt: now, createdAt: now, updatedAt: now } as never).returning();
  const screenFor = new Map<number, number>();
  let bridgeScreen = 0, bridgePrompt = 0;
  for (const [i, l] of lines.entries()) {
    const [s] = await db.insert(t.videoScreens).values({ videoProjectId: p.id, screenNumber: i + 1, dialogue: l.line, position: i + 1, durationSeconds: l.seconds, createdAt: now, updatedAt: now }).returning();
    const text = l.from ? await promptOf(old(l.from).id) : bridge;
    const [pv] = await db.insert(t.screenPromptVersions).values({ videoScreenId: s.id, version: 1, promptText: text, source: 'claude', createdAt: now }).returning();
    if (!l.from) { bridgeScreen = s.id; bridgePrompt = pv.id; continue; }
    screenFor.set(l.from, s.id);
    const source = old(l.from);
    const [g] = await db.select().from(t.videoGenerations).where(eq(t.videoGenerations.id, (source.selectedGenerationId ?? source.approvedGenerationId)!));
    const { id: _id, ...copy } = g;
    const [mine] = await db.insert(t.videoGenerations).values({ ...copy, videoScreenId: s.id, promptVersionId: pv.id, batchId: null, jobId: null } as never).returning();
    await db.update(t.videoScreens).set({ selectedGenerationId: mine.id, ...(i === 0 ? { approvedGenerationId: mine.id, approvedAt: now } : {}) }).where(eq(t.videoScreens.id, s.id));
  }
  // B-roll of the copied scenes, as it was; the character holding the app moves to the closing scene.
  const recs = await db.select().from(t.brollRecommendations).where(eq(t.brollRecommendations.videoProjectId, SOURCE));
  for (const rec of recs.filter((r) => r.overlayId)) {
    const [o] = await db.select().from(t.videoOverlays).where(eq(t.videoOverlays.id, rec.overlayId!));
    const n = screens.find((s) => s.id === rec.videoScreenId)!.screenNumber;
    const appShot = n === 3 && o.kind === 'character';
    const screenId = appShot ? screenFor.get(6)! : screenFor.get(n);
    if (!screenId) continue;
    const details = appShot ? { source: 'skill' } : rec.details;
    let characterItemId = o.characterItemId;
    if (characterItemId) {
      const [item] = await db.select().from(t.characterBrollItems).where(eq(t.characterBrollItems.id, characterItemId));
      const { id: _i, ...c } = item;
      characterItemId = (await db.insert(t.characterBrollItems).values({ ...c, videoProjectId: p.id, idempotencyKey: null, providerRequestId: null }).returning({ id: t.characterBrollItems.id }))[0].id;
    }
    const { id: _o, ...copy } = o;
    const startOffsetMs = appShot ? 4800 : o.startOffsetMs;
    const durationMs = appShot ? 1800 : o.durationMs;
    const [made] = await db.insert(t.videoOverlays).values({ ...copy, videoProjectId: p.id, anchorScreenId: screenId, characterItemId, startOffsetMs, durationMs, placementSource: 'auto' }).returning({ id: t.videoOverlays.id });
    const { id: _r, ...r } = rec;
    await db.insert(t.brollRecommendations).values({ ...r, videoProjectId: p.id, videoScreenId: screenId, overlayId: made.id, characterItemId, startOffsetMs, durationMs, details, selectedTakeId: null });
  }
  for (const [assetId, phrase, startMs, sourceStartMs] of [[92, 'a credit card', 900, 1000], [66, 'scan and pay', 3800, 1500]] as const) {
    console.log('library clip', assetId, (await applyRecommendation(p.id, src.userId, { sceneNumber: 3, kind: 'generic', assetId, startMs, durationMs: 1700, details: { source: 'skill', dialoguePhrase: phrase, sourceStartMs } })).status);
  }
  await db.update(t.videoProjects).set({ productionStartedAt: Date.now() }).where(eq(t.videoProjects.id, p.id));
  await queueSceneGeneration({ screenId: bridgeScreen, promptVersionId: bridgePrompt, durationSeconds: 8, origin: 'v1_production' });
  console.log('PROJECT', p.id);
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
