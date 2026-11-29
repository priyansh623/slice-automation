// Runs the B-roll skill on one local project and prints what it would choose. Nothing is saved, placed or generated.
//   --dry   no Claude request: a stand-in picks the first assets, to check the catalogue and media can be read.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import sharp from 'sharp';
import { libraryMedia } from '../src/lib/broll-v1/media';
import { v4Seconds } from '../src/lib/skills';
import { eq, and, gt, asc } from 'drizzle-orm';
import { db } from '../src/db';
import { videoProjects, videoScreens } from '../src/db/schema.pg';
import { loadBrollCatalogue } from '../src/lib/broll-v1/catalogue';
import { createClaudeBrollRecommender, type ClaudeLike } from '../src/lib/broll-v1/recommender';

async function main() {
  const id = Number(process.argv[2]);
  const dry = process.argv.includes('--dry');
  // A .json file of { script, scenes: [{ dialogue }] } can be given instead of a project; scene lengths follow the UGC skill.
  const file = process.argv[2].endsWith('.json') ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) as { script: string; scenes: Array<{ dialogue: string }> } : null;
  const [p] = file ? [{ approvedScript: file.script, originalScript: file.script, creatorDescription: null, baseImagePath: undefined }] : await db.select().from(videoProjects).where(eq(videoProjects.id, id));
  const scenes = file ? file.scenes.map((s, i) => ({ screenNumber: i + 1, dialogue: s.dialogue, durationSeconds: v4Seconds(s.dialogue) })) : await db.select().from(videoScreens).where(and(eq(videoScreens.videoProjectId, id), gt(videoScreens.screenNumber, 0))).orderBy(asc(videoScreens.position));
  for (const s of scenes) console.log(`scene ${s.screenNumber}: ${s.durationSeconds}s | ${s.dialogue}`);
  const catalogue = await loadBrollCatalogue();
  if (process.argv.includes('--sheet')) {
    // One picture of the saved picks, in timeline order. No Claude request.
    const picks = JSON.parse(fs.readFileSync('local/data/broll-skill-result.json', 'utf8')) as Array<{ kind: string; assetId: number; sceneNumber: number; startMs: number }>;
    const tiles = [] as Array<{ input: Buffer; left: number; top: number }>;
    for (const [i, r] of picks.entries()) {
      const pictures = r.kind === 'generic' ? await libraryMedia.clipFrames(catalogue.clips.find((c) => c.id === r.assetId)!) : await libraryMedia.imagePreview(catalogue.images.find((x) => x.id === r.assetId)!);
      for (const [j, data] of pictures.entries()) tiles.push({ input: await sharp(Buffer.from(data, 'base64')).resize(216, 384, { fit: 'contain', background: '#fff' }).toBuffer(), left: j * 220, top: i * 396 });
    }
    await sharp({ create: { width: 876, height: picks.length * 396 - 12, channels: 3, background: '#d8d8d2' } }).composite(tiles).jpeg({ quality: 82 }).toFile('local/data/broll-skill-picks.jpg');
    process.exit(0);
  }
  console.log(`${process.argv[2]}: ${scenes.length} scenes; catalogue ${catalogue.clips.length} clips, ${catalogue.images.length} images`);
  let turn = 0;
  const fake: ClaudeLike = { messages: { stream: (body) => {
    const content = body.messages[0].content as Array<{ type: string; text?: string }>;
    console.log(`request ${turn + 1}: ${content.reduce((n, c) => n + (c.text?.length ?? 0), body.system!.length)} characters, ${content.filter((c) => c.type === 'image').length} pictures`);
    const input = turn++ === 0 ? { clipIds: catalogue.clips.slice(0, 14).map((c) => c.id), imageIds: catalogue.images.slice(0, 18).map((i) => i.id) } : { recommendations: [] };
    return { finalMessage: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: (body.tools![0] as { name: string }).name, input }] }) as never };
  } } };
  const out = await createClaudeBrollRecommender(dry ? { client: fake } : {}).recommend({ script: p.approvedScript ?? p.originalScript, character: p.creatorDescription ?? undefined, characterImagePath: p.baseImagePath, scenes: scenes.map((s) => ({ sceneNumber: s.screenNumber, dialogue: s.dialogue, durationMs: (s.durationSeconds ?? 0) * 1000 })) });
  console.log(JSON.stringify(out, null, 2));
  if (!dry) fs.writeFileSync('local/data/broll-skill-result.json', JSON.stringify(out, null, 2));
  process.exit(0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
