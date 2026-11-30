import { NextRequest, NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { db } from '@/db';
import { requireUser } from '@/lib/api-auth';
import { flowLimits, jobCounts } from '@/services/video-jobs';

const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []));
const num = (v: unknown): number | null => (v == null ? null : Number(v));

/**
 * Operational production metrics (internal; not part of the candidate comparison UI). Everything is computed from timestamps and timings that the
 * jobs already store (video_generations.metrics / submitted_at / finished_at, video_screens.approved_at, prompt_generation_tasks), so it adds no write
 * to the hot path. `?days=` (default 7, max 90) is the window for the averages. Times are milliseconds.
 * Not stored: project-creation response time (logged by POST /video-projects as `[metric] project_create`), and per-worker CPU (see the worker log lines).
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser();
  if (auth instanceof NextResponse) return auth;
  const days = Math.min(90, Math.max(1, parseInt(new URL(req.url).searchParams.get('days') ?? '7', 10) || 7));
  const since = Date.now() - days * 86_400_000;
  const limits = flowLimits();

  const counts = await jobCounts();
  const inFlight = (counts.submitting ?? 0) + (counts.pending ?? 0) + (counts.processing ?? 0);
  const [queue, perStage, daily, retried, projects, analysis, upscales, compiles, activeProjects] = await Promise.all([
    db.execute(sql`select count(*)::int as queued, coalesce(max(${Date.now()} - created_at), 0)::bigint as oldest_wait_ms from video_generations where status = 'queued'`),
    db.execute(sql`select count(*)::int as n,
        avg((metrics->>'queueWaitMs')::numeric) as queue_wait_ms, avg((metrics->>'submitMs')::numeric) as submit_ms, avg((metrics->>'providerMs')::numeric) as provider_ms,
        avg((metrics->>'downloadMs')::numeric) as download_ms, avg((metrics->>'uploadMs')::numeric) as upload_ms, avg((metrics->>'pollCount')::numeric) as polls_per_video,
        model, params->>'resolution' as resolution
      from video_generations where status = 'completed' and finished_at >= ${since} group by model, params->>'resolution'`),
    db.execute(sql`select to_char(to_timestamp(finished_at / 1000.0) at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as completed
      from video_generations where status = 'completed' and finished_at >= ${since} group by 1 order by 1`),
    db.execute(sql`select count(*) filter (where attempts > 1)::int as retried, count(*) filter (where status = 'failed')::int as failed, count(*) filter (where status = 'submit_unknown')::int as unconfirmed
      from video_generations where created_at >= ${since}`),
    // per project: creation -> Scene 1 candidates ready; Scene 1 approval -> remaining scenes ready; creation -> all scenes ready
    db.execute(sql`with first_done as (
        select s.video_project_id, s.id as screen_id, s.position, s.approved_at, min(g.finished_at) as done_at
        from video_screens s join video_generations g on g.video_screen_id = s.id and g.status = 'completed' and g.finished_at is not null
        where s.screen_number > 0 group by s.video_project_id, s.id, s.position, s.approved_at)
      select p.id as project_id, p.created_at,
        (select done_at from first_done f where f.video_project_id = p.id order by f.position limit 1) - p.created_at as create_to_scene1_ms,
        (select max(done_at) from first_done f where f.video_project_id = p.id) - (select approved_at from first_done f where f.video_project_id = p.id order by f.position limit 1) as approval_to_rest_ms,
        (select max(done_at) from first_done f where f.video_project_id = p.id) - p.created_at as create_to_all_ms,
        (select min(c.updated_at) from video_compilations c where c.video_project_id = p.id and c.status = 'completed') - p.created_at as create_to_final_ms
      from video_projects p where p.created_at >= ${since} order by p.id desc limit 50`),
    db.execute(sql`select avg(updated_at - created_at)::bigint as avg_ms, count(*)::int as n from prompt_generation_tasks where task_type = 'analyze_script' and status = 'completed' and updated_at >= ${since}`),
    db.execute(sql`select count(*) filter (where status = 'completed')::int as completed, count(*) filter (where status = 'failed')::int as failed, count(*) filter (where attempts > 1)::int as retried, count(*) filter (where status in ('queued','submitting','pending','processing','downloading'))::int as active,
        avg((metrics->>'queueWaitMs')::numeric) filter (where status = 'completed') as queue_wait_ms, avg((metrics->>'providerMs')::numeric) filter (where status = 'completed') as provider_ms,
        avg((metrics->>'downloadMs')::numeric) filter (where status = 'completed') as download_ms, avg((metrics->>'uploadMs')::numeric) filter (where status = 'completed') as upload_ms
      from generation_upscales where created_at >= ${since}`),
    db.execute(sql`select method, source_resolution, count(*)::int as n, avg((metrics->>'concatMs')::numeric) as concat_ms, avg((metrics->>'ffmpegMs')::numeric) as ffmpeg_ms, avg((metrics->>'totalMs')::numeric) as total_ms,
        count(*) filter (where fallback_reason is not null)::int as fell_back
      from video_compilations where status = 'completed' and updated_at >= ${since} group by method, source_resolution`),
    db.execute(sql`select count(distinct p)::int as n from (
        select s.video_project_id as p from video_generations g join video_screens s on s.id = g.video_screen_id where g.status in ('queued','submitting','pending','processing','downloading')
        union select s.video_project_id from generation_upscales u join video_generations g on g.id = u.video_generation_id join video_screens s on s.id = g.video_screen_id where u.status in ('queued','submitting','pending','processing','downloading')
        union select video_project_id from video_compilations where status in ('pending','processing')
        union select video_project_id from prompt_generation_tasks where status in ('pending','processing')) x`),
  ]);
  return NextResponse.json({
    windowDays: days,
    jobs: { ...counts, queued: counts.queued ?? 0, atProvider: inFlight, oldestQueuedWaitMs: num(rowsOf(queue)[0]?.oldest_wait_ms) },
    capacity: { maxInFlight: limits.maxInFlight, utilisation: Math.round((inFlight / limits.maxInFlight) * 100) / 100, submitConcurrency: limits.submitConcurrency, pollConcurrency: limits.pollConcurrency, downloadConcurrency: limits.downloadConcurrency },
    reliability: rowsOf(retried)[0] ?? {},
    completedPerDay: rowsOf(daily),
    stageAverages: rowsOf(perStage).map((r) => ({ model: r.model, resolution: r.resolution, videos: num(r.n), queueWaitMs: num(r.queue_wait_ms), submitMs: num(r.submit_ms), providerMs: num(r.provider_ms), downloadMs: num(r.download_ms), uploadMs: num(r.upload_ms), pollsPerVideo: num(r.polls_per_video) })),
    projects: rowsOf(projects).map((r) => ({ projectId: r.project_id, createToScene1ReadyMs: num(r.create_to_scene1_ms), scene1ApprovalToRestReadyMs: num(r.approval_to_rest_ms), createToAllReadyMs: num(r.create_to_all_ms), createToFinalReadyMs: num(r.create_to_final_ms) })),
    upscaling: (() => { const r = rowsOf(upscales)[0] ?? {}; return { completed: num(r.completed), failed: num(r.failed), retried: num(r.retried), active: num(r.active), queueWaitMs: num(r.queue_wait_ms), providerMs: num(r.provider_ms), downloadMs: num(r.download_ms), uploadMs: num(r.upload_ms) }; })(),
    compilations: rowsOf(compiles).map((r) => ({ method: r.method, sourceResolution: r.source_resolution, compilations: num(r.n), concatMs: num(r.concat_ms), ffmpegMs: num(r.ffmpeg_ms), totalMs: num(r.total_ms), fellBackToFfmpeg: num(r.fell_back) })),
    concurrentActiveProjects: num(rowsOf(activeProjects)[0]?.n),
    scriptAnalysis: { averageMs: num(rowsOf(analysis)[0]?.avg_ms), samples: num(rowsOf(analysis)[0]?.n) },
  });
}
