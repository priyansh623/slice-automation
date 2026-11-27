/**
 * READ-ONLY backup and migration dry run for claude_conversations.
 *
 *   npx tsx scripts/conversation-backup-dry-run.ts
 *
 * Reads the database inside read-only transactions and reads storage objects. It never writes to the database or to
 * storage. Output goes to ~/soma-slice-backups/ (outside the repository and outside Supabase):
 *   <dir>/backup.jsonl.gz.enc        gzip-compressed JSON lines, encrypted with AES-256-GCM
 *   <dir>/manifest.json              timestamp, counts, sizes, per-record and whole-file SHA-256
 *   <dir>/backup-verification.json   result of checking the backup against the live table
 *   <dir>/dry-run-report.json|.md    per-record migration eligibility
 *   ~/soma-slice-backups/keys/*.key  the encryption key (mode 600), kept apart from the backup
 *
 * Secrets are read from .env.local into the process only. Nothing secret is printed or written to a report.
 */
import '../src/lib/script-guard'; // must stay the first import: refuses anything but a local development environment
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as readline from 'node:readline';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { config as loadEnv } from 'dotenv';
import postgres from 'postgres';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { convertLegacyImages, hydrateConversationImages, type SupportedMediaType } from '../src/lib/conversation-images';

loadEnv({ path: path.resolve(__dirname, '../.env.local'), quiet: true } as never);

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const MAGIC = Buffer.from('SSBK1\n');
const IV_LEN = 12;
const TAG_LEN = 16;
const BUCKET = process.env.SUPABASE_BUCKET_UPLOADS ?? 'uploads';
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

interface BackupRecord {
  id: number;
  video_project_id: number;
  video_screen_id: number | null;
  updated_at: string; // bigint kept as text so nothing is rounded
  messages_json: string; // the original text, byte for byte
  messages_json_bytes: number;
  messages_json_sha256: string;
}

// --resume=<backup dir> re-runs verification and the dry run against an existing backup without exporting again.
// --ids=1,2,3 exports only those records (used for a small follow-up backup of rows created or changed during a long export).
const onlyIds = process.argv.find((a) => a.startsWith('--ids='))?.slice('--ids='.length).split(',').map(Number).filter(Number.isInteger) ?? null;
const resumeDir = process.argv.find((a) => a.startsWith('--resume='))?.slice('--resume='.length) ?? null;
const stamp = resumeDir ? path.basename(resumeDir).replace('claude_conversations-', '') : new Date().toISOString().replace(/[:.]/g, '-');
const root = path.join(os.homedir(), 'soma-slice-backups');
const outDir = resumeDir ?? path.join(root, `claude_conversations-${stamp}`);
const keyDir = path.join(root, 'keys');
const backupFile = path.join(outDir, 'backup.jsonl.gz.enc');
const keyFile = path.join(keyDir, `claude_conversations-${stamp}.key`);

async function write(stream: NodeJS.WritableStream, data: Buffer | string) {
  if (!stream.write(data)) await once(stream, 'drain');
}

