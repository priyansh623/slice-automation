import { isActiveStatus } from '@/lib/generation-status';
import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { promptGenerationTasks, screenPromptVersions, videoGenerations, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';

// The lightweight status of a project's work in progress: for each scene whether a prompt is being written, whether it has one, and the latest
// generation's status, plus the project's script analysis. Four small narrow reads, no signed links, nothing is changed. Screens poll THIS (only while
// something is active) and read the full project once when it reports a change.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const projectId = parseInt((await params).id, 10);
  if (!Number.isInteger(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  const project = await requireProject(projectId);
  if (project instanceof NextResponse) return project;

  const screens = await db.select({ id: videoScreens.id, n: videoScreens.screenNumber, position: videoScreens.position, approved: videoScreens.approvedGenerationId })
    .from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), gt(videoScreens.screenNumber, 0)));
  const ids = screens.map((s) => s.id);
  const [tasks, gens, prompts] = await Promise.all([
    db.select({ screenId: promptGenerationTasks.videoScreenId, type: promptGenerationTasks.taskType, status: promptGenerationTasks.status }).from(promptGenerationTasks).where(eq(promptGenerationTasks.videoProjectId, projectId)),
    ids.length ? db.selectDistinctOn([videoGenerations.videoScreenId], { screenId: videoGenerations.videoScreenId, id: videoGenerations.id, status: videoGenerations.status, updatedAt: videoGenerations.updatedAt })
      .from(videoGenerations).where(inArray(videoGenerations.videoScreenId, ids)).orderBy(videoGenerations.videoScreenId, desc(videoGenerations.updatedAt), desc(videoGenerations.id)) : Promise.resolve([] as Array<{ screenId: number; id: number; status: string; updatedAt: number }>),
    ids.length ? db.selectDistinct({ screenId: screenPromptVersions.videoScreenId }).from(screenPromptVersions).where(inArray(screenPromptVersions.videoScreenId, ids)) : Promise.resolve([] as Array<{ screenId: number }>),
  ]);
  const activeTask = (s: string) => s === 'pending' || s === 'processing';
  const taskOf = new Map<number, string>();
  for (const t of tasks) if (t.screenId != null && t.type !== 'extract_brief' && (!taskOf.has(t.screenId) || activeTask(t.status))) taskOf.set(t.screenId, t.status);
  const genOf = new Map(gens.map((g) => [g.screenId, g]));
  const hasPrompt = new Set(prompts.map((p) => p.screenId));
  const analysis = tasks.filter((t) => t.type === 'analyze_script').map((t) => t.status).sort((a, b) => Number(activeTask(b)) - Number(activeTask(a)))[0] ?? null;
  const scenes = screens.sort((a, b) => a.position - b.position).map((s) => {
    const g = genOf.get(s.id) ?? null;
    return { screenId: s.id, screenNumber: s.n, hasPrompt: hasPrompt.has(s.id), promptTask: taskOf.get(s.id) ?? null, gen: g ? { id: g.id, status: g.status, updatedAt: g.updatedAt } : null, approvedGenerationId: s.approved };
  });
  const briefTask = tasks.some((t) => t.type === 'extract_brief' && activeTask(t.status));
  const active = briefTask || analysis === 'pending' || analysis === 'processing' || scenes.some((s) => (s.promptTask && activeTask(s.promptTask)) || (s.gen && isActiveStatus(s.gen.status)));
  return NextResponse.json({ active, analysis, scenes });
}
