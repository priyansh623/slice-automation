import { NextRequest, NextResponse } from 'next/server';
import { asc, desc, isNull } from 'drizzle-orm';
import { db } from '@/db';
import { skills } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';
import { checkSkill } from '@/lib/skills/check';

/** The skills people can choose. ?names=1 leaves the texts out (for the New project form). */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const rows = await db.select().from(skills).where(isNull(skills.archivedAt)).orderBy(desc(skills.isDefault), asc(skills.id));
  if (new URL(req.url).searchParams.get('names')) return NextResponse.json({ skills: rows.map((s) => ({ key: s.key, name: s.name, isDefault: s.isDefault })) });
  return NextResponse.json({ skills: rows });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const input = checkSkill(await req.json().catch(() => null));
  if ('error' in input) return NextResponse.json(input, { status: 422 });
  const now = Date.now();
  const [row] = await db.insert(skills).values({ ...input, key: `s${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`, updatedBy: auth.user.email ?? null, createdAt: now, updatedAt: now }).returning();
  return NextResponse.json(row, { status: 201 });
}