// ── 1. Export ────────────────────────────────────────────────────────────────────────────────────────────────────
async function exportBackup(sql: postgres.Sql) {
  const key = randomBytes(32);
  const iv = randomBytes(IV_LEN);
  fs.writeFileSync(keyFile, key.toString('hex') + '\n', { mode: 0o600 });

  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const gzip = zlib.createGzip({ level: 6 });
  const fileOut = fs.createWriteStream(backupFile, { mode: 0o600 });
  fileOut.write(MAGIC);
  fileOut.write(iv);
  gzip.pipe(cipher).pipe(fileOut, { end: false });
  const cipherEnded = once(cipher, 'end');

  const plainHash = createHash('sha256');
  let plainBytes = 0;
  const records: Omit<BackupRecord, 'messages_json'>[] = [];

  // Short read-only transactions with retries: the Supabase pooler closes connections that stay open for minutes, so a
  // single long snapshot is not reliable. Consistency is checked afterwards (verifyBackup compares updated_at and a
  // SHA-256 computed inside Postgres for every record).
  const allIds = (await sql.begin('read only', (tx) => tx`select id from claude_conversations order by id`)).map((r) => r.id as number);
  const ids = onlyIds ? allIds.filter((i) => onlyIds.includes(i)) : allIds;
  log(`table contains ${allIds.length} records; exporting ${ids.length}`);
  // Large rows are read in 3 MB slices: one big SELECT through the pooler can exceed its 2-minute statement timeout.
  // After assembling a record, its updated_at and SHA-256 (computed inside Postgres) are checked; if the row changed
  // while it was being read, the whole record is read again.
  const CHUNK = 3 * 1024 * 1024;
  const retry = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try { return await fn(); } catch (e) {
        if (attempt >= 6) throw e;
        log(`  ${label}: attempt ${attempt} failed (${(e as Error).message.split(' ')[0]}); retrying`);
        await new Promise((res) => setTimeout(res, 1000 * attempt));
      }
    }
  };
  async function readRecord(id: number) {
    for (let round = 1; round <= 4; round++) {
      const [meta] = await retry(`record ${id} metadata`, () => sql.begin('read only', (tx) => tx`select id, video_project_id, video_screen_id, updated_at::text as updated_at, octet_length(messages_json) as bytes from claude_conversations where id = ${id}`));
      const parts: Buffer[] = [];
      for (let offset = 0; offset < Number(meta.bytes); offset += CHUNK) {
        const [part] = await retry(`record ${id} slice ${offset}`, () => sql.begin('read only', (tx) => tx`select substring(convert_to(messages_json, 'UTF8') from ${offset + 1} for ${CHUNK}) as part from claude_conversations where id = ${id}`));
        parts.push(part.part as Buffer);
      }
      const buf = Buffer.concat(parts);
      const [chk] = await retry(`record ${id} check`, () => sql.begin('read only', (tx) => tx`select updated_at::text as updated_at, encode(sha256(convert_to(messages_json, 'UTF8')), 'hex') as sha from claude_conversations where id = ${id}`));
      if (chk.updated_at === meta.updated_at && chk.sha === sha256(buf) && buf.length === Number(meta.bytes)) {
        return { id: meta.id as number, video_project_id: meta.video_project_id as number, video_screen_id: meta.video_screen_id as number | null, updated_at: meta.updated_at as string, messages_json: buf.toString('utf8') };
      }
      log(`  record ${id} changed while it was being read; reading it again (round ${round})`);
    }
    throw new Error(`record ${id} kept changing during export; report it as inconsistent`);
  }
  for (const id of ids) {
    const row = await readRecord(id);
    const text = row.messages_json as string;
    const rec: BackupRecord = {
      id: row.id, video_project_id: row.video_project_id, video_screen_id: row.video_screen_id, updated_at: row.updated_at,
      messages_json: text, messages_json_bytes: Buffer.byteLength(text, 'utf8'), messages_json_sha256: sha256(text),
    };
    const { messages_json: _omit, ...meta } = rec; void _omit;
    records.push(meta);
    const line = Buffer.from(JSON.stringify(rec) + '\n', 'utf8');
    plainHash.update(line);
    plainBytes += line.length;
    await write(gzip, line);
    if (records.length % 10 === 0) log(`  exported ${records.length}/${ids.length}`);
  }

  gzip.end();
  await cipherEnded;
  fileOut.write(cipher.getAuthTag());
  fileOut.end();
  await once(fileOut, 'finish');

  const encBytes = fs.statSync(backupFile).size;
  const encSha = sha256(fs.readFileSync(backupFile));
  const manifest = {
    format: 'jsonl (one BackupRecord per line) -> gzip -> AES-256-GCM; file = "SSBK1\\n" + 12-byte IV + ciphertext + 16-byte tag',
    table: 'public.claude_conversations',
    columns_in_table: ['id', 'video_project_id', 'video_screen_id', 'messages_json', 'updated_at'],
    note: 'The table has no created_at column; updated_at is the only timestamp.',
    exported_at: new Date().toISOString(),
    snapshot: 'one short read-only transaction per record (consistency verified against the live table afterwards)',
    scope: onlyIds ? `follow-up backup of ids ${onlyIds.join(',')}` : 'all records present when the export began',
    record_count: records.length,
    messages_json_total_bytes: records.reduce((s, r) => s + r.messages_json_bytes, 0),
    plaintext_jsonl_bytes: plainBytes,
    plaintext_jsonl_sha256: plainHash.digest('hex'),
    encrypted_file: 'backup.jsonl.gz.enc',
    encrypted_file_bytes: encBytes,
    encrypted_file_sha256: encSha,
    key_file_name: path.basename(keyFile),
    records,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { manifest, key };
}

