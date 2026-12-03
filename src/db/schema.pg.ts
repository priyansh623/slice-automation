import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  unique,
  uuid,
  doublePrecision,
} from 'drizzle-orm/pg-core';

// All Unix millisecond timestamps use BIGINT to avoid 2038 overflow.
// bigint mode:'number' returns a JS number (safe up to 2^53).

// ── Legacy tables (no user FK — service role only via RLS) ───────────────────

export const projects = pgTable('projects', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const screens = pgTable('screens', {
  id: serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => projects.id),
  screenNumber: integer('screen_number').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (table) => ({
  uniqueProjectScreen: unique().on(table.projectId, table.screenNumber),
}));

export const scriptSegments = pgTable('script_segments', {
  id: serial('id').primaryKey(),
  screenId: integer('screen_id').notNull().references(() => screens.id),
  origin: text('origin').notNull().default('human'),
  content: text('content').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const screenPrompts = pgTable('screen_prompts', {
  id: serial('id').primaryKey(),
  screenId: integer('screen_id').notNull().references(() => screens.id),
  promptText: text('prompt_text').notNull(),
  model: text('model').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// ── Core video workflow ───────────────────────────────────────────────────────

export const videoProjects = pgTable('video_projects', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id').notNull(),                      // Supabase Auth uid
  name: text('name').notNull(),
  baseImagePath: text('base_image_path').notNull(),       // Supabase Storage path (not signed URL)
  baseImageMediaId: text('base_image_media_id'),
  originalScript: text('original_script').notNull(),
  approvedScript: text('approved_script'),
  skillVersion: text('skill_version').notNull().default('v3'),
  breakdownApprovedAt: bigint('breakdown_approved_at', { mode: 'number' }),
  creatorDescription: text('creator_description'),
  creativeBrief: text('creative_brief'),
  scene1HookSnapshot: text('scene1_hook_snapshot'),       // snapshot of default hook at project start
  baseImageSignedUrl: text('base_image_signed_url'),       // cached signed URL (see migration 0015)
  baseImageSignedUrlExpiresAt: bigint('base_image_signed_url_expires_at', { mode: 'number' }), // Unix ms
  archivedAt: bigint('archived_at', { mode: 'number' }),   // set when admin archives the project
  productionStartedAt: bigint('production_started_at', { mode: 'number' }),   // migration 0031: set once by the first approval of Scene 1
  autoCompileQueuedAt: bigint('auto_compile_queued_at', { mode: 'number' }),
  approvedAllAt: bigint('approved_all_at', { mode: 'number' }),        // migration 0032: every active scene explicitly approved (the gate before upscaling)
  analysis: jsonb('analysis'),                             // migration 0030: the one persisted script analysis (scenes, typos)
  analysisScriptHash: text('analysis_script_hash'),
  analysisAt: bigint('analysis_at', { mode: 'number' }),
  brollSelection: jsonb('broll_selection'),                // migration 0029: B-roll picked before generation, IDs only (see lib/overlays/selection.ts)
  workflow: text('workflow'),                              // migration 0034: 'v1' for the new first-cut flow; NULL = legacy
  applyRequestedAt: bigint('apply_requested_at', { mode: 'number' }), // migration 0037
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const videoScreens = pgTable('video_screens', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  screenNumber: integer('screen_number').notNull(),
  dialogue: text('dialogue').notNull(),
  position: integer('position').notNull(),
  approvedGenerationId: integer('approved_generation_id'),
  durationSeconds: integer('duration_seconds'),
  durationNote: text('duration_note'),
  approvedAt: bigint('approved_at', { mode: 'number' }),     // migration 0030
  selectedGenerationId: integer('selected_generation_id'),   // migration 0034: the take selected for the first cut
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (table) => ({
  uniqueVideoProjectScreen: unique().on(table.videoProjectId, table.screenNumber),
}));

export const screenPromptVersions = pgTable('screen_prompt_versions', {
  id: serial('id').primaryKey(),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  version: integer('version').notNull(),
  promptText: text('prompt_text').notNull(),
  source: text('source').notNull(),                       // 'claude' | 'manual'
  nlFeedback: text('nl_feedback'),
  feedbackScope: text('feedback_scope'),                  // 'project' | 'scene' | null
  screen1PromptVersionId: integer('screen1_prompt_version_id'),
  creativeBriefSnapshot: text('creative_brief_snapshot'),
  isStale: boolean('is_stale').notNull().default(false),  // true when screen dialogue changed after this version was created
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const videoGenerations = pgTable('video_generations', {
  id: serial('id').primaryKey(),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  promptVersionId: integer('prompt_version_id').notNull().references(() => screenPromptVersions.id),
  jobId: text('job_id'),
  status: text('status').notNull().default('pending'),    // queued | submitting | submit_unknown | pending (accepted) | processing | downloading | completed | failed
  videoStoragePath: text('video_storage_path'),           // Supabase Storage path (replaces local path)
  mediaGenerationId: text('media_generation_id'),         // useapi.net mediaGenerationId for concatenate
  durationSeconds: integer('duration_seconds'),
  errorMessage: text('error_message'),
  creatorFeedback: text('creator_feedback'),
  claimedAt: bigint('claimed_at', { mode: 'number' }),      // lease timestamp; null = unclaimed
  // migration 0030: phase-aware job state, candidate batch, what was asked for, retry/back-off and timings
  batchId: integer('batch_id'),                           // generation_batches.id; null = a single generation
  model: text('model'),
  provider: text('provider'),
  params: jsonb('params'),                                // { durationSeconds, aspectRatio, resolution, model, ... }
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }),
  nextPollAt: bigint('next_poll_at', { mode: 'number' }),
  submittedAt: bigint('submitted_at', { mode: 'number' }),
  finishedAt: bigint('finished_at', { mode: 'number' }),
  metrics: jsonb('metrics'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const generationUpscales = pgTable('generation_upscales', {
  id: serial('id').primaryKey(),
  videoGenerationId: integer('video_generation_id').notNull().references(() => videoGenerations.id),
  resolution: text('resolution').notNull().default('1080p'),
  status: text('status').notNull().default('queued'),    // queued | submitting | submit_unknown | pending | processing | downloading | completed | failed
  jobId: text('job_id'),
  mediaGenerationId: text('media_generation_id'),
  storagePath: text('storage_path'),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: bigint('next_attempt_at', { mode: 'number' }),
  nextPollAt: bigint('next_poll_at', { mode: 'number' }),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  submittedAt: bigint('submitted_at', { mode: 'number' }),
  finishedAt: bigint('finished_at', { mode: 'number' }),
  errorMessage: text('error_message'),
  metrics: jsonb('metrics'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const generationBatches = pgTable('generation_batches', {
  id: serial('id').primaryKey(),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  promptVersionId: integer('prompt_version_id').notNull().references(() => screenPromptVersions.id),
  kind: text('kind').notNull().default('candidates'),    // candidates | single | generate_all
  params: jsonb('params'),
  createdBy: uuid('created_by'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const promptGenerationTasks = pgTable('prompt_generation_tasks', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  videoScreenId: integer('video_screen_id').references(() => videoScreens.id),
  taskType: text('task_type').notNull().default('generate_prompt'), // 'extract_brief' | 'generate_prompt'
  status: text('status').notNull().default('pending'),    // pending | processing | completed | failed
  claimedAt: bigint('claimed_at', { mode: 'number' }),    // lease timestamp; null = unclaimed
  errorMessage: text('error_message'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const claudeConversations = pgTable('claude_conversations', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  videoScreenId: integer('video_screen_id').references(() => videoScreens.id),
  messagesJson: text('messages_json').notNull().default('[]'),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// ── Worker infrastructure ─────────────────────────────────────────────────────

export const workerLock = pgTable('worker_lock', {
  id: integer('id').primaryKey(),
  ownerToken: text('owner_token').notNull(),
  acquiredAt: bigint('acquired_at', { mode: 'number' }).notNull(),
  heartbeatAt: bigint('heartbeat_at', { mode: 'number' }).notNull(),
});

// ── Admin users (legacy) ──────────────────────────────────────────────────────
// No code reads or writes this table any more: the application has no roles. The table and its rows are kept.

export const adminUsers = pgTable('admin_users', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id').notNull().unique(),
  email: text('email').notNull(),
  addedAt: bigint('added_at', { mode: 'number' }).notNull(),
});

// ── Admin settings ────────────────────────────────────────────────────────────

export const adminSettings = pgTable('admin_settings', {
  id: integer('id').primaryKey().default(1),              // single-row table
  scene1HookInstruction: text('scene1_hook_instruction'), // default hook injected into Scene 1
  compilationCrf: integer('compilation_crf').notNull().default(23),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  lastSeenCredits: integer('last_seen_credits'),
  lastSeenCreditsAt: bigint('last_seen_credits_at', { mode: 'number' }),
});

// ── Video compilations ────────────────────────────────────────────────────────

export const videoCompilations = pgTable('video_compilations', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  status: text('status').notNull().default('pending'),    // pending | processing | completed | failed
  claimedAt: bigint('claimed_at', { mode: 'number' }),    // lease timestamp
  outputStoragePath: text('output_storage_path'),         // Supabase Storage path of compiled video
  errorMessage: text('error_message'),
  version: integer('version'),                            // 1, 2, 3… among a project's SUCCESSFUL compilations; null until completed (see 0024)
  method: text('method'),                                 // 'useapi' | 'ffmpeg'; null for compilations made before 0024
  metrics: jsonb('metrics'),                              // migration 0031
  sourceResolution: text('source_resolution'),            // '1080p' only when every clip was an upscaled file
  fallbackReason: text('fallback_reason'),
  // migration 0033: the immutable snapshot of the approved selections this compilation was made from, and whether the project has moved on since
  selectionKey: text('selection_key'),
  snapshot: jsonb('snapshot'),
  staleAt: bigint('stale_at', { mode: 'number' }),
  staleReason: text('stale_reason'),
  // migration 0034: v1 compilation types and approval
  kind: text('kind'),                                       // NULL (legacy) | 'first_cut' | 'revision' | 'export'
  parentCompilationId: integer('parent_compilation_id'),    // for 'export', the first_cut/revision it was made from
  approvedAt: bigint('approved_at', { mode: 'number' }),    // when a person approved this cut
  approvedBy: uuid('approved_by'),                          // who approved it
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// ── Tester feedback ───────────────────────────────────────────────────────────

export const generationFeedback = pgTable('generation_feedback', {
  id: serial('id').primaryKey(),
  videoGenerationId: integer('video_generation_id').notNull().references(() => videoGenerations.id),
  userId: uuid('user_id').notNull(),                      // tester's auth uid
  hookQuality: integer('hook_quality'),                   // 1–5
  voiceDelivery: integer('voice_delivery'),
  speakingPace: integer('speaking_pace'),
  energyExpressions: integer('energy_expressions'),
  gesturesActions: integer('gestures_actions'),
  visualConsistency: integer('visual_consistency'),
  overallQuality: integer('overall_quality'),
  notes: text('notes'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// ── Compilation scene selections ─────────────────────────────────────────────

export const compilationSceneSelections = pgTable('compilation_scene_selections', {
  id: serial('id').primaryKey(),
  compilationId: integer('compilation_id').notNull().references(() => videoCompilations.id),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  videoGenerationId: integer('video_generation_id').notNull().references(() => videoGenerations.id),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// ── Project testers ───────────────────────────────────────────────────────────

export const projectTesters = pgTable('project_testers', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  userId: uuid('user_id').notNull(),
  invitedAt: bigint('invited_at', { mode: 'number' }).notNull(),
}, (table) => ({
  uniqueProjectUser: unique().on(table.videoProjectId, table.userId),
}));

// ── B-roll Library ───────────────────────────────────────────────────────────

export const brollClips = pgTable('broll_clips', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  title: text('title').notNull(),
  storagePath: text('storage_path').notNull(),
  thumbnailStoragePath: text('thumbnail_storage_path'),
  signedUrl: text('signed_url'),
  signedUrlExpiresAt: bigint('signed_url_expires_at', { mode: 'number' }),
  thumbnailSignedUrl: text('thumbnail_signed_url'),
  thumbnailSignedUrlExpiresAt: bigint('thumbnail_signed_url_expires_at', { mode: 'number' }),
  mimeType: text('mime_type').notNull().default('video/mp4'),
  fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }),
  durationSeconds: integer('duration_seconds'),
  aiTags: text('ai_tags'),                    // JSON string[]
  aiMood: text('ai_mood'),
  aiSceneType: text('ai_scene_type'),
  aiSubjects: text('ai_subjects'),             // JSON string[]
  aiSummary: text('ai_summary'),
  processingStatus: text('processing_status').notNull().default('pending'), // pending | processing | completed | failed | skipped
  processingError: text('processing_error'),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  reviewStatus: text('review_status').notNull().default('unreviewed'),     // unreviewed | approved | rejected | on_hold | archived
  reviewedAt: bigint('reviewed_at', { mode: 'number' }),
  reviewedBy: uuid('reviewed_by'),
  // Legacy: migration 0022 added a clearance_status column to broll_clips. The library no longer has a clearance
  // concept, so it is deliberately not declared here and the application never reads or writes it. The column is
  // left in the database (dropping it would be a needless destructive change); it keeps its default.
  userTags: text('user_tags'),                 // JSON string[]
  category: text('category'),
  notes: text('notes'),
  qualityRating: integer('quality_rating'),    // 1–5
  subject: text('subject'),
  activity: text('activity'),
  setting: text('setting'),
  brand: text('brand'),
  description: text('description'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const brollCategories = pgTable('broll_categories', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  description: text('description'),
  scope: text('scope').notNull().default('soma'),  // 'soma' | 'brand'
  brandScope: text('brand_scope'),                  // non-null when scope='brand'
  parentId: integer('parent_id'),                   // self-ref; no Drizzle FK to avoid circular type
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const brollClipCategories = pgTable('broll_clip_categories', {
  clipId: integer('clip_id').notNull().references(() => brollClips.id, { onDelete: 'cascade' }),
  categoryId: integer('category_id').notNull().references(() => brollCategories.id, { onDelete: 'cascade' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// One row per brand or brand-like element visible in a clip. Descriptive metadata that helps people understand
// and find footage; it has no approval status. broll_clips.brand keeps the hero brand for the brand filter and
// brand-scoped categories. brandName is null when the identity is unknown. See migration 0022 for constraints.
// Legacy: the table also has a clearance_status column (migration 0022). It is not declared here and is unused.
export const brollClipBrands = pgTable('broll_clip_brands', {
  id: serial('id').primaryKey(),
  clipId: integer('clip_id').notNull().references(() => brollClips.id, { onDelete: 'cascade' }),
  brandName: text('brand_name'),                                            // null when the identity is unknown
  role: text('role').notNull(),                                             // hero | incidental | client_product | unresolved
  note: text('note'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const brollFeedback = pgTable('broll_feedback', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  clipId: integer('clip_id').references(() => brollClips.id, { onDelete: 'set null' }),
  text: text('text').notNull(),
  nextAction: text('next_action').notNull(), // 'Film it' | 'Generate it' | 'Fix the details' | 'Replace the clip' | 'Remove the clip'
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// ── Analytics ─────────────────────────────────────────────────────────────────

export const analyticsEvents = pgTable('analytics_events', {
  id: serial('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  videoProjectId: integer('video_project_id').references(() => videoProjects.id),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// ── Storage location registry ────────────────────────────────────────────────
// Which provider holds each stored file. A missing row means Supabase Storage (where everything started), so the
// table can be empty or absent and the app behaves as before. Rows are added when a file is copied to R2 (and flipped
// back to 'supabase' to roll a file back).
export const storageObjects = pgTable('storage_objects', {
  bucket: text('bucket').notNull(),                       // logical bucket: 'videos' | 'uploads'
  key: text('key').notNull(),                             // object key, identical in both providers
  provider: text('provider').notNull(),                   // 'supabase' | 'r2'
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  contentType: text('content_type'),
  sha256: text('sha256'),                                 // SHA-256 of the bytes, recorded when the copy was verified
  verifiedAt: bigint('verified_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.bucket, table.key] }),
}));

// ── Character B-roll Studio (migration 0025) ─────────────────────────────────
// Scene Pack Repository + Studio projects. All tables are prefixed studio_ and are additive. Constraints, triggers and
// the generated search column live in the migration; see drizzle/pg/0025_studio.sql for the invariants they enforce.

export const studioPacks = pgTable('studio_packs', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  profile: jsonb('profile'),                               // AI-derived summary used for recommendations
  profileStale: boolean('profile_stale').notNull().default(true),
  importKey: text('import_key'),                           // permanent external identity (migration 0027); set once, unique
  archivedAt: bigint('archived_at', { mode: 'number' }),
  createdBy: uuid('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// The immutable source images of a pack: file, hash, type, size and pack never change after insert (database trigger).
export const studioAssets = pgTable('studio_assets', {
  id: serial('id').primaryKey(),
  packId: integer('pack_id').notNull().references(() => studioPacks.id),
  storageKey: text('storage_key').notNull().unique(),      // R2 key in the 'uploads' bucket
  thumbKey: text('thumb_key'),
  originalFilename: text('original_filename'),
  mime: text('mime').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  width: integer('width'),
  height: integer('height'),
  sha256: text('sha256').notNull(),
  ingestGroup: text('ingest_group'),
  // Permanent identity of the SOURCE IMAGE (IMG-001...). A row is one version of it in one pack; archived older versions keep the key, one ACTIVE row may carry it.
  importKey: text('import_key'),
  analysisStatus: text('analysis_status').notNull().default('pending'), // pending | processing | completed | failed | skipped
  analysisError: text('analysis_error'),
  analysisAttempts: integer('analysis_attempts').notNull().default(0),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  archivedAt: bigint('archived_at', { mode: 'number' }),
  archivedBy: uuid('archived_by'),
  createdBy: uuid('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

// Three metadata layers, kept apart. The value of a field is decided per field: the manual one if its key is present in `manual`
// (even a deliberate null = cleared on purpose), else the imported one (`imported.fields`), else the AI one. Re-analysis writes `ai`
// only; a person's edit writes `manual` only; an import writes `imported` only. search_tsv (generated, in the migration) is not
// declared here: it is queried with raw SQL.
export const studioAssetMetadata = pgTable('studio_asset_metadata', {
  assetId: integer('asset_id').primaryKey().references(() => studioAssets.id),
  ai: jsonb('ai'),
  manual: jsonb('manual').notNull().default({}),
  imported: jsonb('imported').notNull().default({}),       // migration 0027: { fields, composition, operational, technical, source, status, version, lineage }
  aiModel: text('ai_model'),
  aiVersion: integer('ai_version'),
  aiAnalyzedAt: bigint('ai_analyzed_at', { mode: 'number' }),
  manualUpdatedBy: uuid('manual_updated_by'),
  manualUpdatedAt: bigint('manual_updated_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const studioProjects = pgTable('studio_projects', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  characterKey: text('character_key'),                     // the one base character image (R2)
  characterMime: text('character_mime'),
  characterMediaRef: text('character_media_ref'),
  script: text('script').notNull().default(''),
  scriptHash: text('script_hash'),
  analysisStatus: text('analysis_status').notNull().default('idle'), // idle | processing | completed | failed
  analysisError: text('analysis_error'),
  analysisAt: bigint('analysis_at', { mode: 'number' }),
  recommendations: jsonb('recommendations'),
  recommendationsScriptHash: text('recommendations_script_hash'),
  createdBy: uuid('created_by').notNull(),
  archivedAt: bigint('archived_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const studioProjectPacks = pgTable('studio_project_packs', {
  projectId: integer('project_id').notNull().references(() => studioProjects.id),
  packId: integer('pack_id').notNull().references(() => studioPacks.id),
  source: text('source').notNull(),                        // recommended | manual
  approvedBy: uuid('approved_by').notNull(),
  approvedAt: bigint('approved_at', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.projectId, table.packId] }),
}));

export const studioSelections = pgTable('studio_selections', {
  projectId: integer('project_id').notNull().references(() => studioProjects.id),
  assetId: integer('asset_id').notNull(),
  packId: integer('pack_id').notNull(),
  addedBy: uuid('added_by').notNull(),
  addedAt: bigint('added_at', { mode: 'number' }).notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.projectId, table.assetId] }),
}));

export const studioBatches = pgTable('studio_batches', {
  id: serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => studioProjects.id),
  createdBy: uuid('created_by').notNull(),
  provider: text('provider').notNull(),
  providerConfig: jsonb('provider_config'),
  characterKey: text('character_key').notNull(),
  totalJobs: integer('total_jobs').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const studioJobs = pgTable('studio_jobs', {
  id: serial('id').primaryKey(),
  batchId: integer('batch_id').notNull().references(() => studioBatches.id),
  projectId: integer('project_id').notNull().references(() => studioProjects.id),
  assetId: integer('asset_id').notNull(),
  packId: integer('pack_id').notNull(),
  sourceKey: text('source_key').notNull(),
  characterKey: text('character_key').notNull(),
  provider: text('provider').notNull(),
  providerJobId: text('provider_job_id'),
  status: text('status').notNull().default('queued'),      // queued | submitting | submit_unknown | processing | succeeded | failed | canceled
  attempt: integer('attempt').notNull().default(1),
  submitAttempts: integer('submit_attempts').notNull().default(0),
  ambiguousAt: bigint('ambiguous_at', { mode: 'number' }),
  retryOfJobId: integer('retry_of_job_id'),
  request: jsonb('request'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  errorRetryable: boolean('error_retryable'),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  nextPollAt: bigint('next_poll_at', { mode: 'number' }),
  pollCount: integer('poll_count').notNull().default(0),
  createdBy: uuid('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  startedAt: bigint('started_at', { mode: 'number' }),
  finishedAt: bigint('finished_at', { mode: 'number' }),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const studioOutputs = pgTable('studio_outputs', {
  id: serial('id').primaryKey(),
  jobId: integer('job_id').notNull().references(() => studioJobs.id),
  projectId: integer('project_id').notNull().references(() => studioProjects.id),
  assetId: integer('asset_id').notNull().references(() => studioAssets.id),
  storageKey: text('storage_key').notNull().unique(),
  thumbKey: text('thumb_key'),
  mime: text('mime').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  width: integer('width'),
  height: integer('height'),
  sha256: text('sha256').notNull(),
  reviewStatus: text('review_status').notNull().default('pending'), // pending | saved | rejected
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: bigint('reviewed_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// ── Studio lifecycle and cost controls (migration 0026) ─────────────────────

export const studioDeletedKeys = pgTable('studio_deleted_keys', {
  key: text('key').primaryKey(),
  reason: text('reason').notNull(),
  requestedAt: bigint('requested_at', { mode: 'number' }).notNull(),
  removedAt: bigint('removed_at', { mode: 'number' }),
});

export const studioUploadIntents = pgTable('studio_upload_intents', {
  key: text('key').primaryKey(),
  kind: text('kind').notNull(),                 // asset | character
  projectId: integer('project_id'),
  packId: integer('pack_id'),
  state: text('state').notNull().default('issued'), // issued | registered
  createdBy: uuid('created_by'),
  issuedAt: bigint('issued_at', { mode: 'number' }).notNull(),
  registeredAt: bigint('registered_at', { mode: 'number' }),
});

export const studioWorkerStatus = pgTable('studio_worker_status', {
  workerId: text('worker_id').primaryKey(),
  provider: text('provider'),
  mode: text('mode').notNull(),                 // disabled | mock | real
  generationReady: boolean('generation_ready').notNull(),
  r2Ready: boolean('r2_ready').notNull(),
  workerEnabled: boolean('worker_enabled').notNull(),
  analysisReady: boolean('analysis_ready').notNull(),
  details: jsonb('details'),
  startedAt: bigint('started_at', { mode: 'number' }).notNull(),
  lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
});

export const studioBudgetUsage = pgTable('studio_budget_usage', {
  kind: text('kind').notNull(),
  windowStart: bigint('window_start', { mode: 'number' }).notNull(),
  reserved: integer('reserved').notNull().default(0),
  refunded: integer('refunded').notNull().default(0),
  succeeded: integer('succeeded').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  limitPerWindow: integer('limit_per_window'),
  exhaustedAt: bigint('exhausted_at', { mode: 'number' }),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.kind, t.windowStart] }) }));

// ── B-roll overlays (migration 0028) ─────────────────────────────────

export const characterBrollItems = pgTable('character_broll_items', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  studioAssetId: integer('studio_asset_id').notNull().references(() => studioAssets.id),
  intendedAction: text('intended_action').notNull().default(''),
  studioJobId: integer('studio_job_id').references(() => studioJobs.id),
  studioOutputId: integer('studio_output_id').references(() => studioOutputs.id),
  imageStatus: text('image_status').notNull().default('pending'),   // pending | generating | ready | approved | rejected | failed
  imageError: text('image_error'),
  imageApprovedAt: bigint('image_approved_at', { mode: 'number' }),
  imageApprovedBy: uuid('image_approved_by'),
  motionPrompt: text('motion_prompt'),
  promptEdited: boolean('prompt_edited').notNull().default(false),
  clipStatus: text('clip_status').notNull().default('not_started'), // not_started | queued | submitting | submit_unknown | processing | ready | failed
  clipAttempt: integer('clip_attempt').notNull().default(0),
  clipProvider: text('clip_provider'),
  clipEndpoint: text('clip_endpoint'),
  idempotencyKey: text('idempotency_key'),
  providerRequestId: text('provider_request_id'),
  submittedAt: bigint('submitted_at', { mode: 'number' }),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  pollCount: integer('poll_count').notNull().default(0),
  nextPollAt: bigint('next_poll_at', { mode: 'number' }),
  clipErrorCode: text('clip_error_code'),
  clipErrorMessage: text('clip_error_message'),
  clipRetryable: boolean('clip_retryable'),
  clipStoragePath: text('clip_storage_path'),
  clipWidth: integer('clip_width'),
  clipHeight: integer('clip_height'),
  clipDurationMs: integer('clip_duration_ms'),
  clipProbe: jsonb('clip_probe'),
  createdBy: uuid('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const videoOverlays = pgTable('video_overlays', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  kind: text('kind').notNull(),                                     // generic | character
  track: integer('track').notNull().default(0),
  anchorScreenId: integer('anchor_screen_id').notNull().references(() => videoScreens.id),
  startOffsetMs: integer('start_offset_ms').notNull(),              // relative to the anchor Flow scene's start
  durationMs: integer('duration_ms').notNull(),
  sourceStartMs: integer('source_start_ms').notNull().default(0),
  assetStoragePath: text('asset_storage_path'),                     // the silent normalised project copy ('videos' bucket)
  assetWidth: integer('asset_width'),
  assetHeight: integer('asset_height'),
  assetDurationMs: integer('asset_duration_ms'),
  brollClipId: integer('broll_clip_id').references(() => brollClips.id),
  characterItemId: integer('character_item_id').references(() => characterBrollItems.id),
  status: text('status').notNull().default('preparing'),            // preparing | ready | failed
  placementSource: text('placement_source').notNull().default('manual'), // migration 0029: 'auto' (system arranged) | 'manual' (a person placed or edited it)
  errorMessage: text('error_message'),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  createdBy: uuid('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const videoCompilationOverlays = pgTable('video_compilation_overlays', {
  id: serial('id').primaryKey(),
  compilationId: integer('compilation_id').notNull().references(() => videoCompilations.id),
  overlayId: integer('overlay_id').references(() => videoOverlays.id),
  kind: text('kind').notNull(),
  track: integer('track').notNull().default(0),
  anchorScreenId: integer('anchor_screen_id').notNull().references(() => videoScreens.id),
  startOffsetMs: integer('start_offset_ms').notNull(),
  durationMs: integer('duration_ms').notNull(),
  sourceStartMs: integer('source_start_ms').notNull().default(0),
  assetStoragePath: text('asset_storage_path').notNull(),
  assetWidth: integer('asset_width'),
  assetHeight: integer('asset_height'),
  assetDurationMs: integer('asset_duration_ms'),
  resolvedStartMs: integer('resolved_start_ms'),
  resolvedEndMs: integer('resolved_end_ms'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

// Columns that migration 0028 added to EXISTING tables are deliberately not part of those tables' definitions above: every Flow and Studio
// query selects all of a table's declared columns, so declaring them there would make those queries depend on the migration having been
// applied. They are read and written only through these narrow views, used only by the B-roll overlay code (behind its feature flag).
export const studioProjectLinks = pgTable('studio_projects', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id'),      // the video project whose Character B-roll jobs this Studio project holds
});
export const videoCompilationOverlayCounts = pgTable('video_compilations', {
  id: serial('id').primaryKey(),
  overlayCount: integer('overlay_count'),           // how many B-roll overlays this compilation was asked to include (0 = plain Flow)
});

// ── v1 tables (migrations 0034–0036) ─────────────────────────────────────────

export const notifications = pgTable('notifications', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  type: text('type').notNull(),
  subjectId: integer('subject_id').notNull(),
  message: text('message').notNull(),
  readAt: bigint('read_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const brollRecommendations = pgTable('broll_recommendations', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  kind: text('kind').notNull(),
  assetRef: text('asset_ref'),
  startOffsetMs: integer('start_offset_ms').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  details: jsonb('details'),
  status: text('status').notNull().default('pending'),
  note: text('note'),
  overlayId: integer('overlay_id').references(() => videoOverlays.id),
  characterItemId: integer('character_item_id').references(() => characterBrollItems.id),
  identityStatus: text('identity_status'),
  identityAttempts: integer('identity_attempts').notNull().default(0),
  identityImagePath: text('identity_image_path'),
  selectedTakeId: integer('selected_take_id'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const characterBrollTakes = pgTable('character_broll_takes', {
  id: serial('id').primaryKey(),
  recommendationId: integer('recommendation_id').notNull().references(() => brollRecommendations.id),
  takeNumber: integer('take_number').notNull().default(1),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  model: text('model'),
  durationSeconds: integer('duration_seconds'),
  jobId: text('job_id'),
  storagePath: text('storage_path'),
  errorMessage: text('error_message'),
  claimedAt: bigint('claimed_at', { mode: 'number' }),
  nextPollAt: bigint('next_poll_at', { mode: 'number' }),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const v1PendingChanges = pgTable('v1_pending_changes', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id),
  videoScreenId: integer('video_screen_id').notNull().references(() => videoScreens.id),
  durationSeconds: integer('duration_seconds').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

export const mediaEditPlans = pgTable('media_edit_plans', {
  id: serial('id').primaryKey(),
  videoGenerationId: integer('video_generation_id').notNull().references(() => videoGenerations.id),
  trimStartMs: integer('trim_start_ms').notNull().default(0),
  trimEndMs: integer('trim_end_ms').notNull().default(0),
  source: text('source').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/** Prompt skills people edit in the app. `key` is what video_projects.skill_version holds. */
export const skills = pgTable('skills', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  content: text('content').notNull(),
  clipLengths: jsonb('clip_lengths').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  archivedAt: bigint('archived_at', { mode: 'number' }),
  updatedBy: text('updated_by'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

/** What a skill said before each save. */
export const skillRevisions = pgTable('skill_revisions', {
  id: serial('id').primaryKey(),
  skillId: integer('skill_id').notNull().references(() => skills.id),
  name: text('name').notNull(),
  content: text('content').notNull(),
  clipLengths: jsonb('clip_lengths').notNull(),
  savedBy: text('saved_by'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});

/** The worker's latest findings for the Status page (worker, flow, claude), and the Claude balance a person entered (claude_balance). */
export const serviceStatus = pgTable('service_status', {
  key: text('key').primaryKey(),
  data: jsonb('data').notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

/** Model calls made before they are needed (services/prepared-work.ts). */
export const preparedWork = pgTable('prepared_work', {
  videoProjectId: integer('video_project_id').notNull().references(() => videoProjects.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  basis: text('basis').notNull(),
  result: jsonb('result').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
}, (t) => [primaryKey({ columns: [t.videoProjectId, t.kind] })]);

export const claudeUsage = pgTable('claude_usage', {
  id: serial('id').primaryKey(),
  videoProjectId: integer('video_project_id'),
  model: text('model').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  costUsd: doublePrecision('cost_usd').notNull().default(0),
  error: text('error'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
});
