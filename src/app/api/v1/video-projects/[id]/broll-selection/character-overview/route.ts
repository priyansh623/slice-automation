import { NextRequest, NextResponse } from 'next/server';
import { generationReadiness } from '@/lib/studio/readiness';
import { listItems } from '@/lib/overlays/character';
import { videoGenerationReadiness } from '@/lib/overlays/readiness';
import { overlayGuard } from '@/lib/overlays/route-helpers';
import { readSelectionView } from '@/lib/overlays/selection';

// Everything the Character section of the Scenes screen needs, and nothing else: the scenes' ids / numbers / words, the picks, the pictures of the
// picked images, the Character items with their image and video state, and whether image / video generation can run. It does NOT read the whole
// composition (no overlays, no scene videos, no signed links for unrelated clips). Reading this never starts or charges anything.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const g = await overlayGuard(params);
  if (g instanceof NextResponse) return g;
  const [view, items, image, video] = await Promise.all([
    readSelectionView(g.projectId),
    listItems(g.projectId),
    generationReadiness().catch(() => null),
    videoGenerationReadiness().catch(() => ({ ready: false, provider: null, message: 'Video generation status is unavailable.' })),
  ]);
  return NextResponse.json({
    enabled: true, scenes: view.scenes, selection: view.selection, previews: { assets: view.assets }, items,
    videoGeneration: video,
    imageGeneration: image ? { ready: image.ready, provider: image.config.provider ?? null, message: image.message } : { ready: false, provider: null, message: 'Image generation status is unavailable.' },
  });
}
