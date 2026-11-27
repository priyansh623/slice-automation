// LOCAL ONLY: one request to the app's API as the stand-in user. Usage: node local/app-call.mjs <METHOD> <path> [json]
const [method, path, body] = process.argv.slice(2);
const session = await (await fetch('http://127.0.0.1:54321/auth/v1/token', { method: 'POST' })).json();
const cookie = `sb-127-auth-token=base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`;
const r = await fetch(`http://127.0.0.1:3100/api/v1${path}`, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body });
console.log('HTTP', r.status, (await r.text()).slice(0, 400));
