// LOCAL ONLY. Failure and recovery drills against the running web app, the stand-ins and a worker this script starts and kills. No real provider.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import postgres from 'postgres';

const APP = 'http://127.0.0.1:3100'; const SB = 'http://127.0.0.1:54321';
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) { const m = line.match(/^([A-Z0-9_]+)=(.*)$/); if (m) process.env[m[1]] = m[2]; }
if (process.env.MOCK_USEAPI !== 'true' || process.env.SOMA_REAL_PROVIDERS) throw new Error('Drills only run against the stand-ins.');
const sql = postgres(process.env.DATABASE_URL, { max: 2 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = await (await fetch(`${SB}/auth/v1/token`, { method: 'POST' })).json();
const cookie = `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
const api = async (path, method = 'GET', body) => { const r = await fetch(`${APP}/api/v1${path}`, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const control = async (faults) => (await fetch(`${SB}/control`, faults ? { method: 'POST', body: JSON.stringify(faults) } : {})).json();

let worker;
const startWorker = () => { worker = spawn('node_modules/.bin/tsx', ['src/worker/index.ts'], { env: process.env, stdio: ['ignore', fs.openSync('local/data/worker.log', 'a'), fs.openSync('local/data/worker.log', 'a')], detached: true }); };
const killWorker = async (signal = 'SIGKILL') => { if (worker) { try { process.kill(-worker.pid, signal); } catch {} worker = null; await sleep(1500); } };
const until = async (what, fn, ms = 90_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(1000); } };
const gens = (pid) => sql`select g.id, g.status, g.params, g.error_message, s.screen_number from video_generations g join video_screens s on s.id = g.video_screen_id where s.video_project_id = ${pid} and s.screen_number > 0 order by g.id`;
const cuts = (pid) => sql`select id, status, kind, error_message from video_compilations where video_project_id = ${pid} order by id`;
const results = [];
const quiet = () => until('earlier work to finish', async () => (await sql`select count(*)::int as n from video_generations where status in ('queued','submitting','pending','processing','downloading')`)[0].n === 0, 150_000);
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`); };

