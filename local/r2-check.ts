// Writes one small object under the V1 prefix, reads it back and deletes it. Nothing outside v1-local/ can be written or deleted.
import '../src/lib/script-guard';
import { R2Provider, r2ConfigFromEnv } from '../src/lib/object-store/r2-provider';

async function main() {
  const config = r2ConfigFromEnv();
  if (!config || config.keyPrefix !== 'v1-local/') throw new Error('R2 with the v1-local/ prefix is required.');
  const r2 = new R2Provider(config);
  for (const bucket of ['uploads', 'videos'] as const) {
    const key = `connection-test/${Date.now()}.txt`;
    await r2.put(bucket, key, Buffer.from('v1 check'), { contentType: 'text/plain' });
    const back = (await r2.download(bucket, key)).toString();
    await r2.delete(bucket, key);
    console.log(bucket, 'write, read and delete:', back === 'v1 check' && !(await r2.head(bucket, key)) ? 'ok' : 'FAILED');
  }
}
main().catch((e) => { console.error(e.message.slice(0, 200)); process.exit(1); });
