// LOCAL TESTING ONLY. Stands in for Supabase sign-in and storage, the video provider and the model, all on 127.0.0.1.
// Videos are test cards made with ffmpeg. Nothing here leaves this machine or costs anything.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const PORT = 54321;
const ROOT = path.join(import.meta.dirname, 'data');
const FILES = path.join(ROOT, 'storage'); const MEDIA = path.join(ROOT, 'media');
fs.mkdirSync(FILES, { recursive: true }); fs.mkdirSync(MEDIA, { recursive: true });
const BASE = `http://127.0.0.1:${PORT}`;
const USER = { id: '00000000-0000-4000-8000-000000000001', aud: 'authenticated', role: 'authenticated', email: 'local@soma.test', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = () => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: USER.id, email: USER.email, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 86400 })}.local`;
const session = () => ({ access_token: token(), token_type: 'bearer', expires_in: 86400, expires_at: Math.floor(Date.now() / 1000) + 86400, refresh_token: 'local-refresh', user: USER });

const safe = (rel) => { const p = path.resolve(FILES, rel); if (!p.startsWith(FILES + path.sep)) throw new Error('bad path'); return p; };
const TYPES = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const typeOf = (p) => TYPES[p.split('.').pop().toLowerCase()] ?? 'application/octet-stream';

const jobs = new Map();
// Fault switches for drills: POST /control {failVideos, dropSubmits, busySubmits, failConcats, submitDelayMs}; GET /control reports what was asked.
const faults = { failVideos: 0, dropSubmits: 0, busySubmits: 0, failConcats: 0, submitDelayMs: 0 };
const seen = { submits: 0, concats: 0 };
const take = (k) => (faults[k] > 0 ? (faults[k]--, true) : false);
function makeVideo(file, seconds, hue) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=360x640:r=24:d=${seconds},hue=h=${hue}`, '-f', 'lavfi', '-i', `sine=frequency=${220 + hue}:duration=${seconds}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file]);
}

/** Deterministic stand-in answers, chosen from what the app asked for. */
function modelAnswer(system, text) {
  const script = (text.match(/(?:Full script|Changed script|Script):\n([\s\S]*?)(?:\n\n|$)/)?.[1] ?? text).trim();
  const sentences = (s) => s.match(/[^.!?]+[.!?]*/g)?.map((x) => x.trim()).filter(Boolean) ?? [s];
  const prompt = (d) => `**Scene**\nStand-in prompt for local testing.\n\n**Character**\nThe person in the reference image.\n\n**Dialogue**\n"${d}"\n\n**Expression**\nWarm and direct.\n\n**Audio**\nClear voice.`;
  if (text.includes('plan every remaining scene')) {
    const first = text.match(/Scene 1 dialogue \(approved\):\n([\s\S]*?)\n\nScene 1 prompt/)?.[1].trim() ?? '';
    const full = text.match(/Full script:\n([\s\S]*?)\n\nScene 1 dialogue/)?.[1].trim() ?? '';
    return JSON.stringify({ scenes: sentences(full).filter((s) => !first.includes(s)).map((d) => ({ dialogue: d, durationSeconds: 4, prompt: prompt(d) })) });
  }
  if (/breakdown|screens/i.test(system) && /json/i.test(system)) {
    const body = text.replace(/^[\s\S]*?script[^\n]*:\s*/i, '').trim() || script;
    return JSON.stringify({ screens: sentences(body).map((d, i) => ({ screenNumber: i + 1, dialogue: d, durationSeconds: 6, durationNote: null })), possibleTypos: [] });
  }
  if (/creative|emotional/i.test(system) && /json/i.test(system)) return JSON.stringify({ emotionalDirection: 'warm', performanceStyle: 'natural', voiceIdentity: 'calm' });
  return prompt(text.match(/Script for Scene \d+: "([\s\S]*?)"/)?.[1] ?? 'Hello.');
}

const read = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
/** supabase-js sends either the bytes or a multipart form; keep only the file's bytes. */
async function uploadedBytes(req) {
  const raw = await read(req);
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/')) return raw;
  const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
  for (const v of form.values()) if (typeof v !== 'string') return Buffer.from(await v.arrayBuffer());
  return Buffer.alloc(0);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE); const p = decodeURIComponent(url.pathname);
  res.setHeader('access-control-allow-origin', req.headers.origin ?? '*');
  res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,PUT,DELETE,HEAD,OPTIONS');
  res.setHeader('access-control-allow-credentials', 'true');
  const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const serve = (file) => {
    if (!fs.existsSync(file)) return json(404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    const size = fs.statSync(file).size; const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    const start = range?.[1] ? Number(range[1]) : 0; const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(range ? 206 : 200, { 'content-type': typeOf(file), 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  };
  const save = (rel, bytes) => { const f = safe(rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // Sign-in: any password for the one local user.
    if (p === '/auth/v1/token') return json(200, session());
    if (p === '/auth/v1/user') return req.headers.authorization?.endsWith('.local') ? json(200, USER) : json(401, { message: 'no session' });
    if (p === '/auth/v1/logout') { res.writeHead(204); return res.end(); }
    // Storage
    let m;
    if ((m = p.match(/^\/storage\/v1\/object\/upload\/sign\/(.+)$/))) {
      if (req.method === 'POST') return json(200, { url: `/object/upload/sign/${m[1]}?token=local` });
      save(m[1], await uploadedBytes(req)); return json(200, { Key: m[1] });
    }
    if ((m = p.match(/^\/storage\/v1\/object\/info\/(.+)$/))) { const f = safe(m[1]); return fs.existsSync(f) ? json(200, { size: fs.statSync(f).size, content_type: typeOf(f), etag: 'local' }) : json(404, { message: 'Object not found' }); }
    if ((m = p.match(/^\/storage\/v1\/object\/sign\/(.+)$/))) {
      if (req.method !== 'POST') return serve(safe(m[1]));
      const body = JSON.parse((await read(req)).toString() || '{}');
      if (body.paths) return json(200, body.paths.map((x) => ({ path: x, signedURL: `/object/sign/${m[1]}/${x}?token=local`, error: null })));
      return json(200, { signedURL: `/object/sign/${m[1]}?token=local` });
    }
    if ((m = p.match(/^\/storage\/v1\/object\/(?:authenticated\/|public\/)?([^/]+)\/?(.*)$/))) {
      const [, bucket, key] = m;
      if (req.method === 'DELETE') { for (const x of JSON.parse((await read(req)).toString() || '{}').prefixes ?? [key]) fs.rmSync(safe(`${bucket}/${x}`), { force: true }); return json(200, []); }
      if (req.method === 'POST' || req.method === 'PUT') { save(`${bucket}/${key}`, await uploadedBytes(req)); return json(200, { Key: `${bucket}/${key}` }); }
      return serve(safe(`${bucket}/${key}`));
    }
    if (p === '/control') { if (req.method === 'POST') Object.assign(faults, JSON.parse((await read(req)).toString())); return json(200, { ...faults, ...seen }); }
    // Video provider
    if (p.startsWith('/flow/assets/')) { await read(req); return json(200, { mediaGenerationId: { mediaGenerationId: `local-image-${randomUUID()}` } }); }
    if (p === '/flow/videos' && req.method === 'POST') {
      const body = JSON.parse((await read(req)).toString()); const id = randomUUID().slice(0, 8);
      if (take('busySubmits')) { res.writeHead(429, { 'retry-after': '3' }); return res.end('busy'); }
      seen.submits++;
      if (faults.submitDelayMs) await new Promise((r) => setTimeout(r, faults.submitDelayMs));
      if (take('dropSubmits')) return res.destroy();          // accepted, but the answer never arrives
      jobs.set(id, { seconds: body.duration, at: Date.now(), fail: take('failVideos') });
      console.log(`[stand-in] video job ${id}, ${body.duration}s`);
      return json(201, { jobid: id });
    }
    if ((m = p.match(/^\/flow\/jobs\/([\w-]+)$/))) {
      const job = jobs.get(m[1]); if (!job) return json(404, { error: 'unknown job' });
      if (Date.now() - job.at < 4000) return json(200, { status: 'started' });
      if (job.fail) return json(200, { status: 'failed', errorMessage: 'Provider failure (drill)' });
      const file = path.join(MEDIA, `${m[1]}.mp4`); if (!fs.existsSync(file)) makeVideo(file, job.seconds, (parseInt(m[1].slice(0, 4), 16) % 360));
      return json(200, { status: 'completed', response: { media: [{ videoUrl: `${BASE}/media/${m[1]}.mp4`, mediaGenerationId: `local-video-${m[1]}` }] } });
    }
    if (p === '/flow/videos/concatenate') {
      const { media } = JSON.parse((await read(req)).toString());
      seen.concats++;
      if (take('failConcats')) return json(500, { error: 'Join failed (drill)' });
      const list = path.join(MEDIA, `list-${randomUUID()}.txt`); const out = list.replace('.txt', '.mp4');
      fs.writeFileSync(list, media.map((x) => `file '${path.join(MEDIA, `${x.mediaGenerationId.replace('local-video-', '')}.mp4`)}'`).join('\n'));
      execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
      return json(200, { encodedVideo: fs.readFileSync(out).toString('base64') });
    }
    if ((m = p.match(/^\/media\/([\w-]+\.mp4)$/))) return serve(path.join(MEDIA, m[1]));
    // Model
    if (p.endsWith('/v1/messages')) {
      const body = JSON.parse((await read(req)).toString());
      const system = Array.isArray(body.system) ? body.system.map((b) => b.text).join('\n') : String(body.system ?? '');
      const last = body.messages.at(-1).content;
      const text = Array.isArray(last) ? last.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : String(last);
      return json(200, { id: 'msg_local', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: modelAnswer(system, text) }], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } });
    }
    console.log('[stand-in] unhandled', req.method, p); json(404, { message: 'not handled' });
  } catch (err) { console.error('[stand-in]', req.method, p, err.message); if (!res.headersSent) json(500, { message: err.message }); }
}).listen(PORT, '127.0.0.1', () => console.log(`[stand-in] listening on ${BASE}`));
