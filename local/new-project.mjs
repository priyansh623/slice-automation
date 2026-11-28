// LOCAL ONLY: creates one project through the app's own API (stand-in sign-in). Usage: node local/new-project.mjs <portrait image> "<name>" "<script>"
import fs from 'node:fs';
const [image, name, script] = process.argv.slice(2);
const APP = 'http://127.0.0.1:3100';
const session = await (await fetch('http://127.0.0.1:54321/auth/v1/token', { method: 'POST' })).json();
const cookie = `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
const type = image.endsWith('.png') ? 'image/png' : 'image/jpeg';
const init = await (await fetch(`${APP}/api/v1/uploads/init?contentType=${encodeURIComponent(type)}`, { headers: { cookie } })).json();
await fetch(init.signedUploadUrl, { method: 'PUT', headers: { 'content-type': type }, body: fs.readFileSync(image) });
const r = await fetch(`${APP}/api/v1/video-projects`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name, originalScript: script, baseImagePath: init.path, skillVersion: 'v4' }) });
console.log('HTTP', r.status, await r.text());
