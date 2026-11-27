import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { screenPromptVersions, videoScreens } from '@/db/schema.pg';
import { requireProject, requireUser } from '@/lib/api-auth';
import { parseSections, PROMPT_SECTIONS, replaceSection, type PromptSection } from '@/lib/prompt-sections';
import { saveManualPromptEdit } from '@/services/video-workflow';

type Ctx = { params: Promise<{ id: string; n: string }> };
async function latestPrompt(params: Ctx['params']) {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const { id, n } = await params;
  const projectId = parseInt(id, 10); const screenNumber = parseInt(n, 10);
  if (!Number.isInteger(projectId) || !Number.isInteger(screenNumber)) return NextResponse.json({ error: 'Invalid params' }, { status: 400 });
  const project = await requireProject(projectId); if (project instanceof NextResponse) return project;
  const [screen] = await db.select({ id: videoScreens.id }).from(videoScreens).where(and(eq(videoScreens.videoProjectId, projectId), eq(videoScreens.screenNumber, screenNumber))).limit(1);
  const [pv] = screen ? await db.select().from(screenPromptVersions).where(eq(screenPromptVersions.videoScreenId, screen.id)).orderBy(desc(screenPromptVersions.version)).limit(1) : [];
  if (!screen || !pv) return NextResponse.json({ error: 'No prompt for this scene' }, { status: 404 });
  return { screen, pv };
}

export async function GET(_req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const r = await latestPrompt(params); if (r instanceof NextResponse) return r;
  return NextResponse.json({ version: r.pv.version, sections: parseSections(r.pv.promptText) });
}

/** Changes one section and saves the whole prompt as a NEW version. `baseVersion` must be the version the person was editing. Generates nothing. */
export async function PUT(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const r = await latestPrompt(params); if (r instanceof NextResponse) return r;
  const body = (await req.json().catch(() => ({}))) as { section?: string; text?: unknown; baseVersion?: unknown };
  if (!PROMPT_SECTIONS.includes(body.section as PromptSection) || typeof body.text !== 'string' || !body.text.trim()) return NextResponse.json({ error: 'section and text required' }, { status: 400 });
  if (body.baseVersion !== r.pv.version) return NextResponse.json({ error: 'The prompt has changed since you opened it. Reload and edit again.' }, { status: 409 });
  const next = replaceSection(r.pv.promptText, body.section as PromptSection, body.text);
  if (next === null) return NextResponse.json({ error: `This prompt has no ${body.section} section. Edit the full prompt instead.` }, { status: 422 });
  if (next === r.pv.promptText) return NextResponse.json({ version: r.pv.version });
  return NextResponse.json({ version: (await saveManualPromptEdit(r.screen.id, next)).version });
}
