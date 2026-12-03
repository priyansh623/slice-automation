import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/db';
import { brollRecommendations, characterBrollTakes, claudeUsage, promptGenerationTasks, serviceStatus, videoCompilations, videoGenerations, videoProjects, videoScreens } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';
import { notDeleted } from '@/lib/project-deletion';
import { publicError } from '@/lib/production-state';

const DAY = 24 * 3600_000;
/** The account's price list: 3 credits a second up to 10 s, then 6 for each further second. */
const credits = (seconds: number) => (seconds <= 10 ? seconds * 3 : 30 + (seconds - 10) * 6);

/** Balances, whether each service works, what is running, and what went wrong in the last day. */
export async function GET(): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const now = Date.now();
  const [services, spend, gens, takes, tasks, cuts, badGens, badTasks, badCuts, badClaude] = await Promise.all([
    db.select().from(serviceStatus),
    db.select({ day: sql<number>`coalesce(sum(cost_usd) filter (where created_at > ${now - DAY}), 0)::float`, month: sql<number>`coalesce(sum(cost_usd), 0)::float`, projects: sql<number>`count(distinct video_project_id)::int` }).from(claudeUsage).where(gt(claudeUsage.createdAt, now - 30 * DAY)),
    db.select({ project: videoScreens.videoProjectId, status: videoGenerations.status, seconds: sql<number>`coalesce((${videoGenerations.params}->>'durationSeconds')::float, ${videoGenerations.durationSeconds}, 0)::float` }).from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).where(gt(videoGenerations.createdAt, now - 30 * DAY)),
    db.select({ project: brollRecommendations.videoProjectId, wanted: sql<boolean>`${brollRecommendations.status} = 'generating'`, status: characterBrollTakes.status, seconds: characterBrollTakes.durationSeconds }).from(characterBrollTakes).innerJoin(brollRecommendations, eq(brollRecommendations.id, characterBrollTakes.recommendationId)).where(gt(characterBrollTakes.createdAt, now - 30 * DAY)),
    db.select({ n: sql<number>`count(*)::int` }).from(promptGenerationTasks).where(inArray(promptGenerationTasks.status, ['pending', 'processing'])),
    db.select({ n: sql<number>`count(*)::int` }).from(videoCompilations).where(inArray(videoCompilations.status, ['pending', 'processing'])),
    db.select({ project: videoProjects.name, projectId: videoProjects.id, number: videoScreens.screenNumber, error: videoGenerations.errorMessage, at: videoGenerations.updatedAt }).from(videoGenerations).innerJoin(videoScreens, eq(videoScreens.id, videoGenerations.videoScreenId)).innerJoin(videoProjects, eq(videoProjects.id, videoScreens.videoProjectId))
      .where(and(eq(videoGenerations.status, 'failed'), gt(videoGenerations.updatedAt, now - DAY), notDeleted(), sql`${videoGenerations.params}->>'retriedAs' is null`)).orderBy(desc(videoGenerations.updatedAt)).limit(10),
    db.select({ project: videoProjects.name, projectId: videoProjects.id, type: promptGenerationTasks.taskType, error: promptGenerationTasks.errorMessage, at: promptGenerationTasks.updatedAt }).from(promptGenerationTasks).innerJoin(videoProjects, eq(videoProjects.id, promptGenerationTasks.videoProjectId))
      .where(and(eq(promptGenerationTasks.status, 'failed'), gt(promptGenerationTasks.updatedAt, now - DAY), notDeleted())).orderBy(desc(promptGenerationTasks.updatedAt)).limit(10),
    db.select({ project: videoProjects.name, projectId: videoProjects.id, error: videoCompilations.errorMessage, at: videoCompilations.updatedAt }).from(videoCompilations).innerJoin(videoProjects, eq(videoProjects.id, videoCompilations.videoProjectId))
      // A failure that a later video of the project made good is not a problem any more.
      .where(and(eq(videoCompilations.status, 'failed'), gt(videoCompilations.createdAt, now - DAY), notDeleted(), sql`not exists (select 1 from video_compilations later where later.video_project_id = "video_projects"."id" and later.id > "video_compilations"."id" and later.status = 'completed')`)).orderBy(desc(videoCompilations.updatedAt)).limit(10),
    db.select({ error: claudeUsage.error, at: claudeUsage.createdAt }).from(claudeUsage).where(and(isNotNull(claudeUsage.error), gt(claudeUsage.createdAt, now - DAY))).orderBy(desc(claudeUsage.createdAt)).limit(5),
  ]);
  const of = (key: string) => { const r = services.find((s) => s.key === key); return r ? { ...(r.data as Record<string, unknown>), at: r.updatedAt } as { at: number } & Record<string, unknown> : null; };

  // What a project usually uses, from the finished videos of the last 30 days.
  const used = new Map<number, number>();
  for (const g of [...gens, ...takes]) if (g.status === 'completed') used.set(g.project, (used.get(g.project) ?? 0) + credits(Number(g.seconds ?? 0)));
  const perProject = used.size ? Math.round([...used.values()].reduce((a, b) => a + b, 0) / used.size) : null;

  const entered = of('claude_balance') as { at: number; usd: number } | null;
  const [since] = entered ? await db.select({ usd: sql<number>`coalesce(sum(cost_usd), 0)::float` }).from(claudeUsage).where(gt(claudeUsage.createdAt, entered.at)) : [{ usd: 0 }];
  const active = ['queued', 'submitting', 'pending', 'processing', 'downloading'];
  return NextResponse.json({
    now,
    worker: of('worker'), flow: of('flow'), claude: of('claude'),
    flowPerProject: perProject,
    claudeSpend: { day: spend[0].day, month: spend[0].month, perProject: spend[0].projects ? spend[0].month / spend[0].projects : null },
    claudeBalance: entered ? { entered: entered.usd, at: entered.at, left: entered.usd - since.usd } : null,
    running: { videos: gens.filter((g) => active.includes(g.status)).length + takes.filter((t) => t.wanted && active.includes(t.status)).length, writing: tasks[0].n, assembling: cuts[0].n },
    problems: [
      ...badGens.map((x) => ({ project: x.project, projectId: x.projectId, what: `Scene ${x.number} video`, error: publicError(x.error), at: x.at })),
      ...badTasks.map((x) => ({ project: x.project, projectId: x.projectId, what: x.type.replace(/_/g, ' '), error: publicError(x.error), at: x.at })),
      ...badCuts.map((x) => ({ project: x.project, projectId: x.projectId, what: 'Final video', error: publicError(x.error), at: x.at })),
      ...badClaude.map((x) => ({ project: null, projectId: null, what: 'Claude', error: x.error, at: x.at })),
    ].sort((a, b) => b.at - a.at).slice(0, 12),
  });
}

/** { claudeBalance: 25.5 }: the balance shown in the Claude Console now. What the app spends from here on is taken off it. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const usd = Number(((await req.json().catch(() => ({}))) as { claudeBalance?: unknown }).claudeBalance);
  if (!Number.isFinite(usd) || usd < 0 || usd > 1_000_000) return NextResponse.json({ error: 'Enter the balance in dollars.' }, { status: 400 });
  const row = { data: { usd }, updatedAt: Date.now() };
  await db.insert(serviceStatus).values({ key: 'claude_balance', ...row }).onConflictDoUpdate({ target: serviceStatus.key, set: row });
  return NextResponse.json({ ok: true });
}
