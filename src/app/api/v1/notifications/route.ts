import { NextRequest, NextResponse } from 'next/server';
import { and, desc, inArray, isNull } from 'drizzle-orm';
import { db } from '@/db';
import { notifications } from '@/db/schema.pg';
import { requireUser } from '@/lib/api-auth';

/** Unread notices, newest first. Projects are shared across the workspace, so notices and their read state are too. */
export async function GET(): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  return NextResponse.json({ notifications: await db.select().from(notifications).where(isNull(notifications.readAt)).orderBy(desc(notifications.createdAt)).limit(30) });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireUser(); if (auth instanceof NextResponse) return auth;
  const body = (await req.json().catch(() => ({}))) as { ids?: unknown };
  const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x)).slice(0, 100) : [];
  if (ids.length) await db.update(notifications).set({ readAt: Date.now() }).where(and(inArray(notifications.id, ids), isNull(notifications.readAt)));
  return NextResponse.json({ ok: true });
}
