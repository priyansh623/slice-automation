// LOCAL V1 with the existing Soma integrations. No secret is copied into any file or printed:
//  - Anthropic, useapi and the Flow account are read from the main app's own env file, only those names;
//  - if the main app has no readable Anthropic key, the one in the sibling soma-workflow project is used (approved by the owner);
//  - R2 settings come from the linked Vercel project through `vercel env run`, only the five R2 names.
// Database and sign-in stay local. Usage: node local/connected.mjs verify | web | worker | validate-omni <image> | broll-skill <project> [--dry]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname; const V1 = path.dirname(HERE);
const MAIN = process.env.SOMA_MAIN_DIR || path.join(V1, '..', 'soma-slice-automation');
const FROM_FILE = ['ANTHROPIC_API_KEY', 'USEAPI_TOKEN', 'GOOGLE_FLOW_EMAIL'];
const FROM_VERCEL = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_VIDEOS', 'R2_BUCKET_UPLOADS'];
const parse = (file) => Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim().replace(/^(["'])(.*)\1$/, '$2')]));

const [first, second] = process.argv.slice(2);
if (first !== '--inner') {
  // Vercel gives its child every production variable; the child below keeps only the five R2 ones.
  const p = spawn('vercel', ['env', 'run', '-e', 'production', '--cwd', MAIN, '--', process.execPath, path.join(HERE, 'connected.mjs'), '--inner', first ?? 'verify', ...process.argv.slice(3)], { stdio: 'inherit' });
  p.on('exit', (code) => process.exit(code ?? 1));
} else {
  const main = parse(path.join(MAIN, '.env.local'));
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'SHELL'].map((k) => [k, process.env[k] ?? '']));
  Object.assign(env, parse(path.join(HERE, 'env')));                                   // local database, local sign-in
  for (const k of FROM_FILE) if (main[k]) env[k] = main[k];
  const sibling = path.join(V1, '..', 'soma-workflow', '.env.local');
  if (!main.ANTHROPIC_API_KEY && fs.existsSync(sibling)) { const k = parse(sibling).ANTHROPIC_API_KEY; if (k) env.ANTHROPIC_API_KEY = k; }
  for (const k of FROM_VERCEL) if (process.env[k]) env[k] = process.env[k];
  if (process.env.WORKER_ROLES) env.WORKER_ROLES = process.env.WORKER_ROLES;
  // Values that cannot be read back from Vercel ("sensitive") can be put by their owner in local/secrets.env, which is never committed.
  const own = path.join(HERE, 'secrets.env');
  if (fs.existsSync(own)) { const s = parse(own); for (const k of [...FROM_FILE, ...FROM_VERCEL]) if (s[k]) env[k] = s[k]; }
  Object.assign(env, {
    DATABASE_URL: 'postgres://localhost:54329/soma_real', SOMA_DEV_DATABASE_URL: 'postgres://localhost:54329/soma_real', DATABASE_DIRECT_URL: 'postgres://localhost:54329/soma_real',
    SOMA_REAL_PROVIDERS: 'true', MOCK_USEAPI: '', SOMA_LOCAL_FLOW_URL: '', ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    R2_KEY_PREFIX: 'v1-local/', STORAGE_WRITE_PROVIDER: 'r2', STORAGE_WRITE_PROVIDER_BROLL: 'r2', STORAGE_FAILOVER: 'off',
    IDENTITY_PROVIDER: 'useapi-nano-banana-pro',
    V1_AUTO_EDIT: 'true', ...(process.env.V1_AUTO_CHARACTER_BROLL ? { V1_AUTO_CHARACTER_BROLL: process.env.V1_AUTO_CHARACTER_BROLL } : {}),
    // Nothing paid can be sent until a number is given on the command line.
    SOMA_MAX_PAID_REQUESTS: process.env.SOMA_MAX_PAID_REQUESTS ?? '0', SOMA_MAX_MODEL_REQUESTS: process.env.SOMA_MAX_MODEL_REQUESTS ?? '0',
  });
  const missing = [...FROM_FILE, ...FROM_VERCEL].filter((k) => !env[k] || ['mock', 'local'].includes(env[k]));
  console.log(`[connected] settings found: ${[...FROM_FILE, ...FROM_VERCEL].filter((k) => !missing.includes(k)).join(', ') || 'none'}`);
  if (missing.length) console.log(`[connected] missing: ${missing.join(', ')}`);
  if (second === 'verify') { Object.assign(process.env, env); await import('./verify.mjs'); }
  else {
    const cmd = second === 'r2-get' ? ['node_modules/.bin/tsx', ['local/r2-get.ts', ...process.argv.slice(4)]] : second === 'r2-check' ? ['node_modules/.bin/tsx', ['local/r2-check.ts']] : second === 'validate-omni' ? ['node_modules/.bin/tsx', ['local/validate-omni.ts', ...process.argv.slice(4)]] : second === 'edit-demo' ? ['node_modules/.bin/tsx', ['local/edit-demo.ts']]: second === 'seed-multi' ? ['node_modules/.bin/tsx', ['local/seed-multi.ts']]: second === 'fetch-video' ? ['node_modules/.bin/tsx', ['local/fetch-video.ts', ...process.argv.slice(4)]]: second === 'short-cut' ? ['node_modules/.bin/tsx', ['local/short-cut.ts']]: second === 'char-sheet' ? ['node_modules/.bin/tsx', ['local/char-sheet.ts']]: second === 'lookalike' ? ['node_modules/.bin/tsx', ['local/lookalike.ts']]: second === 'broll-skill' ? ['node_modules/.bin/tsx', ['local/broll-skill.ts', ...process.argv.slice(4)]]: second === 'worker' ? ['node_modules/.bin/tsx', ['src/worker/index.ts']] : ['node_modules/.bin/next', ['dev', '--hostname', '127.0.0.1', '--port', '3100']];
    const p = spawn(cmd[0], cmd[1], { cwd: V1, env, stdio: 'inherit' });
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => p.kill(s));
    p.on('exit', (code) => process.exit(code ?? 1));
  }
}
