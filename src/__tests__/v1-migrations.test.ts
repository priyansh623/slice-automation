import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { migrate } from './helpers/studio-fakes';

const DIR = path.resolve(__dirname, '../../drizzle/pg');
const columns = async (pg: PGlite) => (await pg.query(`select table_name||'.'||column_name c from information_schema.columns where table_schema='public' order by 1`)).rows.map((r) => (r as { c: string }).c);

describe('V1 migrations', () => {
  it('roll back newest first and can be applied again', async () => {
    const pg = new PGlite();
    await migrate(pg);
    const full = await columns(pg);
    for (const n of ['0038', '0037', '0036', '0035', '0034', '0033', '0032', '0031', '0030']) await pg.exec(fs.readFileSync(path.join(DIR, `rollback/${n}_down.sql`), 'utf8'));
    const down = await columns(pg);
    for (const gone of ['video_projects.workflow', 'video_screens.selected_generation_id', 'video_generations.batch_id', 'video_compilations.snapshot']) expect(down).not.toContain(gone);
    expect(down.some((c) => c.startsWith('generation_upscales.') || c.startsWith('notifications.') || c.startsWith('v1_pending_changes.'))).toBe(false);
    for (const f of fs.readdirSync(DIR).filter((x) => /^003[0-8]_.*\.sql$/.test(x)).sort()) await pg.exec(fs.readFileSync(path.join(DIR, f), 'utf8'));
    expect(await columns(pg)).toEqual(full);
    await pg.close();
  }, 120_000);
});
