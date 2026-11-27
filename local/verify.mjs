// Read-only, free checks of the connected integrations. Prints statuses and a few non-secret facts only.
import { S3Client, HeadBucketCommand, ListObjectsV2Command, GetBucketCorsCommand } from '@aws-sdk/client-s3';
const e = process.env;
const secrets = ['ANTHROPIC_API_KEY', 'USEAPI_TOKEN', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ACCOUNT_ID', 'GOOGLE_FLOW_EMAIL'].map((k) => e[k]).filter(Boolean);
const safe = (v) => secrets.reduce((t, s) => t.split(s).join('[hidden]'), String(v)).replace(/[^\s"]+@[^\s"]+/g, '[email]').slice(0, 160);
const say = (...a) => console.log(safe(a.join(' ')));

say('--- Anthropic');
for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
  try { const r = await fetch(`https://api.anthropic.com/v1/models/${model}`, { headers: { 'x-api-key': e.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' } }); say(model, 'HTTP', r.status, r.ok ? 'available' : (await r.json().catch(() => ({}))).error?.type ?? ''); }
  catch (err) { say(model, 'failed', err.message); }
}

say('--- useapi / Google Flow account');
try {
  const r = await fetch(`https://api.useapi.net/v1/google-flow/accounts/${encodeURIComponent(e.GOOGLE_FLOW_EMAIL)}`, { headers: { Authorization: `Bearer ${e.USEAPI_TOKEN}` } });
  say('HTTP', r.status);
  const body = await r.json().catch(() => null);
  // Only fields about health, plan, credits and models; never cookies, tokens or addresses.
  const found = []; const models = new Set();
  const walk = (v, path) => {
    if (typeof v === 'string' && /omni|veo|nano-banana|abra/i.test(v) && v.length < 60) models.add(v);
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { if (/omni|veo|nano-banana|abra/i.test(k)) models.add(k); if (!/cookie|token|secret|session|email|auth/i.test(k)) walk(x, `${path}.${k.includes('@') ? 'account' : k}`); } return; }
    if (/(health|credits|tier|paygate|sku|plan|error|status)$/i.test(path) && String(v).length < 60) found.push(`${path.slice(1)}=${v}`);
  };
  walk(body, '');
  found.slice(0, 14).forEach((f) => say(f));
  say('models named in the answer:', [...models].slice(0, 25).join(', ') || 'none');
} catch (err) { say('failed', err.message); }

say('--- Cloudflare R2');
if (!e.R2_ACCESS_KEY_ID) say('no R2 settings');
else {
  const s3 = new S3Client({ region: 'auto', endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, credentials: { accessKeyId: e.R2_ACCESS_KEY_ID, secretAccessKey: e.R2_SECRET_ACCESS_KEY } });
  for (const [name, Bucket] of [['videos', e.R2_BUCKET_VIDEOS], ['uploads', e.R2_BUCKET_UPLOADS]]) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket }));
      const mine = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: 'v1-local/', MaxKeys: 5 }));
      say(name, 'bucket reachable; objects under v1-local/:', mine.KeyCount ?? 0);
    } catch (err) { say(name, 'failed', err.name, err.message); }
    try { const c = await s3.send(new GetBucketCorsCommand({ Bucket })); say(name, 'allows browser uploads from the local app:', (c.CORSRules ?? []).some((rule) => rule.AllowedOrigins?.some((o) => o === '*' || o.includes('127.0.0.1:3100')) && rule.AllowedMethods?.includes('PUT')) ? 'yes' : 'no'); }
    catch (err) { say(name, 'upload rules not readable:', err.name); }
  }
}
