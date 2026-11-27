// Free read: the Flow account's remaining credits.
import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('../soma-slice-automation/.env.local', 'utf8').split('\n').map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim().replace(/^(["'])(.*)\1$/, '$2')]));
const r = await fetch(`https://api.useapi.net/v1/google-flow/accounts/${encodeURIComponent(env.GOOGLE_FLOW_EMAIL)}`, { headers: { Authorization: `Bearer ${env.USEAPI_TOKEN}` } });
console.log('credits', (await r.json()).credits?.credits);