// ── Decrypting reader (used for verification and for the dry run, so the backup itself is what is analysed) ────────
async function* readBackup(key: Buffer): AsyncGenerator<BackupRecord> {
  const size = fs.statSync(backupFile).size;
  const fd = fs.openSync(backupFile, 'r');
  const header = Buffer.alloc(MAGIC.length + IV_LEN);
  fs.readSync(fd, header, 0, header.length, 0);
  const tag = Buffer.alloc(TAG_LEN);
  fs.readSync(fd, tag, 0, TAG_LEN, size - TAG_LEN);
  fs.closeSync(fd);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('backup header mismatch');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  const input = fs.createReadStream(backupFile, { start: header.length, end: size - TAG_LEN - 1 });
  const rl = readline.createInterface({ input: input.pipe(decipher).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) if (line.length > 0) yield JSON.parse(line) as BackupRecord;
}

// ── 2. Verify the backup against the live table ──────────────────────────────────────────────────────────────────
async function verifyBackup(sql: postgres.Sql, key: Buffer, manifest: Awaited<ReturnType<typeof exportBackup>>['manifest']) {
  const problems: string[] = [];
  const byId = new Map(manifest.records.map((r) => [r.id, r]));
  let parsed = 0;
  let structurePreserved = 0;
  let totalBytes = 0;
  const seen = new Set<number>();

  for await (const rec of readBackup(key)) {
    seen.add(rec.id);
    const m = byId.get(rec.id);
    if (!m) { problems.push(`record ${rec.id} is in the file but not in the manifest`); continue; }
    const h = sha256(rec.messages_json);
    if (h !== m.messages_json_sha256 || h !== rec.messages_json_sha256) problems.push(`record ${rec.id}: checksum differs after decrypting`);
    totalBytes += Buffer.byteLength(rec.messages_json, 'utf8');
    try {
      const msgs = JSON.parse(rec.messages_json);
      parsed++;
      if (Array.isArray(msgs) && JSON.stringify(msgs) === rec.messages_json) structurePreserved++;
      else problems.push(`record ${rec.id}: re-serialising the parsed JSON does not reproduce the original text`);
    } catch { problems.push(`record ${rec.id}: messages_json does not parse`); }
  }
  for (const id of byId.keys()) if (!seen.has(id)) problems.push(`record ${id} is in the manifest but missing from the decrypted file`);

  // Live comparison, hashed inside Postgres so nothing large is transferred.
  const live = await sql.begin('read only', async (tx) => {
    const rows = await tx`select id, video_project_id, video_screen_id, updated_at::text as updated_at, octet_length(messages_json) as bytes,
      encode(sha256(convert_to(messages_json, 'UTF8')), 'hex') as sha from claude_conversations order by id`;
    return rows;
  });
  const liveIds = new Set(live.map((r) => r.id as number));
  let identical = 0;
  const changedSinceBackup: number[] = [];
  const newerRecords: number[] = [];
  for (const r of live) {
    const m = byId.get(r.id as number);
    if (!m) { newerRecords.push(r.id as number); continue; } // created after the export started: informational, not a backup defect
    if (r.sha === m.messages_json_sha256 && Number(r.bytes) === m.messages_json_bytes && r.updated_at === m.updated_at
      && r.video_project_id === m.video_project_id && r.video_screen_id === m.video_screen_id) identical++;
    else changedSinceBackup.push(r.id as number);
  }
  for (const id of byId.keys()) if (!liveIds.has(id)) problems.push(`backup record ${id} no longer exists in the live table`);

  const result = {
    verified_at: new Date().toISOString(),
    manifest_record_count: manifest.record_count,
    decrypted_record_count: seen.size,
    live_record_count: live.length,
    records_parsed: parsed,
    records_with_exact_json_round_trip: structurePreserved,
    decrypted_messages_json_bytes: totalBytes,
    manifest_messages_json_bytes: manifest.messages_json_total_bytes,
    live_messages_json_bytes: live.reduce((s, r) => s + Number(r.bytes), 0),
    live_records_identical_to_backup: identical,
    live_records_changed_since_backup: changedSinceBackup,
    live_records_not_in_backup_created_after_export: newerRecords,
    encrypted_file_sha256_recomputed: sha256(fs.readFileSync(backupFile)),
    encrypted_file_sha256_matches_manifest: sha256(fs.readFileSync(backupFile)) === manifest.encrypted_file_sha256,
    problems,
    passed: problems.length === 0 && identical === manifest.record_count && seen.size === manifest.record_count
      && totalBytes === manifest.messages_json_total_bytes,
  };
  fs.writeFileSync(path.join(outDir, 'backup-verification.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  return result;
}

// ── 3. Dry run ───────────────────────────────────────────────────────────────────────────────────────────────────
type Category = 'safe' | 'unsafe' | 'missing_original' | 'verification_error' | 'no_images';

interface ImageCheck { message: number; mediaType: string | null; decodedBytes: number; sha256: string; identical: boolean; note?: string }
interface RecordReport {
  id: number; videoProjectId: number; videoScreenId: number | null; updatedAt: string;
  messagesJsonBytes: number; messageCount: number; blockTypes: Record<string, number>;
  originalPath: string | null; originalBytes: number | null; originalSha256: string | null; originalAccessible: boolean;
  imageBlocks: number; identicalImages: number; mismatchedImages: number;
  category: Category; reason: string;
  convertedBytes: number | null; reclaimableBytes: number | null; roundTripExact: boolean | null; images: ImageCheck[];
}

async function downloadOriginal(supabase: SupabaseClient, p: string): Promise<{ bytes?: Buffer; missing?: boolean; error?: string }> {
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await supabase.storage.from(BUCKET).download(p);
    if (data) return { bytes: Buffer.from(await data.arrayBuffer()) };
    last = error?.message ?? 'unknown error';
    if (/not found|does not exist|no such/i.test(last)) return { missing: true, error: last };
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  return { error: last };
}

async function dryRun(sql: postgres.Sql, supabase: SupabaseClient, key: Buffer) {
  const projects = new Map<number, string | null>();
  for (const r of await sql.begin('read only', (tx) => tx`select id, base_image_path from video_projects`)) projects.set(r.id as number, r.base_image_path as string | null);
  const originals = new Map<string, { bytes?: Buffer; sha?: string; missing?: boolean; error?: string }>();
  const reports: RecordReport[] = [];

  for await (const rec of readBackup(key)) {
    const rep: RecordReport = {
      id: rec.id, videoProjectId: rec.video_project_id, videoScreenId: rec.video_screen_id, updatedAt: rec.updated_at,
      messagesJsonBytes: rec.messages_json_bytes, messageCount: 0, blockTypes: {}, originalPath: null, originalBytes: null, originalSha256: null,
      originalAccessible: false, imageBlocks: 0, identicalImages: 0, mismatchedImages: 0, category: 'verification_error', reason: '',
      convertedBytes: null, reclaimableBytes: null, roundTripExact: null, images: [],
    };
    reports.push(rep);
    let messages: { role: string; content: unknown }[];
    try {
      messages = JSON.parse(rec.messages_json);
      if (!Array.isArray(messages)) throw new Error('not an array');
    } catch (e) { rep.reason = `messages_json could not be parsed: ${(e as Error).message}`; continue; }
    rep.messageCount = messages.length;

    const embedded: { message: number; mediaType: string | null; bytes: Buffer }[] = [];
    messages.forEach((m, mi) => {
      if (!Array.isArray(m.content)) { rep.blockTypes.string_content = (rep.blockTypes.string_content ?? 0) + 1; return; }
      for (const b of m.content as { type?: string; source?: { type?: string; media_type?: string; data?: string } }[]) {
        const t = b?.type ?? 'unknown';
        rep.blockTypes[t] = (rep.blockTypes[t] ?? 0) + 1;
        if (t === 'image') {
          if (b.source?.type === 'base64' && typeof b.source.data === 'string') embedded.push({ message: mi, mediaType: b.source.media_type ?? null, bytes: Buffer.from(b.source.data, 'base64') });
          else { rep.imageBlocks++; rep.mismatchedImages++; rep.images.push({ message: mi, mediaType: null, decodedBytes: 0, sha256: '', identical: false, note: `image block is not base64 (${b.source?.type ?? 'no source'})` }); }
        }
      }
    });
    rep.imageBlocks += embedded.length;
    if (rep.imageBlocks === 0) { rep.category = 'no_images'; rep.reason = 'no embedded images; nothing to migrate'; continue; }

    const p = projects.get(rec.video_project_id) ?? null;
    rep.originalPath = p;
    if (!p) { rep.category = 'missing_original'; rep.reason = 'the project has no base_image_path (or the project does not exist)'; continue; }
    let o = originals.get(p);
    if (!o) {
      const d = await downloadOriginal(supabase, p);
      o = d.bytes ? { bytes: d.bytes, sha: sha256(d.bytes) } : { missing: d.missing, error: d.error };
      originals.set(p, o);
    }
    if (!o.bytes) {
      rep.category = o.missing ? 'missing_original' : 'verification_error';
      rep.reason = o.missing ? `storage object not found: ${o.error}` : `could not retrieve the original: ${o.error}`;
      continue;
    }
    rep.originalAccessible = true;
    rep.originalBytes = o.bytes.length;
    rep.originalSha256 = o.sha!;
    const ext = p.split('.').pop()!.toLowerCase();
    const originalMedia: SupportedMediaType = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';

    for (const e of embedded) {
      const h = sha256(e.bytes);
      const identical = h === o.sha && e.bytes.equals(o.bytes) && e.mediaType === originalMedia;
      rep.images.push({ message: e.message, mediaType: e.mediaType, decodedBytes: e.bytes.length, sha256: h, identical, note: identical ? undefined : (h !== o.sha ? 'bytes differ from the stored original' : `media type ${e.mediaType} != ${originalMedia}`) });
      if (identical) rep.identicalImages++; else rep.mismatchedImages++;
    }
    if (rep.mismatchedImages > 0) { rep.category = 'unsafe'; rep.reason = `${rep.mismatchedImages} of ${rep.imageBlocks} embedded images differ from the stored original`; continue; }

    // Safe by verification. Simulate the conversion and prove nothing else changes.
    const conv = convertLegacyImages(messages, { bucket: BUCKET, path: p, mediaType: originalMedia, bytes: o.bytes });
    const convertedJson = JSON.stringify(conv.messages);
    const restored = await hydrateConversationImages(conv.messages, async () => ({ base64: o!.bytes!.toString('base64'), mimeType: originalMedia }), [BUCKET]);
    rep.roundTripExact = conv.replaced === rep.imageBlocks && conv.kept === 0 && isDeepStrictEqual(restored, messages);
    rep.convertedBytes = Buffer.byteLength(convertedJson, 'utf8');
    rep.reclaimableBytes = rec.messages_json_bytes - rep.convertedBytes;
    if (!rep.roundTripExact) { rep.category = 'verification_error'; rep.reason = 'simulated conversion did not reproduce the original messages exactly'; continue; }
    rep.category = 'safe';
    rep.reason = `all ${rep.imageBlocks} embedded image(s) are SHA-256 identical to ${p}`;
  }

  const count = (c: Category) => reports.filter((r) => r.category === c).length;
  const summary = {
    run_at: new Date().toISOString(),
    conversations_inspected: reports.length,
    categories: { safe: count('safe'), unsafe: count('unsafe'), missing_original: count('missing_original'), verification_error: count('verification_error'), no_images: count('no_images') },
    embedded_image_blocks: reports.reduce((s, r) => s + r.imageBlocks, 0),
    byte_identical_images: reports.reduce((s, r) => s + r.identicalImages, 0),
    mismatched_or_unverified_images: reports.reduce((s, r) => s + (r.imageBlocks - r.identicalImages), 0),
    distinct_original_images_downloaded: originals.size,
    originals_missing: [...originals.values()].filter((o) => o.missing).length,
    originals_with_errors: [...originals.values()].filter((o) => !o.bytes && !o.missing).length,
    total_messages_json_bytes: reports.reduce((s, r) => s + r.messagesJsonBytes, 0),
    safe_records_messages_json_bytes: reports.filter((r) => r.category === 'safe').reduce((s, r) => s + r.messagesJsonBytes, 0),
    safe_records_after_conversion_bytes: reports.filter((r) => r.category === 'safe').reduce((s, r) => s + (r.convertedBytes ?? 0), 0),
    safe_records_reclaimable_bytes: reports.filter((r) => r.category === 'safe').reduce((s, r) => s + (r.reclaimableBytes ?? 0), 0),
  };
  fs.writeFileSync(path.join(outDir, 'dry-run-report.json'), JSON.stringify({ summary, records: reports }, null, 2), { mode: 0o600 });
  const mb = (n: number) => (n / 1048576).toFixed(2);
  const md = [
    '# claude_conversations migration dry run (read-only)', '',
    `Run: ${summary.run_at}`, '',
    '| Measure | Value |', '|---|---|',
    `| Conversations inspected | ${summary.conversations_inspected} |`,
    ...Object.entries(summary.categories).map(([k, v]) => `| ${k} | ${v} |`),
    `| Embedded image blocks | ${summary.embedded_image_blocks} |`,
    `| SHA-256 identical to stored original | ${summary.byte_identical_images} |`,
    `| Mismatched / missing / unverified | ${summary.mismatched_or_unverified_images} |`,
    `| messages_json total | ${mb(summary.total_messages_json_bytes)} MB |`,
    `| Safe records, before / after conversion | ${mb(summary.safe_records_messages_json_bytes)} / ${mb(summary.safe_records_after_conversion_bytes)} MB |`,
    `| Reclaimable from safe records | ${mb(summary.safe_records_reclaimable_bytes)} MB |`, '',
    '| id | project | screen | size MB | images | identical | category | reclaimable MB | note |', '|---|---|---|---|---|---|---|---|---|',
    ...reports.map((r) => `| ${r.id} | ${r.videoProjectId} | ${r.videoScreenId ?? ''} | ${mb(r.messagesJsonBytes)} | ${r.imageBlocks} | ${r.identicalImages} | ${r.category} | ${r.reclaimableBytes === null ? '' : mb(r.reclaimableBytes)} | ${r.reason.replace(/\|/g, '/')} |`),
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'dry-run-report.md'), md, { mode: 0o600 });
  return summary;
}

async function main() {
  for (const d of [root, outDir, keyDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (resumeDir && !fs.existsSync(backupFile)) throw new Error('no backup in the --resume directory');
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, idle_timeout: 20, connect_timeout: 15, prepare: false });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  try {
    log(resumeDir ? 'stage 1: using existing backup' : 'stage 1: exporting encrypted backup (read-only)');
    const { manifest, key } = resumeDir ? { manifest: JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')), key: Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex') } : await exportBackup(sql);
    log(`  exported ${manifest.record_count} records, ${manifest.messages_json_total_bytes} bytes of messages_json, ${manifest.encrypted_file_bytes} bytes encrypted`);
    log('stage 2: verifying backup against live table');
    const v = await verifyBackup(sql, key, manifest);
    log(`  verification passed: ${v.passed}${v.problems.length ? ` (${v.problems.length} problems)` : ''}`);
    if (!v.passed) { log('backup verification FAILED; stopping before the dry run. See backup-verification.json.'); process.exitCode = 2; return; }
    log('stage 3: dry run (downloads each project original, SHA-256 compares)');
    const s = await dryRun(sql, supabase, key);
    log(`  ${JSON.stringify(s)}`);
    log(`output directory: ${outDir}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((e) => { console.error('FAILED:', e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/gi, '<url>') : 'unknown error'); process.exit(1); });
