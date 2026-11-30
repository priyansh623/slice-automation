/** Sound of a scene video: samples, loudness over time, and speech-to-text with word times (Whisper, run on this machine; no paid service). */
import { spawnSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

export const SAMPLE_RATE = 16_000;
export const FRAME_MS = 20;

export function decodePcm(file: string): Float32Array {
  const r = spawnSync(ffmpegPath!, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'], { maxBuffer: 1 << 28, timeout: 60_000 });
  if (r.status !== 0 || !r.stdout?.length) throw new Error(`The video has no readable sound: ${r.stderr?.toString().slice(-200) ?? ''}`);
  const bytes = Uint8Array.from(r.stdout);
  return new Float32Array(bytes.buffer, 0, Math.floor(bytes.length / 4));
}

/** RMS level of each 20 ms of sound. */
export function frameLevels(pcm: Float32Array): number[] {
  const size = (SAMPLE_RATE * FRAME_MS) / 1000;
  const out: number[] = [];
  for (let i = 0; i + size <= pcm.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += pcm[j] * pcm[j];
    out.push(Math.sqrt(sum / size));
  }
  return out;
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
/** Above this a frame counts as sound worth keeping. Relative to the clip itself, so a quiet recording is not read as silence. */
export function quietThreshold(levels: number[]): number {
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = quantile(sorted, 0.1);
  const speech = quantile(sorted, 0.9);
  return Math.max(0.002, Math.min(floor * 3, speech * 0.25), speech * 0.06);
}

export interface Word { text: string; startMs: number; endMs: number }
export type Transcriber = (pcm: Float32Array) => Promise<Word[]>;

type Asr = (pcm: Float32Array, opts: Record<string, unknown>) => Promise<{ chunks?: Array<{ text: string; timestamp: [number, number | null] }> }>;
let model: Promise<Asr> | null = null;

function loadModel(): Promise<Asr> {
  model ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = process.env.SPEECH_MODEL_DIR || './local/data/models';
    return (await pipeline('automatic-speech-recognition', process.env.SPEECH_MODEL || 'onnx-community/whisper-small_timestamped', { dtype: 'q8' })) as unknown as Asr;
  })().catch((err) => { model = null; throw err; });
  return model;
}

/** Eagerly load the Whisper model so the first transcription job has no cold-start penalty. */
export async function preloadWhisper(): Promise<void> {
  try { await loadModel(); console.log('[worker] Whisper model loaded.'); }
  catch (err) { console.warn('[worker] Whisper preload failed — will retry on first use:', err); }
}

export const whisperTranscriber: Transcriber = async (pcm) => {
  const r = await (await loadModel())(pcm, { return_timestamps: 'word', task: 'transcribe', language: process.env.SPEECH_LANGUAGE || 'en', ...(pcm.length > SAMPLE_RATE * 29 ? { chunk_length_s: 29 } : {}) });
  return (r.chunks ?? []).map((c) => ({ text: c.text.trim(), startMs: Math.round(c.timestamp[0] * 1000), endMs: Math.round((c.timestamp[1] ?? c.timestamp[0]) * 1000) })).filter((w) => w.text);
};
