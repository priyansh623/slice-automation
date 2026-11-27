/**
 * Where a V1 project is, worked out by the database for the Projects list. The earlier workflow counts approved scenes; V1 approves only Scene 1 and
 * then the video, so it has its own states and counts the scenes that have a chosen take.
 */
import { sql, type SQL } from 'drizzle-orm';
import { videoCompilations, videoGenerations, videoProjects, videoScreens } from '../../db/schema.pg';

export type V1ListStatus = 'generating_scene1' | 'scene1_review' | 'in_production' | 'attention' | 'video_review' | 'exported' | 'export_outdated';
export const V1_NEEDS_ATTENTION: V1ListStatus[] = ['scene1_review', 'attention', 'video_review', 'export_outdated'];
export const V1_IN_PRODUCTION: V1ListStatus[] = ['generating_scene1', 'in_production'];

const mine = sql`${videoScreens.videoProjectId} = ${videoProjects.id} and ${videoScreens.screenNumber} > 0`;
const chosen = sql`coalesce(${videoScreens.selectedGenerationId}, ${videoScreens.approvedGenerationId})`;
/** Scenes that have the take that is in (or goes into) the video. */
export const v1ReadyScenes = sql<number>`(select count(*)::int from ${videoScreens} where ${mine} and ${chosen} is not null)`;

const videos = sql`${videoCompilations.videoProjectId} = ${videoProjects.id} and ${videoCompilations.kind} is distinct from 'export'`;
const lastVideo = (column: SQL) => sql`(select ${column} from ${videoCompilations} where ${videos} order by ${videoCompilations.id} desc limit 1)`;
const anyGeneration = (condition: SQL) => sql`exists (select 1 from ${videoGenerations} inner join ${videoScreens} on ${videoScreens.id} = ${videoGenerations.videoScreenId} where ${mine} and ${condition})`;
/** A scene with no chosen take whose newest generation failed or was not confirmed, with nothing else on the way. */
const stuckScene = sql`exists (select 1 from ${videoScreens} where ${mine} and ${chosen} is null
  and (select ${videoGenerations.status} from ${videoGenerations} where ${videoGenerations.videoScreenId} = ${videoScreens.id} order by ${videoGenerations.id} desc limit 1) in ('failed', 'submit_unknown'))`;

export const v1Status = sql<V1ListStatus>`(case
  when ${videoProjects.applyRequestedAt} is not null or ${lastVideo(sql`${videoCompilations.status}`)} in ('pending', 'processing') then 'in_production'
  when ${lastVideo(sql`${videoCompilations.status}`)} = 'failed' then 'attention'
  when ${lastVideo(sql`${videoCompilations.status}`)} = 'completed' then (case when ${lastVideo(sql`${videoCompilations.approvedAt}`)} is null then 'video_review' when ${lastVideo(sql`${videoCompilations.staleAt}`)} is not null then 'export_outdated' else 'exported' end)
  when ${videoProjects.productionStartedAt} is not null then (case when ${stuckScene} then 'attention' else 'in_production' end)
  when ${anyGeneration(sql`${videoGenerations.status} in ('queued', 'submitting', 'pending', 'processing', 'downloading')`)} then 'generating_scene1'
  when ${anyGeneration(sql`${videoGenerations.status} = 'completed'`)} then 'scene1_review'
  when ${stuckScene} then 'attention'
  else 'generating_scene1' end)`;
