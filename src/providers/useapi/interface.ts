export interface VideoGenerationProvider {
  uploadReferenceImage(params: {
    imagePath: string;
    contentType: string;
    email: string;
  }): Promise<{ mediaGenerationId: string }>;

  submitGeneration(params: {
    prompt: string;
    model: string;
    referenceImageMediaId: string;  // sent as referenceImage_1 (R2V mode)
    duration: number;               // 4/6/8/10 for omni-flash; 8 only for Veo R2V
    aspectRatio: string;
    seed?: number;
    correlationId: string;
    /** '360p' | '720p' (Omni models). Omitted for models that do not take it. */
    resolution?: string;
  }): Promise<{ jobId: string; videoUrl?: string; mediaGenerationId?: string }>;

  pollJob(jobId: string): Promise<{
    status: 'created' | 'started' | 'completed' | 'failed';
    videoUrl?: string;
    outputMediaGenerationId?: string;
    remainingCredits?: number;
    errorMessage?: string;
    errorCode?: string;
    retryAfterMs?: number;
  }>;

  // Provider selects URL (signed or raw), handles auth, streams to a temp file under STORAGE_DIR.
  // Caller owns tempPath on return and is responsible for cleanup on any subsequent failure.
  downloadVideo(params: {
    jobId: string;
    signedUrl: string | null;
    outputMediaGenerationId: string | null;
    jobCompletedAt: number;
  }): Promise<{ tempPath: string; contentType: string }>;

  /**
   * Starts an upscale of a generated video (async: returns a job id at once; follow it with pollJob, which also returns the upscaled clip's media id and link).
   * Documented: POST /videos/upscale { mediaGenerationId, resolution: '720p' | '1080p' | '4K', async: true }. Needs a paid Google AI plan; 1080p is free up to 10 s
   * and 1 credit per second above that; the source must be 15 s or shorter.
   */
  upscaleVideo(params: { mediaGenerationId: string; resolution: '1080p' | '720p'; correlationId: string }): Promise<{ jobId: string }>;

  /**
   * Joins 2-10 generated clips (same aspect ratio, same Google account, in the order given) with the provider's concatenation endpoint and writes the MP4 to
   * `outputPath` WITHOUT holding the whole answer in memory (the answer is a base64 string of several MB per clip, decoded as it arrives).
   */
  concatenateVideos(params: { mediaGenerationIds: string[]; outputPath: string; trims?: Array<{ trimStartMs: number; trimEndMs: number } | undefined> }): Promise<{ bytes: number }>;
}

/** Nano Banana Pro image generation (POST /images is synchronous and paid). */
export interface ImageRequest { prompt: string; model: string; aspectRatio: string; count: number; reference_1: string; reference_2: string; replyRef: string }
