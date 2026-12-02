/**
 * The finished video, made with FFmpeg. One scene per process (so memory does not grow with the number of scenes), each cut, brought to 720x1280/30
 * and cleaned and levelled; the scenes are then joined without re-encoding the picture, and B-roll is drawn on top by the existing compositor.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { compositeOverlaysSync, probeClip, type CompositeOverlay } from '../../worker/compilation-overlay';
import { runWithKillTimeout } from '../../worker/ffmpeg-utils';
import type { Segment } from './pauses';

export const LOUDNESS_LUFS = -16;
const TIMEOUT_MS = 5 * 60_000;
const s = (ms: number) => (ms / 1000).toFixed(6);

function ffmpeg(args: string[], what: string, timeoutMs = TIMEOUT_MS): string {
  const r = runWithKillTimeout(ffmpegPath!, ['-y', '-nostdin', '-nostats', ...args], timeoutMs);
  if (r.timedOut || r.spawnError || r.status !== 0) throw new Error(`FFmpeg failed while ${what}: ${(r.spawnError ?? (r.timedOut ? 'timed out' : r.stderr)).toString().slice(-500)}`);
  return r.stderr.toString();
}

/** Gentle on purpose: rumble, clicks and a little steady noise. */
const CLEAN = 'highpass=f=70,adeclick,afftdn=nr=6:nf=-45';

function cutGraph(segments: Segment[], audio: string): string {
  const parts = segments.flatMap((g, i) => [
    `[0:v]trim=${s(g.startMs)}:${s(g.endMs)},setpts=PTS-STARTPTS[v${i}]`,
    // A few milliseconds of fade at every cut, so a join never clicks.
    `[0:a]atrim=${s(g.startMs)}:${s(g.endMs)},asetpts=PTS-STARTPTS,afade=t=in:d=0.012,afade=t=out:st=${s(Math.max(0, g.endMs - g.startMs - 12))}:d=0.012[a${i}]`,
  ]);
  return [...parts, `${segments.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${segments.length}:v=1:a=1[vc][ac]`,
    `[vc]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=30,format=yuv420p[vout]`, `[ac]${audio}[aout]`].join(';');
}

export interface SceneRender { file: string; durationMs: number; inputLufs: number | null }

/** Two passes: measure the cut and cleaned sound, then level it to the same loudness as every other scene. */
export function renderScene(input: string, output: string, segments: Segment[]): SceneRender {
  const target = `loudnorm=I=${LOUDNESS_LUFS}:TP=-1.5:LRA=11`;
  const log = ffmpeg(['-i', input, '-filter_complex', cutGraph(segments, `${CLEAN},${target}:print_format=json`), '-map', '[vout]', '-map', '[aout]', '-f', 'null', '-'], 'measuring a scene');
  const json = log.match(/\{[^{}]*"input_i"[^{}]*\}/);
  const m = json ? (JSON.parse(json[0]) as Record<string, string>) : null;
  const usable = m && Number.isFinite(Number(m.input_i)) && Number.isFinite(Number(m.input_tp));
  const level = usable ? `${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true` : target;
  // Both streams are cut to the same segments, so the output is stopped at their length. -shortest stopped it when the picture finished while
  // loudnorm still held back ~3 s of sound, which on the worker's slower CPU cut takes' sound short (a scene went silent midway).
  const keptSeconds = s(segments.reduce((n, g) => n + (g.endMs - g.startMs), 0));
  ffmpeg(['-loglevel', 'error', '-i', input, '-filter_complex', cutGraph(segments, `${CLEAN},${level},aresample=48000`), '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-crf', '19', '-preset', 'veryfast', '-threads', '2', '-c:a', 'pcm_s16le', '-ac', '2', '-t', keptSeconds, output], 'cutting a scene');
  const info = probeClip(output);
  // A scene whose sound ends before its picture would play silent: refuse it rather than pass it on.
  if (!info.hasAudio || (info.audioDurationSec ?? 0) < info.durationSec - 0.25) throw new Error(`FFmpeg failed while cutting a scene: the sound is ${(info.audioDurationSec ?? 0).toFixed(2)} s but the picture ${info.durationSec.toFixed(2)} s`);
  return { file: output, durationMs: Math.round(info.durationSec * 1000), inputLufs: usable ? Number(m.input_i) : null };
}

/** A cut scene as a web video (H.264 + AAC MP4): the edit keeps uncompressed sound, which browsers play unreliably. The picture is copied as is. */
export function toWebPreview(input: string, output: string): void {
  ffmpeg(['-loglevel', 'error', '-i', input, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output], 'making the scene preview', 60_000);
}

export function joinScenes(files: string[], output: string): void {
  const list = `${output}.txt`;
  fs.writeFileSync(list, files.map((f) => `file '${path.resolve(f).replace(/'/g, "'\\''")}'`).join('\n'));
  // The sound is padded to exactly the pictures' length and the output stopped there. An open-ended apad with -shortest never ended on the Linux
  // FFmpeg build (the join ran into its timeout, freezing the worker); a fixed length cannot run on.
  const total = s(files.reduce((ms, f) => ms + Math.round(probeClip(f).durationSec * 1000), 0));
  ffmpeg(['-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-filter_complex', `[0:a]apad=whole_dur=${total}[a]`, '-map', '0:v', '-map', '[a]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-t', total, '-movflags', '+faststart', output], 'joining the scenes', 60_000 + files.length * 15_000);
  fs.rmSync(list, { force: true });
}

export function addBroll(base: string, output: string, overlays: CompositeOverlay[], crf: number): void {
  if (overlays.length) compositeOverlaysSync(base, output, overlays, crf, TIMEOUT_MS);
  else fs.copyFileSync(base, output);
}

export interface QualityCheck { name: string; ok: boolean; detail: string }
/** What can be measured about the finished file. Black is a failure; a long still picture is only reported (a UGC shot can be very still). */
export function checkFinal(file: string, expectedMs: number): { ok: boolean; checks: QualityCheck[]; warnings: string[] } {
  const checks: QualityCheck[] = [];
  const warnings: string[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const info = probeClip(file);
  add('picture and sound', info.hasAudio, `${info.width}x${info.height}, ${Math.round(info.fps)} fps, audio ${info.audioCodec ?? 'missing'}`);
  add('size', info.width === 720 && info.height === 1280, `${info.width}x${info.height}`);
  add('duration', Math.abs(info.durationSec * 1000 - expectedMs) <= 500, `${info.durationSec.toFixed(2)} s, expected ${(expectedMs / 1000).toFixed(2)} s`);
  const drift = Math.abs((info.audioDurationSec ?? 0) - info.durationSec);
  add('sound matches picture', info.hasAudio && drift <= 0.15, `${Math.round(drift * 1000)} ms apart`);
  const log = ffmpeg(['-v', 'info', '-i', file, '-vf', 'blackdetect=d=0.15:pix_th=0.05,freezedetect=n=-60dB:d=2', '-af', 'ebur128', '-f', 'null', '-'], 'checking the finished video');
  const black = log.match(/black_start:[\d.]+/g) ?? [];
  add('no black picture', black.length === 0, black.join(', ') || 'none found');
  if (/freeze_start/.test(log)) warnings.push('A picture stays still for more than 2 seconds somewhere.');
  const loudness = [...log.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
  add('loudness', !!loudness && Math.abs(Number(loudness[1]) - LOUDNESS_LUFS) <= 3, loudness ? `${loudness[1]} LUFS` : 'not measured');
  return { ok: checks.every((c) => c.ok), checks, warnings };
}
