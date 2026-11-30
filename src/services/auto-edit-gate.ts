/**
 * The part of the automatic editor the web application needs: whether it is on, and whether the selected takes passed. Kept apart on purpose, so that no
 * web function pulls in the speech model, FFmpeg editing or their large native libraries; only the worker loads those.
 */
import { eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { videoGenerations, videoScreens } from '@/db/schema.pg';

export const autoEditEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.V1_AUTO_EDIT === 'true';

/** Whether every selected take has passed, and which can no longer pass without the person. */
export async function dialogueState(screenIds: Array<{ screenId: number; sceneNumber: number; generationId: number }>, h: Pick<typeof db, 'select'> = db): Promise<{ ready: boolean; stopped: string[] }> {
  const rows = await h.select({ id: videoGenerations.id, params: videoGenerations.params, line: videoScreens.dialogue }).from(videoGenerations)
    .innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).where(inArray(videoGenerations.id, screenIds.map((s) => s.generationId)));
  let ready = true; const stopped: string[] = [];
  for (const s of screenIds) {
    const row = rows.find((r) => r.id === s.generationId);
    const e = (row?.params as { edit?: { verdict: string; line: string; terminal?: string } } | null)?.edit;
    if (!e || e.line !== row!.line || e.verdict !== 'passed') ready = false;
    if (e?.terminal && e.line === row!.line) stopped.push(`Scene ${s.sceneNumber}: ${e.terminal}`);
  }
  return { ready, stopped };
}
