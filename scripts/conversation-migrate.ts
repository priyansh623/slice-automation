/**
 * Convert legacy base64 images in claude_conversations to soma_image_ref references, one record at a time.
 * Only the records in the verified backup's manifest can be touched. DRY RUN by default; --execute is required to write.
 *
 *   npx tsx scripts/conversation-migrate.ts --backup=<backup dir>                     dry run (no writes)
 *   npx tsx scripts/conversation-migrate.ts --backup=<dir> --ids=49 --execute          pilot on one record
 *   npx tsx scripts/conversation-migrate.ts --backup=<dir> --execute                   every manifest record
 *   npx tsx scripts/conversation-migrate.ts --backup=<dir> --rollback --log=<migration-log.jsonl> [--ids=..] --execute
 *
 * Per record, immediately before updating:
 *   1. The live row's updated_at and SHA-256 (computed inside Postgres) must equal the verified backup's.
 *   2. Every embedded image must be SHA-256 identical to the project's stored original, fetched from storage now.
 *   3. The simulated conversion must reconstruct the original messages exactly.
 * The write is one UPDATE for that record, guarded by id + updated_at + SHA-256 of the current text. After it, the row
 * is read back and the reconstructed messages must equal the originals; otherwise the original text is restored
 * (guarded the same way) and the record is reported as failed.
 *
 * Nothing secret is printed. updated_at is not changed by the update.
 */
