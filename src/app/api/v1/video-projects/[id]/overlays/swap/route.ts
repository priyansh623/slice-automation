import { NextRequest, NextResponse } from 'next/server';
import { swapOverlays } from '@/lib/overlays/service';
import { intOrUndef, overlayErrorResponse, overlayGuard } from '@/lib/overlays/route-helpers';

// Swaps the library clips of two overlays, both or neither. Body: { a: { overlayId, brollClipId }, b: { ... } } as currently shown.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await overlayGuard(params);
  if (g instanceof NextResponse) return g;
  const body = (await req.json().catch(() => ({}))) as { a?: Record<string, unknown>; b?: Record<string, unknown> };
  const [a, b] = [body.a, body.b].map((x) => ({ overlayId: intOrUndef(x?.overlayId), brollClipId: intOrUndef(x?.brollClipId) }));
  if (a.overlayId === undefined || a.brollClipId === undefined || b.overlayId === undefined || b.brollClipId === undefined) return NextResponse.json({ error: 'a and b required' }, { status: 400 });
  try {
    await swapOverlays(g.projectId, a as { overlayId: number; brollClipId: number }, b as { overlayId: number; brollClipId: number });
    return NextResponse.json({ ok: true });
  } catch (err) { return overlayErrorResponse(err); }
}
