import { NextRequest, NextResponse } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { db } from '@/db';
import { skillRevisions, skills } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';
import { checkSkill } from '@/lib/skills/check';

type Ctx = { params: Promise<{ id: string }> };
const no = (error: string, status: number) => NextResponse.json({ error }, { status });

/** The earlier versions of one skill, newest first. */
export async function GET(_req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const id = parseInt((await params).id, 10);
  if (!Number.isInteger(id)) return no('Invalid id', 400);
  return NextResponse.json({ revisions: await db.select().from(skillRevisions).where(eq(skillRevisions.skillId, id)).orderBy(desc(skillRevisions.id)).limit(30) });
}

/** Saves an edit ({ name, content, clipLengths, updatedAt }), or { makeDefault: true }, or { archive: true }. The next prompt written uses it. */
export async function PUT(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const id = parseInt((await params).id, 10);
  if (!Number.isInteger(id)) return no('Invalid id', 400);
  const body = (await req.json().catch(() => ({}))) as { makeDefault?: boolean; archive?: boolean; updatedAt?: number };
  const input = body.makeDefault || body.archive ? null : checkSkill(body);
  if (input && 'error' in input) return NextResponse.json(input, { status: 422 });
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(skills).where(eq(skills.id, id)).for('update');
    if (!row || row.archivedAt) return no('Skill not found.', 404);
    const now = Date.now();
    const by = auth.user.email ?? null;
    if (body.makeDefault) {
      await tx.update(skills).set({ isDefault: false }).where(eq(skills.isDefault, true));
      await tx.update(skills).set({ isDefault: true }).where(eq(skills.id, id));
    } else if (body.archive) {
      if (row.isDefault) return no('This is the default skill. Make another one the default first.', 409);
      await tx.update(skills).set({ archivedAt: now, updatedBy: by }).where(eq(skills.id, id));
    } else if (input) {
      if (body.updatedAt !== row.updatedAt) return no(`${row.updatedBy ?? 'Someone'} saved this skill while you were editing. Copy your changes, reload the page and add them again.`, 409);
      await tx.insert(skillRevisions).values({ skillId: id, name: row.name, content: row.content, clipLengths: row.clipLengths, savedBy: row.updatedBy, createdAt: row.updatedAt });
      await tx.update(skills).set({ ...input, updatedBy: by, updatedAt: now }).where(eq(skills.id, id));
    }
    const [saved] = await tx.select().from(skills).where(eq(skills.id, id));
    return NextResponse.json(saved);
  });
}