import '../src/lib/script-guard'; // must stay the first import: refuses anything but a local development environment
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as readline from 'node:readline';
import { createDecipheriv, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { config as loadEnv } from 'dotenv';
import postgres from 'postgres';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { convertLegacyImages, hydrateConversationImages, type SupportedMediaType } from '../src/lib/conversation-images';

loadEnv({ path: path.resolve(__dirname, '../.env.local'), quiet: true } as never);

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const flag = (name: string) => process.argv.includes(`--${name}`);
const EXECUTE = flag('execute');
// Opt-in. While the platform has the database in read-only mode, SOMA_FORCE_READ_WRITE=1 makes each guarded write
// transaction request read-write mode for that one transaction only (SET TRANSACTION READ WRITE). Nothing database-wide
// changes, and every guard in the UPDATE statements (id, updated_at, SHA-256) is unchanged.
const FORCE_RW = process.env.SOMA_FORCE_READ_WRITE === '1';
const rw = async (tx: postgres.TransactionSql): Promise<void> => { if (FORCE_RW) await tx`set transaction read write`; };
const ROLLBACK = flag('rollback');
const backupDir = arg('backup');
const idFilter = arg('ids')?.split(',').map(Number).filter(Number.isInteger) ?? null;
const limit = arg('limit') ? Number(arg('limit')) : Infinity;
const logPath = arg('log');
const BUCKET = process.env.SUPABASE_BUCKET_UPLOADS ?? 'uploads';
const MAX_FAILURES = 3;
// Records created after the first verified backup. They stay protected unless the backup being used is a follow-up backup
// whose manifest explicitly lists them (manifest.scope = "follow-up backup of ids ...").
const NEWER_RECORDS = new Set([131, 132, 133, 134, 135, 136, 137, 138, 139]);
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

interface BackupRecord { id: number; video_project_id: number; video_screen_id: number | null; updated_at: string; messages_json: string; messages_json_sha256: string }
type Msg = { role: string; content: unknown };

async function* readBackup(dir: string, key: Buffer): AsyncGenerator<BackupRecord> {
  const file = path.join(dir, 'backup.jsonl.gz.enc');
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const header = Buffer.alloc(18);
  fs.readSync(fd, header, 0, 18, 0);
  const tag = Buffer.alloc(16);
  fs.readSync(fd, tag, 0, 16, size - 16);
  fs.closeSync(fd);
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(6));
  decipher.setAuthTag(tag);
  const rl = readline.createInterface({ input: fs.createReadStream(file, { start: 18, end: size - 17 }).pipe(decipher).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) if (line) yield JSON.parse(line) as BackupRecord;
}

async function retry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (attempt >= 4) throw e;
      log(`  ${label}: attempt ${attempt} failed (${(e as Error).message.split(' ')[0]}); retrying`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function download(supabase: SupabaseClient, p: string): Promise<{ bytes?: Buffer; error?: string }> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await supabase.storage.from(BUCKET).download(p);
    if (data) return { bytes: Buffer.from(await data.arrayBuffer()) };
    if (attempt === 3 || /not found|does not exist/i.test(error?.message ?? '')) return { error: error?.message ?? 'unknown error' };
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  return { error: 'unknown error' };
}

type Outcome = { id: number; status: 'migrated' | 'would_migrate' | 'skipped' | 'failed' | 'restored' | 'rolled_back'; reason?: string; imageBlocks?: number; beforeBytes?: number; afterBytes?: number; originalSha256?: string; convertedSha256?: string; updatedAt?: string };

async function main() {
  if (!backupDir) throw new Error('--backup=<verified backup directory> is required');
  const dir = path.resolve(backupDir.replace(/^~/, os.homedir()));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { record_count: number; encrypted_file_sha256: string; records: { id: number; updated_at: string; messages_json_sha256: string; video_project_id: number; video_screen_id: number | null }[] };
  const key = Buffer.from(fs.readFileSync(path.join(os.homedir(), 'soma-slice-backups', 'keys', `${path.basename(dir)}.key`), 'utf8').trim(), 'hex');
  const manifestById = new Map(manifest.records.map((r) => [r.id, r]));
  const followUpIds = new Set<number>(((manifest as { scope?: string }).scope ?? '').startsWith('follow-up backup of ids ') ? ((manifest as { scope?: string }).scope ?? '').slice('follow-up backup of ids '.length).split(',').map(Number) : []);
  for (const id of manifestById.keys()) if (NEWER_RECORDS.has(id) && !followUpIds.has(id)) throw new Error(`record ${id} is protected and is not covered by a follow-up backup; refusing`);

  log(`backup: ${path.basename(dir)}; manifest lists ${manifest.record_count} records; mode: ${ROLLBACK ? 'ROLLBACK' : 'MIGRATE'} ${EXECUTE ? '(EXECUTE: writes enabled)' : '(dry run: no writes)'}`);
  log('checking the backup file against the manifest checksum');
  if (sha256(fs.readFileSync(path.join(dir, 'backup.jsonl.gz.enc'))) !== manifest.encrypted_file_sha256) throw new Error('backup file checksum does not match its manifest; refusing to continue');

  const sql = postgres(process.env.DATABASE_URL!, { max: 1, idle_timeout: 20, connect_timeout: 15, prepare: false });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const outDir = path.join(os.homedir(), 'soma-slice-backups', `${ROLLBACK ? 'rollback' : 'migration'}-${new Date().toISOString().replace(/[:.]/g, '-')}${EXECUTE ? '' : '-dryrun'}`);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(outDir, 'migration-log.jsonl');
  const outcomes: Outcome[] = [];
  const record = (o: Outcome) => { outcomes.push(o); fs.appendFileSync(logFile, JSON.stringify(o) + '\n', { mode: 0o600 }); log(`  record ${o.id}: ${o.status}${o.reason ? ` - ${o.reason}` : ''}`); };

  const migrationLog = new Map<number, Outcome>();
  if (ROLLBACK) {
    if (!logPath) throw new Error('--log=<migration-log.jsonl> is required for --rollback');
    for (const l of fs.readFileSync(logPath, 'utf8').split('\n')) if (l) { const o = JSON.parse(l) as Outcome; if (o.status === 'migrated') migrationLog.set(o.id, o); }
  }

  const originals = new Map<string, { bytes?: Buffer; sha?: string; error?: string }>();
  let failures = 0;
  let processed = 0;

  try {
    for await (const rec of readBackup(dir, key)) {
      if (!manifestById.has(rec.id)) continue; // not in the manifest: never touched
      if (idFilter && !idFilter.includes(rec.id)) continue;
      if (processed >= limit) break;
      if (failures >= MAX_FAILURES) { log(`stopping: ${MAX_FAILURES} failures`); break; }
      const m = manifestById.get(rec.id)!;
      if (sha256(rec.messages_json) !== m.messages_json_sha256 || rec.updated_at !== m.updated_at) { record({ id: rec.id, status: 'failed', reason: 'backup record does not match its manifest entry' }); failures++; continue; }
      processed++;

      // Live state, hashed inside Postgres.
      const [live] = await retry(`record ${rec.id} live check`, () => sql.begin('read only', (tx) => tx`select updated_at::text as updated_at, encode(sha256(convert_to(messages_json, 'UTF8')), 'hex') as sha, video_project_id, video_screen_id from claude_conversations where id = ${rec.id}`));

      if (ROLLBACK) {
        const mig = migrationLog.get(rec.id);
        if (!mig) { record({ id: rec.id, status: 'skipped', reason: 'not migrated according to the log' }); continue; }
        if (!live) { record({ id: rec.id, status: 'skipped', reason: 'record no longer exists' }); continue; }
        if (live.sha !== mig.convertedSha256) { record({ id: rec.id, status: 'skipped', reason: 'current text is not the migrated text (changed since); not restoring over it' }); continue; }
        if (!EXECUTE) { record({ id: rec.id, status: 'would_migrate', reason: 'would restore the original from the backup' }); continue; }
        const res = await sql.begin(async (tx) => { await rw(tx); return tx`update claude_conversations set messages_json = ${rec.messages_json} where id = ${rec.id} and updated_at = ${m.updated_at}::bigint and sha256(convert_to(messages_json, 'UTF8')) = decode(${mig.convertedSha256!}, 'hex') returning id`; });
        if (res.length !== 1) { record({ id: rec.id, status: 'failed', reason: 'guarded restore matched no row' }); failures++; continue; }
        const [after] = await sql.begin('read only', (tx) => tx`select encode(sha256(convert_to(messages_json, 'UTF8')), 'hex') as sha from claude_conversations where id = ${rec.id}`);
        if (after.sha === m.messages_json_sha256) record({ id: rec.id, status: 'rolled_back' }); else { record({ id: rec.id, status: 'failed', reason: 'restored text does not match the backup checksum' }); failures++; }
        continue;
      }

      // ── Check 1: unchanged since the verified backup ──────────────────────────────────────────────────────────
      if (!live) { record({ id: rec.id, status: 'skipped', reason: 'record no longer exists' }); continue; }
      if (live.updated_at !== m.updated_at) { record({ id: rec.id, status: 'skipped', reason: `updated_at changed since the backup (${m.updated_at} -> ${live.updated_at})` }); continue; }
      if (live.sha !== m.messages_json_sha256) { record({ id: rec.id, status: 'skipped', reason: 'current text differs from the backup' }); continue; }
      if (live.video_project_id !== m.video_project_id) { record({ id: rec.id, status: 'skipped', reason: 'project changed since the backup' }); continue; }

      // ── Check 2: every embedded image is SHA-256 identical to the stored original ─────────────────────────────
      let messages: Msg[];
      try { messages = JSON.parse(rec.messages_json); if (!Array.isArray(messages)) throw new Error('not an array'); } catch (e) { record({ id: rec.id, status: 'failed', reason: `unparseable: ${(e as Error).message}` }); failures++; continue; }
      const [proj] = await retry(`record ${rec.id} project`, () => sql.begin('read only', (tx) => tx`select base_image_path from video_projects where id = ${rec.video_project_id}`));
      const p = proj?.base_image_path as string | undefined;
      if (!p) { record({ id: rec.id, status: 'skipped', reason: 'project has no base image path' }); continue; }
      let o = originals.get(p);
      if (!o) { const d = await download(supabase, p); o = d.bytes ? { bytes: d.bytes, sha: sha256(d.bytes) } : { error: d.error }; originals.set(p, o); }
      if (!o.bytes) { record({ id: rec.id, status: 'skipped', reason: `original image not retrievable: ${o.error}` }); continue; }
      const ext = p.split('.').pop()!.toLowerCase();
      const media: SupportedMediaType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      let imageBlocks = 0, mismatched = 0;
      for (const msg of messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const b of msg.content as { type?: string; source?: { type?: string; media_type?: string; data?: string } }[]) {
          if (b?.type !== 'image') continue;
          imageBlocks++;
          const same = b.source?.type === 'base64' && typeof b.source.data === 'string' && b.source.media_type === media && sha256(Buffer.from(b.source.data, 'base64')) === o.sha;
          if (!same) mismatched++;
        }
      }
      if (imageBlocks === 0) { record({ id: rec.id, status: 'skipped', reason: 'no embedded images' }); continue; }
      if (mismatched > 0) { record({ id: rec.id, status: 'skipped', reason: `${mismatched} of ${imageBlocks} embedded images are not identical to the stored original` }); continue; }

      // ── Check 3: simulated conversion reconstructs the original messages exactly ─────────────────────────────
      const conv = convertLegacyImages(messages, { bucket: BUCKET, path: p, mediaType: media, bytes: o.bytes });
      const newJson = JSON.stringify(conv.messages);
      const fetchOriginal = async () => ({ base64: o!.bytes!.toString('base64'), mimeType: media });
      const rebuilt = await hydrateConversationImages(conv.messages, fetchOriginal, [BUCKET]);
      if (conv.replaced !== imageBlocks || conv.kept !== 0 || !isDeepStrictEqual(rebuilt, messages)) { record({ id: rec.id, status: 'failed', reason: 'simulated conversion does not reproduce the original messages' }); failures++; continue; }

      const base = { id: rec.id, imageBlocks, beforeBytes: Buffer.byteLength(rec.messages_json), afterBytes: Buffer.byteLength(newJson), originalSha256: m.messages_json_sha256, convertedSha256: sha256(newJson), updatedAt: m.updated_at };
      if (!EXECUTE) { record({ ...base, status: 'would_migrate' }); continue; }

      // ── The single guarded UPDATE for this record ────────────────────────────────────────────────────────────
      const res = await retry(`record ${rec.id} update`, () => sql.begin(async (tx) => { await rw(tx); return tx`update claude_conversations set messages_json = ${newJson} where id = ${rec.id} and updated_at = ${m.updated_at}::bigint and sha256(convert_to(messages_json, 'UTF8')) = decode(${m.messages_json_sha256}, 'hex') returning id`; }));
      if (res.length !== 1) { record({ ...base, status: 'skipped', reason: 'row changed between the check and the update; nothing written' }); continue; }

      // ── Verify after the update; restore the original if anything is wrong ───────────────────────────────────
      let ok = false;
      let why = '';
      try {
        const [row] = await retry(`record ${rec.id} read-back`, () => sql.begin('read only', (tx) => tx`select messages_json, updated_at::text as updated_at, video_project_id, video_screen_id from claude_conversations where id = ${rec.id}`));
        const back = JSON.parse(row.messages_json as string) as Msg[];
        const rebuiltBack = await hydrateConversationImages(back, fetchOriginal, [BUCKET]);
        ok = sha256(row.messages_json as string) === base.convertedSha256 && row.updated_at === m.updated_at && row.video_project_id === m.video_project_id && row.video_screen_id === m.video_screen_id && isDeepStrictEqual(rebuiltBack, messages);
        if (!ok) why = 'read-back did not match the expected converted record or reconstruct the original messages';
      } catch (e) { why = `read-back failed: ${(e as Error).message}`; }
      if (ok) { record({ ...base, status: 'migrated' }); continue; }
      const restore = await sql.begin(async (tx) => { await rw(tx); return tx`update claude_conversations set messages_json = ${rec.messages_json} where id = ${rec.id} and sha256(convert_to(messages_json, 'UTF8')) = decode(${base.convertedSha256}, 'hex') returning id`; });
      record({ ...base, status: restore.length === 1 ? 'restored' : 'failed', reason: `${why}${restore.length === 1 ? '; original restored from the backup' : '; RESTORE DID NOT APPLY: restore manually from the backup'}` });
      failures++;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }

  const count = (s: Outcome['status']) => outcomes.filter((o) => o.status === s).length;
  const summary = {
    mode: ROLLBACK ? 'rollback' : 'migrate', execute: EXECUTE, records_examined: outcomes.length,
    migrated: count('migrated'), would_migrate: count('would_migrate'), rolled_back: count('rolled_back'), skipped: count('skipped'), failed: count('failed'), restored: count('restored'),
    image_blocks_in_eligible_records: outcomes.filter((o) => ['migrated', 'would_migrate'].includes(o.status)).reduce((s, o) => s + (o.imageBlocks ?? 0), 0),
    bytes_before: outcomes.filter((o) => ['migrated', 'would_migrate'].includes(o.status)).reduce((s, o) => s + (o.beforeBytes ?? 0), 0),
    bytes_after: outcomes.filter((o) => ['migrated', 'would_migrate'].includes(o.status)).reduce((s, o) => s + (o.afterBytes ?? 0), 0),
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ summary, outcomes }, null, 2), { mode: 0o600 });
  log(`summary: ${JSON.stringify(summary)}`);
  log(`report: ${outDir}`);
}

main().catch((e) => { console.error('FAILED:', e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/gi, '<url>') : 'unknown error'); process.exit(1); });
