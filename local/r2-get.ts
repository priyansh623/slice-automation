// Downloads one object (read only) to a local file. Usage: node local/connected.mjs r2-get <uploads|videos> <key> <file>
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { R2Provider, r2ConfigFromEnv } from '../src/lib/object-store/r2-provider';

async function main() {
  const [bucket, key, file] = process.argv.slice(2);
  const bytes = await new R2Provider(r2ConfigFromEnv()!).download(bucket as 'uploads' | 'videos', key);
  fs.writeFileSync(file, bytes);
  console.log('saved', file, bytes.length, 'bytes');
}
main().catch((e) => { console.error(e.message.slice(0, 200)); process.exit(1); });
