/**
 * How an approved video becomes the exported file.
 *  'original' (V1, the default): the export IS the approved 720p compilation, downloaded unchanged. Nothing is rendered, upscaled or paid for.
 *  'upscale-takes': a later option (upscale each take, join again). Not validated and not to be enabled; see docs/v1-export-options.md.
 */
export type ExportStrategy = 'original' | 'upscale-takes';
export const exportStrategy = (env: Record<string, string | undefined> = process.env): ExportStrategy =>
  env.EXPORT_STRATEGY === 'upscale-takes' ? 'upscale-takes' : 'original';
