import { NextRequest, NextResponse } from 'next/server';
import { pickerPage, PICKER_PAGE_SIZE } from '@/lib/broll-picker';
import { overlayGuard } from '@/lib/overlays/route-helpers';

// One page of the Generic B-roll library for this project's picker (20 by default): the clips the script or the chosen scene points to first, searched
// and filtered by the server. Reading it selects nothing, creates nothing and starts nothing.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await overlayGuard(params);
  if (g instanceof NextResponse) return g;
  const sp = new URL(req.url).searchParams;
  const int = (k: string): number | null => { const v = parseInt(sp.get(k) ?? '', 10); return Number.isInteger(v) ? v : null; };
  const page = Math.max(1, int('page') ?? 1);
  const pageSize = Math.min(60, Math.max(1, int('pageSize') ?? PICKER_PAGE_SIZE));
  return NextResponse.json(await pickerPage(g.projectId, { page, pageSize, q: (sp.get('q') ?? '').trim().slice(0, 120), categoryId: int('categoryId'), screenId: int('screenId') }));
}
