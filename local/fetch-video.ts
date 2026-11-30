// Copies one stored video of the local V1 app to local/data/edit for review.
import '../src/lib/script-guard';
import * as fs from 'node:fs';
import { getStorage } from '../src/lib/object-store';
getStorage().download('videos', process.argv[2]).then((b) => { fs.writeFileSync(process.argv[3] || 'local/data/edit/multi.mp4', b); console.log(b.length); process.exit(0); });