async function project(name) {
  const init = (await api('/uploads/init?contentType=image%2Fpng')).body;
  await fetch(init.signedUploadUrl, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  const r = await api('/video-projects', 'POST', { name, originalScript: 'I used to scroll my phone in bed until late. Last month I picked up this new card. At the cafe I just tapped and paid. Now I show it to everyone.', baseImagePath: init.path, skillVersion: 'v2' });
  return r.body.id;
}
const scene1Done = (pid) => until('scene 1 takes', async () => { const g = await gens(pid); return g.length >= 3 && g.every((x) => ['completed', 'failed', 'submit_unknown'].includes(x.status)) && g; });
const approve = async (pid) => { const g = (await gens(pid)).find((x) => x.status === 'completed'); return api(`/video-projects/${pid}/screens/1/approve`, 'POST', { generationId: g.id }); };

try {
  await control({ failVideos: 0, dropSubmits: 0, busySubmits: 0, failConcats: 0, submitDelayMs: 0 });
  startWorker();

  // 1. Rate limit on submission: the take waits and is sent again; nothing is duplicated.
  await quiet();
  await control({ busySubmits: 1 });
  let before = (await control()).submits;
  const a = await project('Drill rate limit');
  let g = await scene1Done(a);
  check('rate limit: all three takes finish, three accepted submissions', g.length === 3 && g.every((x) => x.status === 'completed') && (await control()).submits - before === 3, `${g.map((x) => x.status)}`);

  // 2. Double approval: one production plan, one set of scene videos.
  before = (await control()).submits;
  const twice = await Promise.all([approve(a), approve(a)]);
  await until('first cut', async () => (await cuts(a)).find((c) => c.status === 'completed'), 150_000);
  const plans = await sql`select count(*)::int as n from prompt_generation_tasks where video_project_id = ${a} and task_type = 'plan_remaining'`;
  check('double approve: one plan, three scene videos, one first cut', plans[0].n === 1 && (await control()).submits - before === 3 && (await cuts(a)).length === 1, `answers ${twice.map((x) => x.status)}`);

  // 3. Provider failure on one scene: retried automatically and recovers.
  const b = await project('Drill provider failure');
  await scene1Done(b);
  await control({ failVideos: 1 });
  await approve(b);
  await until('first cut after retry', async () => (await cuts(b)).find((c) => c.status === 'completed'), 150_000);
  g = await gens(b);
  check('provider failure: failed take retried once and the cut completes', g.filter((x) => x.status === 'failed').length === 1 && g.filter((x) => x.params?.attempt === 2).length === 1, `${g.length} generations`);

  // 4. Lost response: not sent again by itself; the person confirms.
  await control({ dropSubmits: 1 });
  before = (await control()).submits;
  const c = await project('Drill lost response');
  g = await scene1Done(c);
  await sleep(12_000);
  const unknown = g.find((x) => x.status === 'submit_unknown');
  check('lost response: marked not confirmed and never resent', !!unknown && (await control()).submits - before === 3);
  if (unknown) {
    const no = await api(`/video-projects/${c}/generations/${unknown.id}/retry`, 'POST', { confirmDuplicate: false });
    const yes = await api(`/video-projects/${c}/generations/${unknown.id}/retry`, 'POST', { confirmDuplicate: true });
    check('lost response: retry needs explicit confirmation', no.status >= 400 && yes.status < 300, `${no.status}/${yes.status}`);
  }

  // 5. Worker killed while a submission is in flight, then restarted.
  await quiet();
  await control({ submitDelayMs: 6000 });
  before = (await control()).submits;
  const d = await project('Drill worker killed');
  await until('a submission in flight', async () => (await gens(d)).some((x) => x.status === 'submitting'));
  await killWorker();
  const atKill = (await control()).submits - before;
  await control({ submitDelayMs: 0 });
  startWorker();
  await sleep(45_000);
  g = await gens(d);
  const sent = (await control()).submits - before;
  check('worker killed mid-submit: nothing is sent twice', sent <= 3 && g.length === 3, `sent before kill ${atKill}, total ${sent}, states ${g.map((x) => x.status)}`);
  check('worker killed mid-submit: interrupted requests are surfaced, not lost', g.every((x) => ['completed', 'submit_unknown'].includes(x.status)), `${g.map((x) => x.status)}`);

  // 6. Worker killed after submission: jobs are picked up again.
  before = (await control()).submits;
  const e = await project('Drill restart while polling');
  await until('three accepted', async () => (await gens(e)).filter((x) => ['pending', 'processing', 'downloading', 'completed'].includes(x.status)).length === 3);
  await killWorker();
  startWorker();
  g = await scene1Done(e);
  check('restart while generating: same jobs finish, none resubmitted', g.every((x) => x.status === 'completed') && (await control()).submits - before === 3, `${g.map((x) => x.status)}`);

  // 7. The provider's join fails: the app falls back to FFmpeg and still makes the video.
  await control({ failConcats: 5 });
  await approve(e);
  const made = await until('assembly', async () => (await cuts(e)).find((x) => x.status === 'completed' || x.status === 'failed'), 200_000);
  const [how] = await sql`select count(*)::int as n from video_compilations where id = ${made.id} and status = 'completed'`;
  check('provider join fails: video still assembled by the FFmpeg fallback', how.n === 1 && (await control()).concats > 0);
  await control({ failConcats: 0 });

  // 8. Held regeneration approved twice at once: queued once.
  const [screen] = await sql`select id from video_screens where video_project_id = ${a} and screen_number = 2`;
  await api(`/video-projects/${a}/pending`, 'POST', { stage: { screenId: screen.id, durationSeconds: 5 } });
  const changes = (await api(`/video-projects/${a}/pending`)).body.changes;
  const count = (await gens(a)).length;
  const answers = await Promise.all([1, 2].map(() => api(`/video-projects/${a}/pending`, 'POST', { approve: changes })));
  check('approval pressed twice: one generation', (await gens(a)).length - count === 1, `answers ${answers.map((x) => x.status)}`);
} catch (err) {
  console.log('STOPPED:', err.message);
} finally {
  await control({ failVideos: 0, dropSubmits: 0, busySubmits: 0, failConcats: 0, submitDelayMs: 0 });
  await killWorker('SIGTERM');
  console.log(`${results.filter((r) => r.ok).length}/${results.length} passed`);
  await sql.end();
}
