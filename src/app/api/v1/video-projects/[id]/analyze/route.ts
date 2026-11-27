import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/db';
import { videoProjects } from '@/db/schema.pg';
import { createClient } from '@/lib/supabase/server';
import { eq } from 'drizzle-orm';

export const maxDuration = 60;
import { AnalysisBlocked, runScriptAnalysis } from '@/services/script-analysis';
import { isVideoProjectDeleted } from '@/lib/project-deletion';

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id } = await params;
  const projectId = parseInt(id, 10);
  if (isNaN(projectId)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });
  // A deleted project answers like one that never existed: nothing can be read from it or queued for it.
  if (await isVideoProjectDeleted(projectId)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const [exists] = await db.select({ id: videoProjects.id }).from(videoProjects).where(eq(videoProjects.id, projectId)).limit(1);
  if (!exists) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  try {
    const { screens, possibleTypos } = await runScriptAnalysis(projectId);
    return NextResponse.json({ screens, possibleTypos });
  } catch (err) {
    if (err instanceof AnalysisBlocked) return NextResponse.json({ error: err.message }, { status: 409 });
    throw err;
  }
}
