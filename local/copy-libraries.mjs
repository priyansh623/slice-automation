// Copies the Scene Pack and Generic B-roll RECORDS from the main database into the local one. The main database is only read, inside a READ ONLY
// transaction. No file is copied: the records point at the same R2 objects, which V1 can read but never change.
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const main = fs.readFileSync(path.join(import.meta.dirname, '../../soma-slice-automation/.env.local'), 'utf8');
const value = (k) => main.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1].trim().replace(/^["']|["']$/g, '');
const from = postgres(value('DATABASE_URL'), { max: 1, prepare: false, connect_timeout: 20 });
const to = postgres('postgres://localhost:54329/soma_real', { max: 1, onnotice: () => {} });
const TABLES = ['studio_packs', 'studio_assets', 'studio_asset_metadata', 'broll_categories', 'broll_clips', 'broll_clip_categories', 'broll_clip_brands'];

try {
  const data = await from.begin('isolation level repeatable read read only', async (tx) => {
    const out = {};
    for (const t of TABLES) out[t] = (await tx.unsafe(`select coalesce(json_agg(row_to_json(x)), '[]')::text as j from ${t} x`))[0].j;
    // Only the storage records of the files these rows name.
    out.storage_objects = (await tx.unsafe(`with keys as (
        select storage_key as k from studio_assets union select thumb_key from studio_assets
        union select storage_path from broll_clips union select thumbnail_storage_path from broll_clips)
      select coalesce(json_agg(row_to_json(s)), '[]')::text as j from storage_objects s where s.key in (select k from keys where k is not null)`))[0].j;
    return out;
  });
  await to.begin(async (tx) => {
    for (const t of [...TABLES, 'storage_objects']) {
      const cols = (await tx`select column_name from information_schema.columns where table_name = ${t} and is_generated = 'NEVER' order by ordinal_position`).map((c) => `"${c.column_name}"`).join(',');
      const done = await tx.unsafe(`insert into ${t} (${cols}) select ${cols} from json_populate_recordset(null::${t}, $1::text::json) on conflict do nothing`, [data[t]]);
      console.log(t, 'read', JSON.parse(data[t]).length, 'added', done.count);
    }
    for (const t of ['studio_packs', 'studio_assets', 'broll_categories', 'broll_clips', 'broll_clip_brands']) await tx.unsafe(`select setval(pg_get_serial_sequence('${t}', 'id'), greatest(coalesce((select max(id) from ${t}), 1), 1))`);
    // Cached links belong to the other app; this one signs its own.
    await tx`update broll_clips set signed_url = null, signed_url_expires_at = null, thumbnail_signed_url = null, thumbnail_signed_url_expires_at = null`;
  });
  console.log('providers:', (await to`select provider, count(*)::int as n from storage_objects group by 1`).map((r) => `${r.provider}=${r.n}`).join(' '));
} catch (err) { console.log('failed:', String(err.message).replace(/postgres(ql)?:\/\/\S+/g, '[url]').slice(0, 300)); process.exitCode = 1; }
finally { await from.end(); await to.end(); }
