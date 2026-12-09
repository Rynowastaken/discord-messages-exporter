/**
 * Export library: finds finished job outputs and imported JSON files, builds a
 * local SQLite index for each one, and serves paged message/stat queries.
 *
 * The index is an implementation detail. Nothing here mutates the export file.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scanExportFile } from "../src/export-file.js";
import { EXPORTS_DIR, RUNS_DIR } from "./paths.js";

export type ExportKind = "job" | "import";
export type ExportStatus =
  | "unindexed"
  | "indexing"
  | "ready"
  | "failed";

export interface ExportMetadata {
  mode?: string;
  channel?: { id?: string; name?: string | null };
  guild?: { id?: string; name?: string | null };
  target_user_id?: string | null;
  target_username?: string | null;
  author?: {
    id?: string;
    name?: string | null;
    global_name?: string | null;
  } | null;
  ordering?: string;
  attachments_note?: string;
  channels?: Array<{
    id?: string;
    name?: string;
    status?: string;
  }>;
  window?: { since?: string | null; until?: string | null };
  crawl?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExportSummary {
  id: string;
  kind: ExportKind;
  name: string;
  status: ExportStatus;
  progress: number;
  indexed: number;
  message_count: number | null;
  size_bytes: number;
  created_at: string;
  modified_at: string;
  metadata: ExportMetadata | null;
  error: string | null;
  has_attachments: boolean;
}

interface ExportRecord extends ExportSummary {
  sourcePath: string;
  indexPath: string;
  directory: string;
}

export interface FacetValue {
  id: string;
  name: string;
  count: number;
}

export type MessageContentKind =
  | "text"
  | "media"
  | "images"
  | "videos"
  | "audio"
  | "files"
  | "code"
  | "links"
  | "stickers";

export interface ContentFacet {
  id: MessageContentKind;
  count: number;
}

export interface ExportFacets {
  authors: FacetValue[];
  channels: FacetValue[];
  content: ContentFacet[];
  first_timestamp: string | null;
  last_timestamp: string | null;
}

export interface MessageSummary {
  id: string;
  timestamp: string;
  author_id: string | null;
  author_name: string | null;
  author_global_name: string | null;
  author_avatar_url: string | null;
  author_bot: boolean;
  channel_id: string | null;
  channel_name: string | null;
  content: string;
  content_length: number;
  attachment_count: number;
  reaction_count: number;
  reactions: Array<{ emoji: string; emoji_id: string | null; count: number }>;
  embeds: MessageEmbedSummary[];
  stickers: MessageStickerSummary[];
  mentions: MessageMentionSummary[];
  reply_to_id: string | null;
  edited: boolean;
}

export interface MessageMentionSummary {
  id: string;
  name: string | null;
  avatar_url: string | null;
}

export interface MessageEmbedSummary {
  type: string | null;
  title: string | null;
  description: string | null;
  url: string | null;
  provider: string | null;
  author: string | null;
  thumbnail_url: string | null;
  image_url: string | null;
  video_url: string | null;
}

export interface MessageStickerSummary {
  id: string;
  name: string | null;
  format_type: number | null;
}

export interface MessagePage {
  messages: MessageSummary[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
}

export interface ExportFilters {
  q?: string;
  author?: string;
  channel?: string;
  from?: string;
  to?: string;
  weekday?: number;
  hour?: number;
  content?: MessageContentKind;
}

export interface ExportStats {
  scope: "all" | "filtered";
  timezone: string;
  timezone_label: string;
  total: number;
  authors: number;
  channels: number;
  first_timestamp: string | null;
  last_timestamp: string | null;
  active_days: number;
  attachments: number;
  reactions: number;
  edited: number;
  replies: number;
  average_length: number;
  median_length: number;
  messages_per_active_day: number;
  night_share: number;
  reply_rate: number;
  edit_rate: number;
  attachment_rate: number;
  link_rate: number;
  longest_streak_days: number;
  busiest_day: { day: string; count: number } | null;
  busiest_hour: { weekday: number; hour: number; count: number } | null;
  longest_gap: { seconds: number; from: string; to: string } | null;
  longest_message: {
    id: string;
    author_name: string;
    length: number;
    content: string;
  } | null;
  first_message: {
    id: string;
    timestamp: string;
    author_name: string;
    content: string;
  } | null;
  last_message: {
    id: string;
    timestamp: string;
    author_name: string;
    content: string;
  } | null;
  activity: Array<{ day: string; count: number }>;
  clock: Array<{ weekday: number; hour: number; count: number }>;
  top_authors: FacetValue[];
  top_channels: FacetValue[];
  attachment_types: Array<{ type: string; count: number }>;
  top_reactions: Array<{ emoji: string; emoji_id: string | null; count: number }>;
  top_domains: Array<{ domain: string; count: number }>;
  top_words: Array<{ word: string; count: number }>;
  length_buckets: Array<{ label: string; count: number }>;
}

export interface CheckpointAuthor {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  count: number;
  share: number;
}

export interface CheckpointFocusAuthor extends CheckpointAuthor {
  rank: number | null;
}

export interface CheckpointSidekick {
  mode: "duo" | "sidekick";
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  sent: number;
  received: number;
  total: number;
}

export type CheckpointArchetypeId =
  | "night-owl"
  | "code-crafter"
  | "link-curator"
  | "media-vault"
  | "thread-starter"
  | "essayist"
  | "town-square"
  | "steady-signal";

export type CheckpointArchetypeIcon =
  | "Moon"
  | "Code2"
  | "Link2"
  | "Image"
  | "Reply"
  | "FileText"
  | "MessagesSquare"
  | "Activity";

export interface CheckpointArchetype {
  id: CheckpointArchetypeId;
  title: string;
  icon: CheckpointArchetypeIcon;
  evidence: string;
  metric_key:
    | "night_share"
    | "code_rate"
    | "link_rate"
    | "attachment_rate"
    | "reply_rate"
    | "average_length"
    | "authors"
    | "messages_per_active_day";
  metric_value: number;
}

export interface CheckpointHighlightMessage {
  id: string;
  timestamp: string;
  author_id: string | null;
  author_name: string;
  length: number;
  content: string;
}

export interface CheckpointHighlights {
  longest: CheckpointHighlightMessage | null;
  first: CheckpointHighlightMessage | null;
  last: CheckpointHighlightMessage | null;
}

export interface CheckpointMonthlyPoint {
  month: string;
  count: number;
}

export interface CheckpointRelationNode {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  messages: number;
  replies_sent: number;
  replies_received: number;
  is_focus?: boolean;
}

export interface CheckpointRelationEdge {
  source: string;
  target: string;
  count: number;
}

export interface CheckpointRelationGraph {
  mode: "server" | "author";
  nodes: CheckpointRelationNode[];
  edges: CheckpointRelationEdge[];
  total_replies: number;
}

export interface CheckpointData {
  year: number | null;
  available_years: number[];
  scope_total: number;
  author_share: number | null;
  focus_author: CheckpointFocusAuthor | null;
  stats: ExportStats;
  code_messages: number;
  code_rate: number;
  media_messages: number;
  media_rate: number;
  top_authors_rich: CheckpointAuthor[];
  top_sidekick: CheckpointSidekick | null;
  relation_graph: CheckpointRelationGraph;
  monthly_series: CheckpointMonthlyPoint[];
  highlights: CheckpointHighlights;
  archetype: CheckpointArchetype | null;
}

const INDEX_SCHEMA = 6;

interface IndexMeta {
  schema_version: number;
  message_count: number;
  metadata: ExportMetadata | null;
  source_size: number;
  source_mtime_ms: number;
}

const records = new Map<string, ExportRecord>();
const indexing = new Map<string, Promise<void>>();
const dbPool = new Map<string, DatabaseSync>();
const facetsCache = new Map<string, ExportFacets>();
const statsCache = new Map<string, ExportStats>();
const checkpointCache = new Map<string, CheckpointData>();
let refreshInFlight: Promise<ExportSummary[]> | null = null;

const MAX_DB_POOL = 8;
const MAX_QUERY_CACHE = 32;
const IMPORT_ID = /^import-[a-f0-9]{12}$/;
const JOB_ID = /^job-[A-Za-z0-9_-]{1,80}$/;
const MAX_NAME = 160;

let libraryRunsDir = RUNS_DIR;
let libraryExportsDir = EXPORTS_DIR;

function evictExportCaches(id?: string): void {
  if (!id) {
    for (const db of dbPool.values()) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    dbPool.clear();
    facetsCache.clear();
    statsCache.clear();
    checkpointCache.clear();
    return;
  }
  const record = records.get(id);
  if (record) {
    const db = dbPool.get(record.indexPath);
    if (db) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
      dbPool.delete(record.indexPath);
    }
  }
  const prefix = `${id}:`;
  for (const key of facetsCache.keys()) {
    if (key.startsWith(prefix)) facetsCache.delete(key);
  }
  for (const key of statsCache.keys()) {
    if (key.startsWith(prefix)) statsCache.delete(key);
  }
  for (const key of checkpointCache.keys()) {
    if (key.startsWith(prefix)) checkpointCache.delete(key);
  }
}

export function closeExportCaches(): void {
  evictExportCaches();
}

/** Point the library at other directories. Used by tests and deployments. */
export function configureExportLibrary(options: {
  runsDir?: string;
  exportsDir?: string;
}): void {
  if (options.runsDir) libraryRunsDir = options.runsDir;
  if (options.exportsDir) libraryExportsDir = options.exportsDir;
  evictExportCaches();
  records.clear();
}

function nowIso(): string {
  return new Date().toISOString();
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function hostTimezoneInfo(): { timezone: string; timezone_label: string } {
  const timezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  let timezone_label = timezone;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const offset = parts.find((part) => part.type === "timeZoneName")?.value;
    if (offset) {
      timezone_label = offset === "GMT" ? "UTC" : offset;
    }
  } catch {
    // Fall back to the resolved IANA timezone name.
  }
  return { timezone, timezone_label };
}

function localBoundaryToUtc(date: Date, edge: "start" | "end"): string {
  const iso = date.toISOString();
  // Omit .000Z on lower bounds so exact-second +00:00 rows sort >= from.
  return edge === "start" ? iso.slice(0, 19) : iso;
}

function normalizeDateBound(value: string, edge: "start" | "end"): string {
  const match = DATE_ONLY_RE.exec(value.trim());
  if (!match) return value;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const boundary =
    edge === "start"
      ? new Date(year, month, day, 0, 0, 0, 0)
      : new Date(year, month, day, 23, 59, 59, 999);
  return Number.isNaN(boundary.getTime())
    ? value
    : localBoundaryToUtc(boundary, edge);
}

function asNumber(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function publicRecord(record: ExportRecord): ExportSummary {
  const {
    sourcePath: _sourcePath,
    indexPath: _indexPath,
    directory: _directory,
    ...summary
  } = record;
  return summary;
}

function cleanName(value: string): string {
  const base = value.split(/[/\\]/).pop() ?? value;
  return base.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, MAX_NAME);
}

type InferredMode = "author" | "channel" | "server" | null;

function inferredMode(metadata: ExportMetadata | null): InferredMode {
  if (!metadata) return null;
  if (
    metadata.mode === "author" ||
    metadata.mode === "channel" ||
    metadata.mode === "server"
  ) {
    return metadata.mode;
  }
  if (metadata.target_user_id) return "author";
  if ((metadata.channels?.length ?? 0) > 0) return "server";
  if (metadata.channel?.id || metadata.channel?.name) return "channel";
  return null;
}

function labelFor(
  metadata: ExportMetadata | null,
  fallback: string
): string {
  if (!metadata) return fallback;
  const mode = inferredMode(metadata);
  if (mode === "server") {
    return metadata.guild?.name || `server ${metadata.guild?.id ?? ""}`;
  }
  if (mode === "channel" && metadata.channel?.name) {
    return `#${metadata.channel.name}`;
  }
  if (mode === "author") {
    const person =
      metadata.author?.global_name ||
      metadata.author?.name ||
      metadata.target_username ||
      null;
    if (person) return person;
    if (metadata.target_user_id) return `user ${metadata.target_user_id}`;
  }
  if (mode === "channel" || metadata.channel?.name) {
    return metadata.channel?.name
      ? `#${metadata.channel.name}`
      : fallback;
  }
  return fallback;
}

async function readMetadataPreview(
  sourcePath: string
): Promise<ExportMetadata | null> {
  let handle;
  try {
    handle = await open(sourcePath, "r");
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const key = text.indexOf('"export_metadata"');
    if (key < 0) return null;
    const start = text.indexOf("{", key);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          return JSON.parse(text.slice(start, index + 1)) as ExportMetadata;
        }
      }
    }
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
  return null;
}

function readIndexMeta(indexPath: string): IndexMeta | null {
  if (!existsSync(indexPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    const rows = db
      .prepare("SELECT key, value FROM meta")
      .all() as Array<{ key: string; value: string }>;
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const metadataRaw = values.get("metadata");
    return {
      schema_version: asNumber(values.get("schema_version"), 0),
      message_count: asNumber(values.get("message_count")),
      metadata: metadataRaw
        ? (JSON.parse(metadataRaw) as ExportMetadata)
        : null,
      source_size: asNumber(values.get("source_size"), -1),
      source_mtime_ms: asNumber(values.get("source_mtime_ms"), -1),
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function readIndexedAuthorFromDb(
  db: DatabaseSync,
  authorId: string
): { name?: string | null; global_name?: string | null } | null {
  const row = db
    .prepare(
      `SELECT author_name, author_global_name FROM messages
       WHERE author_id = ?
         AND (COALESCE(author_global_name, '') <> ''
           OR COALESCE(author_name, '') <> '')
       ORDER BY id LIMIT 1`
    )
    .get(authorId) as
    | { author_name?: string | null; author_global_name?: string | null }
    | undefined;
  if (!row) return null;
  return {
    name: row.author_name || null,
    global_name: row.author_global_name || null,
  };
}

function readIndexedAuthor(
  indexPath: string,
  authorId: string
): { name?: string | null; global_name?: string | null } | null {
  if (!existsSync(indexPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true });
    return readIndexedAuthorFromDb(db, authorId);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

async function considerSource(
  id: string,
  kind: ExportKind,
  sourcePath: string,
  indexPath: string,
  directory: string,
  displayName: string,
  createdAt?: string
): Promise<void> {
  if (records.get(id)?.status === "indexing") return;
  let info;
  try {
    info = await stat(sourcePath);
  } catch {
    return;
  }
  if (!info.isFile()) return;

  const previous = records.get(id);
  const indexMeta = readIndexMeta(indexPath);
  const mtime = Math.floor(info.mtimeMs);
  const fresh =
    indexMeta !== null &&
    indexMeta.schema_version === INDEX_SCHEMA &&
    indexMeta.source_size === info.size &&
    indexMeta.source_mtime_ms === mtime;
  const metadata =
    indexMeta?.metadata ??
    previous?.metadata ??
    (await readMetadataPreview(sourcePath));
  if (
    fresh &&
    metadata?.target_user_id &&
    (!metadata.mode || metadata.mode === "author") &&
    !metadata.author
  ) {
    const author = readIndexedAuthor(indexPath, metadata.target_user_id);
    if (author) {
      metadata.author = { id: metadata.target_user_id, ...author };
    }
  }
  const record: ExportRecord = {
    id,
    kind,
    name: labelFor(metadata, previous?.name ?? displayName),
    status: fresh ? "ready" : "unindexed",
    progress: fresh ? 1 : 0,
    indexed: fresh ? (indexMeta?.message_count ?? 0) : 0,
    message_count: fresh ? (indexMeta?.message_count ?? 0) : null,
    size_bytes: info.size,
    created_at:
      previous?.created_at ??
      createdAt ??
      new Date(info.birthtimeMs || info.mtimeMs).toISOString(),
    modified_at: new Date(info.mtimeMs).toISOString(),
    metadata,
    error: null,
    has_attachments: existsSync(join(directory, "attachments")),
    sourcePath,
    indexPath,
    directory,
  };
  if (previous?.status === "failed" && !fresh) {
    // Keep a failure visible until the user asks to rebuild or reloads.
    record.status = "failed";
    record.error = previous.error;
  }
  records.set(id, record);
}

async function refreshJobs(): Promise<Set<string>> {
  const seen = new Set<string>();
  const hidden = await readHiddenJobs();
  let entries;
  try {
    entries = await readdir(libraryRunsDir, { withFileTypes: true });
  } catch {
    return seen;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(libraryRunsDir, entry.name);
    const sourcePath = join(directory, "messages.json");
    if (!existsSync(sourcePath)) continue;
    const id = `job-${entry.name}`;
    if (!JOB_ID.test(id) || hidden.has(id)) continue;
    seen.add(id);
    await considerSource(
      id,
      "job",
      sourcePath,
      join(directory, "explorer.sqlite"),
      directory,
      `job ${entry.name}`
    );
  }
  return seen;
}

async function refreshImports(): Promise<Set<string>> {
  const seen = new Set<string>();
  let entries;
  try {
    entries = await readdir(libraryExportsDir, { withFileTypes: true });
  } catch {
    return seen;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !IMPORT_ID.test(entry.name)) continue;
    const directory = join(libraryExportsDir, entry.name);
    const sourcePath = join(directory, "messages.json");
    if (!existsSync(sourcePath)) continue;
    seen.add(entry.name);
    let originalName = "export.json";
    let createdAt: string | undefined;
    try {
      const meta = JSON.parse(
        await readFile(join(directory, "import.json"), "utf8")
      ) as { original_name?: string; created_at?: string };
      if (meta.original_name) originalName = cleanName(meta.original_name);
      if (meta.created_at) createdAt = meta.created_at;
    } catch {
      // A missing import.json only costs the display name.
    }
    await considerSource(
      entry.name,
      "import",
      sourcePath,
      join(directory, "explorer.sqlite"),
      directory,
      originalName,
      createdAt
    );
  }
  return seen;
}

export async function refreshExports(): Promise<ExportSummary[]> {
  if (refreshInFlight) return refreshInFlight;
  const task = (async () => {
    await mkdir(libraryExportsDir, { recursive: true });
    const [jobs, imports] = await Promise.all([refreshJobs(), refreshImports()]);
    const seen = new Set([...jobs, ...imports]);
    for (const id of [...records.keys()]) {
      if (!seen.has(id) && records.get(id)?.status !== "indexing") {
        evictExportCaches(id);
        records.delete(id);
      }
    }
    return listExports();
  })();
  refreshInFlight = task;
  try {
    return await task;
  } finally {
    if (refreshInFlight === task) refreshInFlight = null;
  }
}

export function listExports(): ExportSummary[] {
  return [...records.values()]
    .sort((a, b) =>
      a.modified_at < b.modified_at
        ? 1
        : a.modified_at > b.modified_at
          ? -1
          : 0
    )
    .map(publicRecord);
}

export function getExport(id: string): ExportSummary | null {
  const record = records.get(id);
  return record ? publicRecord(record) : null;
}

export function getExportSourcePath(id: string): string | null {
  return records.get(id)?.sourcePath ?? null;
}

export function getExportDirectory(id: string): string | null {
  return records.get(id)?.directory ?? null;
}

export function getExportKind(id: string): ExportKind | null {
  return records.get(id)?.kind ?? null;
}

export async function ensureIndexed(
  id: string
): Promise<ExportSummary | null> {
  const record = records.get(id);
  if (!record) return null;
  if (indexing.has(id)) return publicRecord(record);

  let info;
  try {
    info = await stat(record.sourcePath);
  } catch {
    records.delete(id);
    return null;
  }
  const indexMeta = readIndexMeta(record.indexPath);
  const mtime = Math.floor(info.mtimeMs);
  if (
    record.status === "ready" &&
    indexMeta !== null &&
    indexMeta.schema_version === INDEX_SCHEMA &&
    indexMeta.source_size === info.size &&
    indexMeta.source_mtime_ms === mtime
  ) {
    return publicRecord(record);
  }

  record.status = "indexing";
  record.progress = 0;
  record.indexed = 0;
  record.error = null;
  record.size_bytes = info.size;
  const job = (async () => {
    try {
      const result = await buildIndex(
        record.sourcePath,
        record.indexPath,
        (bytes, indexed) => {
          record.indexed = indexed;
          record.progress = info.size
            ? Math.min(0.99, bytes / info.size)
            : 0;
        }
      );
      record.status = "ready";
      record.progress = 1;
      record.indexed = result.count;
      record.message_count = result.count;
      record.metadata = result.metadata;
      if (record.kind === "job") {
        record.name = labelFor(result.metadata, record.name);
      }
      record.error = null;
    } catch (err) {
      record.status = "failed";
      record.progress = 0;
      record.error = err instanceof Error ? err.message : String(err);
    } finally {
      indexing.delete(id);
    }
  })();
  indexing.set(id, job);
  return publicRecord(record);
}

export async function removeImport(id: string): Promise<boolean> {
  const record = records.get(id);
  if (!record || record.kind !== "import") return false;
  evictExportCaches(id);
  records.delete(id);
  await rm(record.directory, { recursive: true, force: true });
  return true;
}

function hiddenJobsPath(): string {
  return join(libraryRunsDir, ".hidden-jobs.json");
}

async function readHiddenJobs(): Promise<Set<string>> {
  try {
    const parsed = JSON.parse(await readFile(hiddenJobsPath(), "utf8"));
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === "string")
        : []
    );
  } catch {
    return new Set();
  }
}

/**
 * Remove a finished job export from the Explorer library without deleting the
 * run's files. The marker lives beside the run directories and is re-read on
 * every refresh, so the export stays hidden across restarts.
 */
export async function hideJobExport(id: string): Promise<boolean> {
  const record = records.get(id);
  if (!record || record.kind !== "job") return false;
  const hidden = await readHiddenJobs();
  hidden.add(id);
  await mkdir(libraryRunsDir, { recursive: true });
  const target = hiddenJobsPath();
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify([...hidden].sort(), null, 2), "utf8");
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  evictExportCaches(id);
  records.delete(id);
  return true;
}

export async function reindexExport(
  id: string
): Promise<ExportSummary | null> {
  const record = records.get(id);
  if (!record) return null;
  if (record.status === "indexing") return publicRecord(record);
  evictExportCaches(id);
  record.status = "unindexed";
  record.error = null;
  return ensureIndexed(id);
}

/** Return distinct channel IDs whose indexed name is missing or equals the raw ID. */
export function getUnresolvedChannelIds(id: string): string[] {
  const record = records.get(id);
  if (!record || record.status !== "ready") return [];
  const db = openIndex(record.indexPath);
  const rows = db
    .prepare(
      `SELECT DISTINCT channel_id AS id
       FROM messages
       WHERE COALESCE(channel_id, '') <> ''
         AND (COALESCE(channel_name, '') = '' OR channel_name = channel_id)`
    )
    .all() as Array<{ id?: string }>;
  return rows.map((row) => sqlValue(row.id)).filter(Boolean);
}

/**
 * Backfill resolved channel names directly into an already-indexed SQLite DB
 * and persist them in meta.metadata without rebuilding FTS5.
 */
export function applyChannelNames(
  id: string,
  names: ReadonlyMap<string, string> | Record<string, string>
): number {
  const record = records.get(id);
  if (!record || record.status !== "ready") return 0;
  const entries = (
    names instanceof Map ? [...names.entries()] : Object.entries(names)
  )
    .map(([channelId, rawName]) => [channelId.trim(), rawName.trim()] as const)
    .filter(([channelId, name]) => channelId && name && name !== channelId);
  if (!entries.length) return 0;

  evictExportCaches(id);
  const db = new DatabaseSync(record.indexPath);
  let updated = 0;
  try {
    db.exec("BEGIN");
    const updateMessage = db.prepare(
      "UPDATE messages SET channel_name = ? WHERE channel_id = ? AND channel_name <> ?"
    );
    for (const [channelId, name] of entries) {
      const res = updateMessage.run(name, channelId, name);
      updated += Number(res.changes ?? 0);
    }

    const metaRow = db
      .prepare("SELECT value FROM meta WHERE key = 'metadata'")
      .get() as { value?: string } | undefined;
    const metadata: ExportMetadata = metaRow?.value
      ? (JSON.parse(metaRow.value) as ExportMetadata)
      : { ...(record.metadata ?? {}) };
    const byId = new Map<string, { id?: string; name?: string; status?: string }>();
    for (const ch of metadata.channels ?? []) {
      if (ch.id) byId.set(String(ch.id), { ...ch });
    }
    for (const [channelId, name] of entries) {
      const existing = byId.get(channelId);
      byId.set(channelId, existing ? { ...existing, name } : { id: channelId, name });
    }
    metadata.channels = [...byId.values()];
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('metadata', ?)").run(
      JSON.stringify(metadata)
    );
    db.exec("COMMIT");
    record.metadata = metadata;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // No active transaction.
    }
    throw err;
  } finally {
    db.close();
  }
  return updated;
}

export interface ImportTarget {
  id: string;
  directory: string;
  filePath: string;
  partPath: string;
  originalName: string;
}

export async function prepareImport(
  originalName: string
): Promise<ImportTarget> {
  await mkdir(libraryExportsDir, { recursive: true });
  const id = `import-${randomBytes(6).toString("hex")}`;
  const directory = join(libraryExportsDir, id);
  await mkdir(directory, { recursive: true });
  const name = cleanName(originalName || "export.json");
  return {
    id,
    directory,
    filePath: join(directory, "messages.json"),
    partPath: join(directory, "messages.json.part"),
    originalName: name,
  };
}

export async function finalizeImport(
  target: ImportTarget
): Promise<ExportSummary | null> {
  await writeFile(
    join(target.directory, "import.json"),
    JSON.stringify(
      {
        original_name: target.originalName,
        created_at: nowIso(),
      },
      null,
      2
    ),
    "utf8"
  );
  await refreshExports();
  return getExport(target.id);
}

export async function discardImport(target: ImportTarget): Promise<void> {
  await rm(target.directory, { recursive: true, force: true });
}

function sqlValue(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

const STOP_WORDS = new Set(
  `a about after again all also am an and any are as at be because been before being but by can could did do does doing down each even for from further get got had has have having he her here hers him his how i if in into is it its itself just know like made make many me might more most much must my no nor not now of off on once only or other our out over own said same say see she should so some such than that the their them then there these they thing things this those through to too under until up very was we well were what when where which while who why will with would you your yours youre im ive dont doesnt didnt cant wont isnt arent wasnt werent thats theres lets lol ok okay yeah yes hi hello hey thanks thank please sorry maybe actually right way us our youre weve ive whats hows today yesterday tomorrow people time good new still think want need going go went one two three`
    .split(/\s+/)
);

function wordsIn(content: string): Array<{ word: string; count: number }> {
  const cleaned = content
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<[@#][!&]?\d+>/g, " ")
    .replace(/<a?:[a-z0-9_]+:\d+>/g, " ");
  const counts = new Map<string, number>();
  for (const match of cleaned.matchAll(/[a-z0-9][a-z0-9'_-]{1,30}/g)) {
    const word = match[0].replace(/^[-_']+|[-_']+$/g, "");
    if (word.length < 2 || STOP_WORDS.has(word) || /^\d+$/.test(word)) {
      continue;
    }
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  for (const match of content.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) {
      counts.set(run, (counts.get(run) ?? 0) + 1);
    } else {
      for (let index = 0; index < run.length - 1; index += 1) {
        const word = run.slice(index, index + 2);
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 120)
    .map(([word, count]) => ({ word, count }));
}

function domainsIn(content: string): string[] {
  const domains = new Set<string>();
  for (const match of content.matchAll(/https?:\/\/([^\s/<>"')\]]+)/gi)) {
    let host = match[1].toLowerCase().replace(/^www\./, "").split(":")[0];
    host = host.replace(/[.,;!?]+$/, "");
    if (host && host.includes(".")) domains.add(host.slice(0, 120));
  }
  return [...domains];
}

function embedMediaUrl(
  embed: Record<string, unknown>,
  key: "image" | "video"
): string | null {
  const media = embed[key];
  if (!media || typeof media !== "object") return null;
  return httpUrl((media as Record<string, unknown>).url);
}

function attachmentKind(type: string): "image" | "video" | "audio" | "file" {
  if (/^image\//i.test(type)) return "image";
  if (/^video\//i.test(type)) return "video";
  if (/^audio\//i.test(type)) return "audio";
  return "file";
}

function normalizeMessage(
  message: Record<string, unknown>,
  index: number,
  metadata: ExportMetadata | null,
  channelNames: Map<string, string>
): {
  id: string;
  timestamp: string;
  authorId: string;
  authorName: string;
  authorGlobalName: string;
  authorBot: number;
  channelId: string;
  channelName: string;
  content: string;
  attachmentCount: number;
  reactionCount: number;
  replyToId: string;
  edited: number;
  hasText: number;
  hasImage: number;
  hasVideo: number;
  hasAudio: number;
  hasFile: number;
  hasCode: number;
  hasLink: number;
  hasSticker: number;
  raw: string;
  attachments: Array<{ id: string; type: string }>;
  reactions: Array<{ emoji: string; emojiId: string; count: number }>;
  links: string[];
  words: Array<{ word: string; count: number }>;
} {
  const id = sqlValue(message.id) || `row-${index}`;
  const author = (message.author ?? {}) as Record<string, unknown>;
  const channelId =
    sqlValue(message.channel_id) || sqlValue(metadata?.channel?.id);
  const inlineChannel =
    message.channel && typeof message.channel === "object"
      ? (message.channel as Record<string, unknown>)
      : null;
  const inlineChannelName =
    sqlValue(message.channel_name).trim() ||
    sqlValue(inlineChannel?.name).trim();
  if (channelId && inlineChannelName && !channelNames.has(channelId)) {
    channelNames.set(channelId, inlineChannelName);
  }
  const thread =
    message.thread && typeof message.thread === "object"
      ? (message.thread as Record<string, unknown>)
      : null;
  const threadId = sqlValue(thread?.id).trim();
  const threadName = sqlValue(thread?.name).trim();
  if (threadId && threadName && !channelNames.has(threadId)) {
    channelNames.set(threadId, threadName);
  }
  const channelName =
    channelNames.get(channelId) ||
    inlineChannelName ||
    (metadata?.channel?.id === channelId
      ? metadata.channel?.name ?? ""
      : "") ||
    channelId;
  const attachments = Array.isArray(message.attachments)
    ? (message.attachments as Array<Record<string, unknown>>)
    : [];
  const embeds = Array.isArray(message.embeds)
    ? (message.embeds as Array<Record<string, unknown>>)
    : [];
  const stickers = Array.isArray(message.sticker_items)
    ? message.sticker_items
    : [];
  const reactions = Array.isArray(message.reactions)
    ? (message.reactions as Array<Record<string, unknown>>)
    : [];
  const reference = (message.message_reference ?? {}) as Record<
    string,
    unknown
  >;
  const referenced = (message.referenced_message ?? {}) as Record<
    string,
    unknown
  >;
  const replyToId =
    sqlValue(reference.message_id) ||
    sqlValue(referenced.id);
  const content = sqlValue(message.content);
  const links = domainsIn(content);
  const attachmentKinds = attachments.map((attachment) =>
    attachmentKind(sqlValue(attachment.content_type))
  );
  const hasImage =
    attachmentKinds.includes("image") ||
    embeds.some(
      (embed) =>
        Boolean(embedMediaUrl(embed, "image")) ||
        sqlValue(embed.type).toLowerCase() === "image"
    );
  const hasVideo =
    attachmentKinds.includes("video") ||
    embeds.some(
      (embed) =>
        Boolean(embedMediaUrl(embed, "video")) ||
        ["video", "gifv"].includes(sqlValue(embed.type).toLowerCase())
    );
  const hasLink =
    links.length > 0 || embeds.some((embed) => Boolean(httpUrl(embed.url)));
  const reactionCounts = new Map<
    string,
    { emoji: string; emojiId: string; count: number }
  >();
  for (const reaction of reactions) {
    const rawEmoji = reaction.emoji;
    const emoji =
      rawEmoji && typeof rawEmoji === "object"
        ? (rawEmoji as Record<string, unknown>)
        : null;
    const name =
      (typeof rawEmoji === "string" ? sqlValue(rawEmoji) : "") ||
      sqlValue(emoji?.name) ||
      sqlValue(reaction.emoji_id) ||
      sqlValue(emoji?.id) ||
      "unknown emoji";
    const emojiId =
      sqlValue(reaction.emoji_id) ||
      sqlValue(emoji?.id) ||
      "";
    const existing = reactionCounts.get(name);
    reactionCounts.set(name, {
      emoji: name,
      emojiId,
      count: (existing?.count ?? 0) + asNumber(reaction.count),
    });
  }
  return {
    id,
    timestamp: sqlValue(message.timestamp),
    authorId: sqlValue(author.id),
    authorName: sqlValue(author.username) || sqlValue(author.id),
    authorGlobalName: sqlValue(author.global_name),
    authorBot: author.bot ? 1 : 0,
    channelId,
    channelName,
    content,
    attachmentCount: attachments.length,
    reactionCount: reactions.reduce(
      (sum, reaction) => sum + asNumber(reaction.count),
      0
    ),
    replyToId,
    edited: message.edited_timestamp ? 1 : 0,
    hasText: content.trim() ? 1 : 0,
    hasImage: hasImage ? 1 : 0,
    hasVideo: hasVideo ? 1 : 0,
    hasAudio: attachmentKinds.includes("audio") ? 1 : 0,
    hasFile: attachmentKinds.includes("file") ? 1 : 0,
    hasCode: content.includes("```") ? 1 : 0,
    hasLink: hasLink ? 1 : 0,
    hasSticker: stickers.length ? 1 : 0,
    raw: JSON.stringify(message),
    attachments: attachments.map((attachment, attachmentIndex) => ({
      id: sqlValue(attachment.id) || `attachment-${attachmentIndex}`,
      type: sqlValue(attachment.content_type) || "unknown",
    })),
    reactions: [...reactionCounts.values()],
    links,
    words: wordsIn(content),
  };
}

export interface IndexResult {
  count: number;
  metadata: ExportMetadata | null;
}

export async function buildIndex(
  sourcePath: string,
  indexPath: string,
  onProgress?: (bytes: number, indexed: number) => void
): Promise<IndexResult> {
  await mkdir(dirname(indexPath), { recursive: true });
  const tmpPath = `${indexPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await rm(tmpPath, { force: true });
  await rm(`${tmpPath}-wal`, { force: true });
  await rm(`${tmpPath}-shm`, { force: true });

  const db = new DatabaseSync(tmpPath);
  let metadata: ExportMetadata | null = null;
  const channelNames = new Map<string, string>();
  let count = 0;
  let committed = false;
  const sourceBefore = await stat(sourcePath);
  try {
    db.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE messages (
        rowid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        author_id TEXT,
        author_name TEXT,
        author_global_name TEXT,
        author_bot INTEGER NOT NULL DEFAULT 0,
        channel_id TEXT,
        channel_name TEXT,
        content TEXT NOT NULL,
        attachment_count INTEGER NOT NULL DEFAULT 0,
        reaction_count INTEGER NOT NULL DEFAULT 0,
        reply_to_id TEXT,
        edited INTEGER NOT NULL DEFAULT 0,
        has_text INTEGER NOT NULL DEFAULT 0,
        has_image INTEGER NOT NULL DEFAULT 0,
        has_video INTEGER NOT NULL DEFAULT 0,
        has_audio INTEGER NOT NULL DEFAULT 0,
        has_file INTEGER NOT NULL DEFAULT 0,
        has_code INTEGER NOT NULL DEFAULT 0,
        has_link INTEGER NOT NULL DEFAULT 0,
        has_sticker INTEGER NOT NULL DEFAULT 0,
        raw TEXT NOT NULL
      );
      CREATE TABLE attachments (
        message_id TEXT NOT NULL,
        attachment_id TEXT NOT NULL,
        content_type TEXT NOT NULL
      );
      CREATE UNIQUE INDEX attachments_unique
        ON attachments(message_id, attachment_id);
      CREATE TABLE reactions (
        message_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        emoji_id TEXT,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX reactions_unique
        ON reactions(message_id, emoji);
      CREATE TABLE links (
        message_id TEXT NOT NULL,
        domain TEXT NOT NULL
      );
      CREATE UNIQUE INDEX links_unique
        ON links(message_id, domain);
      CREATE TABLE words (
        message_id TEXT NOT NULL,
        word TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX words_unique
        ON words(message_id, word);
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='rowid',
        tokenize='unicode61'
      );
    `);
    const insertMessage = db.prepare(`
      INSERT OR REPLACE INTO messages
        (id, timestamp, author_id, author_name, author_global_name,
         author_bot, channel_id, channel_name, content, attachment_count,
         reaction_count, reply_to_id, edited, has_text, has_image, has_video,
         has_audio, has_file, has_code, has_link, has_sticker, raw)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAttachment = db.prepare(
      "INSERT OR IGNORE INTO attachments (message_id, attachment_id, content_type) VALUES (?, ?, ?)"
    );
    const insertReaction = db.prepare(
      "INSERT OR IGNORE INTO reactions (message_id, emoji, emoji_id, count) VALUES (?, ?, ?, ?)"
    );
    const insertLink = db.prepare(
      "INSERT OR IGNORE INTO links (message_id, domain) VALUES (?, ?)"
    );
    const insertWord = db.prepare(
      "INSERT OR IGNORE INTO words (message_id, word, count) VALUES (?, ?, ?)"
    );
    db.exec("BEGIN");
    await scanExportFile(sourcePath, {
      onMetadata: (value) => {
        const info = value as ExportMetadata;
        metadata = info;
        for (const channel of info.channels ?? []) {
          const name = channel.name?.trim();
          if (channel.id && name) {
            channelNames.set(String(channel.id), name);
          }
        }
        const soleChannel = info.channel;
        const soleName = soleChannel?.name?.trim();
        if (soleChannel?.id && soleName) {
          channelNames.set(String(soleChannel.id), soleName);
        }
      },
      onMessage: (message, index) => {
        const normalized = normalizeMessage(
          message,
          index,
          metadata,
          channelNames
        );
        insertMessage.run(
          normalized.id,
          normalized.timestamp,
          normalized.authorId,
          normalized.authorName,
          normalized.authorGlobalName,
          normalized.authorBot,
          normalized.channelId,
          normalized.channelName,
          normalized.content,
          normalized.attachmentCount,
          normalized.reactionCount,
          normalized.replyToId,
          normalized.edited,
          normalized.hasText,
          normalized.hasImage,
          normalized.hasVideo,
          normalized.hasAudio,
          normalized.hasFile,
          normalized.hasCode,
          normalized.hasLink,
          normalized.hasSticker,
          normalized.raw
        );
        for (const attachment of normalized.attachments) {
          insertAttachment.run(
            normalized.id,
            attachment.id,
            attachment.type
          );
        }
        for (const reaction of normalized.reactions) {
          insertReaction.run(
            normalized.id,
            reaction.emoji,
            reaction.emojiId || null,
            reaction.count
          );
        }
        for (const domain of normalized.links) {
          insertLink.run(normalized.id, domain);
        }
        for (const word of normalized.words) {
          insertWord.run(normalized.id, word.word, word.count);
        }
        count += 1;
        if (count % 2000 === 0) {
          db.exec("COMMIT");
          db.exec("BEGIN");
        }
      },
      onProgress,
    });
    db.exec("COMMIT");
    committed = true;
    db.exec(`
      CREATE INDEX messages_time ON messages(timestamp, id);
      CREATE INDEX messages_author ON messages(author_id);
      CREATE INDEX messages_channel ON messages(channel_id);
      CREATE INDEX words_word ON words(word);
    `);
    if (channelNames.size) {
      const updateChannel = db.prepare(
        "UPDATE messages SET channel_name = ? WHERE channel_id = ?"
      );
      for (const [channelId, channelName] of channelNames) {
        updateChannel.run(channelName || channelId, channelId);
      }
    }
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    const indexedMetadata = metadata as ExportMetadata | null;
    if (
      indexedMetadata?.target_user_id &&
      (!indexedMetadata.mode || indexedMetadata.mode === "author")
    ) {
      const author = readIndexedAuthorFromDb(db, indexedMetadata.target_user_id);
      if (author) {
        indexedMetadata.author = {
          id: indexedMetadata.target_user_id,
          ...author,
        };
      }
    }
    const sourceInfo = await stat(sourcePath);
    if (
      sourceInfo.size !== sourceBefore.size ||
      Math.floor(sourceInfo.mtimeMs) !== Math.floor(sourceBefore.mtimeMs)
    ) {
      throw new Error("the export file changed while it was being indexed");
    }
    const setMeta = db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"
    );
    setMeta.run("schema_version", String(INDEX_SCHEMA));
    setMeta.run("message_count", String(count));
    setMeta.run("metadata", JSON.stringify(indexedMetadata ?? {}));
    setMeta.run("source_size", String(sourceInfo.size));
    setMeta.run(
      "source_mtime_ms",
      String(Math.floor(sourceInfo.mtimeMs))
    );
    setMeta.run("indexed_at", nowIso());
    db.close();
    const cachedDb = dbPool.get(indexPath);
    if (cachedDb) {
      try {
        cachedDb.close();
      } catch {
        // Already closed.
      }
      dbPool.delete(indexPath);
    }
    try {
      await rename(tmpPath, indexPath);
    } catch {
      // Windows rename may refuse to replace an existing file.
      await rm(indexPath, { force: true });
      await rename(tmpPath, indexPath);
    }
    return { count, metadata };
  } catch (err) {
    if (!committed) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // No active transaction.
      }
    }
    try {
      db.close();
    } catch {
      // Already closed.
    }
    await rm(tmpPath, { force: true });
    await rm(`${tmpPath}-wal`, { force: true });
    await rm(`${tmpPath}-shm`, { force: true });
    throw err;
  }
}

function openIndex(indexPath: string): DatabaseSync {
  const existing = dbPool.get(indexPath);
  if (existing) {
    dbPool.delete(indexPath);
    dbPool.set(indexPath, existing);
    return existing;
  }
  const db = new DatabaseSync(indexPath, { readOnly: true });
  db.exec("PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;");
  dbPool.set(indexPath, db);
  if (dbPool.size > MAX_DB_POOL) {
    const oldestKey = dbPool.keys().next().value;
    if (oldestKey) {
      const oldest = dbPool.get(oldestKey);
      dbPool.delete(oldestKey);
      try {
        oldest?.close();
      } catch {
        // Already closed.
      }
    }
  }
  return db;
}

function lruSet<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_QUERY_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function ftsQuery(value: string): { mode: "fts" | "like"; value: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // unicode61 does not segment CJK text into useful search terms; a substring
  // scan is both simpler and more accurate for non-ASCII queries.
  if (/[^\x00-\x7F]/.test(trimmed)) {
    return { mode: "like", value: trimmed };
  }
  const terms = trimmed.match(/[\p{L}\p{N}_]+/gu);
  if (!terms || !terms.length) return { mode: "like", value: trimmed };
  return {
    mode: "fts",
    value: terms
      .map((term) => `"${term.replace(/"/g, '""')}"*`)
      .join(" AND "),
  };
}

interface SqlFilter {
  from: string;
  where: string;
  params: Array<string | number>;
}

const CONTENT_CLAUSES: Record<MessageContentKind, string> = {
  text: "m.has_text = 1",
  media: "(m.has_image = 1 OR m.has_video = 1)",
  images: "m.has_image = 1",
  videos: "m.has_video = 1",
  audio: "m.has_audio = 1",
  files: "m.has_file = 1",
  code: "m.has_code = 1",
  links: "m.has_link = 1",
  stickers: "m.has_sticker = 1",
};

export const CONTENT_KINDS = Object.keys(CONTENT_CLAUSES) as MessageContentKind[];

function buildFilter(
  filters: ExportFilters,
  includeSearch = true
): SqlFilter {
  let from = "messages m";
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (includeSearch) {
    const search = ftsQuery(filters.q ?? "");
    if (search?.mode === "fts") {
      from += " JOIN messages_fts f ON f.rowid = m.rowid";
      clauses.push("messages_fts MATCH ?");
      params.push(search.value);
    } else if (search?.mode === "like") {
      clauses.push("m.content LIKE ? ESCAPE '\\'");
      params.push(`%${likeEscape(search.value)}%`);
    }
  }
  if (filters.author) {
    clauses.push("m.author_id = ?");
    params.push(filters.author);
  }
  if (filters.channel) {
    clauses.push("m.channel_id = ?");
    params.push(filters.channel);
  }
  if (filters.from) {
    clauses.push("m.timestamp >= ?");
    params.push(normalizeDateBound(filters.from, "start"));
  }
  if (filters.to) {
    clauses.push("m.timestamp <= ?");
    params.push(normalizeDateBound(filters.to, "end"));
  }
  if (filters.weekday !== undefined) {
    clauses.push("CAST(strftime('%w', m.timestamp, 'localtime') AS INTEGER) = ?");
    params.push(filters.weekday);
  }
  if (filters.hour !== undefined) {
    clauses.push("CAST(strftime('%H', m.timestamp, 'localtime') AS INTEGER) = ?");
    params.push(filters.hour);
  }
  if (filters.content && CONTENT_CLAUSES[filters.content]) {
    clauses.push(CONTENT_CLAUSES[filters.content]);
  }
  return {
    from,
    where: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function hasFilters(filters: ExportFilters): boolean {
  return Boolean(
    filters.q?.trim() ||
      filters.author ||
      filters.channel ||
      filters.from ||
      filters.to ||
      filters.weekday !== undefined ||
      filters.hour !== undefined ||
      filters.content
  );
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? value
      : null;
  } catch {
    return null;
  }
}

function embedText(value: unknown, max = 400): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : null;
}

function parseEmbedSummary(value: unknown): MessageEmbedSummary[] {
  if (typeof value !== "string" || !value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const embeds: MessageEmbedSummary[] = [];
  for (const entry of parsed.slice(0, 3)) {
    if (!entry || typeof entry !== "object") continue;
    const embed = entry as Record<string, unknown>;
    const thumbnail =
      embed.thumbnail && typeof embed.thumbnail === "object"
        ? (embed.thumbnail as Record<string, unknown>)
        : null;
    const image =
      embed.image && typeof embed.image === "object"
        ? (embed.image as Record<string, unknown>)
        : null;
    const provider =
      embed.provider && typeof embed.provider === "object"
        ? (embed.provider as Record<string, unknown>)
        : null;
    const author =
      embed.author && typeof embed.author === "object"
        ? (embed.author as Record<string, unknown>)
        : null;
    const video =
      embed.video && typeof embed.video === "object"
        ? (embed.video as Record<string, unknown>)
        : null;
    const summary: MessageEmbedSummary = {
      type: embedText(embed.type, 40),
      title: embedText(embed.title, 300),
      description: embedText(embed.description, 500),
      url: httpUrl(embed.url),
      provider: embedText(provider?.name, 80),
      author: embedText(author?.name, 120),
      thumbnail_url: httpUrl(thumbnail?.url),
      image_url: httpUrl(image?.url),
      video_url: httpUrl(video?.url),
    };
    if (
      summary.title ||
      summary.description ||
      summary.thumbnail_url ||
      summary.image_url ||
      summary.url
    ) {
      embeds.push(summary);
    }
  }
  return embeds;
}

function parseMentions(value: unknown): MessageMentionSummary[] {
  if (typeof value !== "string" || !value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const mentions: MessageMentionSummary[] = [];
  for (const entry of parsed.slice(0, 50)) {
    if (!entry || typeof entry !== "object") continue;
    const user = entry as Record<string, unknown>;
    const id = typeof user.id === "string" ? user.id : null;
    if (!id) continue;
    const name =
      embedText(user.global_name, 120) ??
      embedText(user.username, 120) ??
      embedText(user.display_name, 120) ??
      id;
    mentions.push({
      id,
      name,
      avatar_url: httpUrl(user.avatar_url),
    });
  }
  return mentions;
}

function parseStickers(value: unknown): MessageStickerSummary[] {
  if (typeof value !== "string" || !value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const stickers: MessageStickerSummary[] = [];
  for (const entry of parsed.slice(0, 10)) {
    if (!entry || typeof entry !== "object") continue;
    const sticker = entry as Record<string, unknown>;
    const id = typeof sticker.id === "string" ? sticker.id : null;
    if (!id) continue;
    stickers.push({
      id,
      name: embedText(sticker.name, 120),
      format_type:
        typeof sticker.format_type === "number"
          ? sticker.format_type
          : null,
    });
  }
  return stickers;
}

export function queryMessages(
  id: string,
  filters: ExportFilters,
  offset: number,
  limit: number,
  order: "asc" | "desc"
): MessagePage | null {  const record = records.get(id);
  if (!record || record.status !== "ready") return null;
  const db = openIndex(record.indexPath);
  const filter = buildFilter(filters);
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS total FROM ${filter.from}${filter.where}`
      )
      .get(...filter.params) as { total?: number } | undefined;
    const total = asNumber(totalRow?.total);
    const direction = order === "asc" ? "ASC" : "DESC";
    const rows = db
      .prepare(
        `SELECT m.id, m.timestamp, m.author_id, m.author_name,
                m.author_global_name, m.author_bot, m.channel_id,
                m.channel_name, substr(m.content, 1, 1200) AS content,
                length(m.content) AS content_length,
                m.attachment_count, m.reaction_count, m.reply_to_id,
                m.edited, json_extract(m.raw, '$.embeds') AS embeds_json,
                json_extract(m.raw, '$.sticker_items') AS stickers_json,
                json_extract(m.raw, '$.author.avatar_url') AS author_avatar_url,
                json_extract(m.raw, '$.mentions') AS mentions_json
         FROM ${filter.from}${filter.where}
         ORDER BY m.timestamp ${direction}, m.id ${direction}
         LIMIT ? OFFSET ?`
      )
      .all(...filter.params, limit, offset) as Array<Record<string, unknown>>;
    const reactionsByMessage = new Map<
      string,
      Array<{ emoji: string; emoji_id: string | null; count: number }>
    >();
    const ids = rows.map((row) => sqlValue(row.id)).filter(Boolean);
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(", ");
      const reactionRows = db
        .prepare(
          `SELECT message_id, emoji, emoji_id, count FROM reactions
           WHERE message_id IN (${placeholders})
           ORDER BY count DESC, emoji ASC`
        )
        .all(...ids) as Array<Record<string, unknown>>;
      for (const reaction of reactionRows) {
        const messageId = sqlValue(reaction.message_id);
        if (!messageId) continue;
        const list = reactionsByMessage.get(messageId) ?? [];
        list.push({
          emoji: sqlValue(reaction.emoji) || "?",
          emoji_id: sqlValue(reaction.emoji_id) || null,
          count: asNumber(reaction.count),
        });
        reactionsByMessage.set(messageId, list);
      }
    }
    return {
      messages: rows.map((row) => ({
        id: sqlValue(row.id),
        timestamp: sqlValue(row.timestamp),
        author_id: sqlValue(row.author_id) || null,
        author_name: sqlValue(row.author_name) || null,
        author_global_name: sqlValue(row.author_global_name) || null,
        author_avatar_url: httpUrl(row.author_avatar_url),
        author_bot: Boolean(row.author_bot),
        channel_id: sqlValue(row.channel_id) || null,
        channel_name: sqlValue(row.channel_name) || null,
        content: sqlValue(row.content),
        content_length: asNumber(row.content_length),
        attachment_count: asNumber(row.attachment_count),
        reaction_count: asNumber(row.reaction_count),
        reactions: reactionsByMessage.get(sqlValue(row.id)) ?? [],
        embeds: parseEmbedSummary(row.embeds_json),
        stickers: parseStickers(row.stickers_json),
        mentions: parseMentions(row.mentions_json),
        reply_to_id: sqlValue(row.reply_to_id) || null,
        edited: Boolean(row.edited),
      })),
      total,
      offset,
      limit,
      has_more: offset + rows.length < total,
    };
}

export function queryMessage(
  id: string,
  messageId: string
): Record<string, unknown> | null {
  const record = records.get(id);
  if (!record || record.status !== "ready") return null;
  const db = openIndex(record.indexPath);
  try {
    const row = db
      .prepare("SELECT raw FROM messages WHERE id = ?")
      .get(messageId) as { raw?: string } | undefined;
    if (!row?.raw) return null;
    return JSON.parse(row.raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function facetQuery(
  db: DatabaseSync,
  column: "author" | "channel",
  from: string,
  where: string,
  params: Array<string | number>
): FacetValue[] {
  const idColumn = column === "author" ? "author_id" : "channel_id";
  const nameColumn = column === "author" ? "author_name" : "channel_name";
  const rows = db
    .prepare(
      `SELECT ${idColumn} AS id, ${nameColumn} AS name, COUNT(*) AS count
       FROM ${from}${where}
       GROUP BY ${idColumn}
       ORDER BY count DESC, ${nameColumn} ASC
       LIMIT 100`
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows
    .map((row) => ({
      id: sqlValue(row.id),
      name: sqlValue(row.name) || sqlValue(row.id),
      count: asNumber(row.count),
    }))
    .filter((row) => row.id);
}

export function queryFacets(id: string): ExportFacets | null {
  const record = records.get(id);
  if (!record || record.status !== "ready") return null;
  const cacheKey = `${id}:${record.modified_at}`;
  const cached = facetsCache.get(cacheKey);
  if (cached) {
    lruSet(facetsCache, cacheKey, cached);
    return cached;
  }
  const db = openIndex(record.indexPath);
  const filter = buildFilter({}, false);
  const summary = db
    .prepare(
      `SELECT MIN(m.timestamp) AS first,
              MAX(m.timestamp) AS last,
              SUM(m.has_text) AS text,
              SUM(CASE WHEN m.has_image = 1 OR m.has_video = 1 THEN 1 ELSE 0 END) AS media,
              SUM(m.has_image) AS images,
              SUM(m.has_video) AS videos,
              SUM(m.has_audio) AS audio,
              SUM(m.has_file) AS files,
              SUM(m.has_code) AS code,
              SUM(m.has_link) AS links,
              SUM(m.has_sticker) AS stickers
       FROM ${filter.from}${filter.where}`
    )
    .get(...filter.params) as Record<string, unknown> | undefined;
  const result: ExportFacets = {
    authors: facetQuery(db, "author", filter.from, filter.where, filter.params),
    channels: facetQuery(
      db,
      "channel",
      filter.from,
      filter.where,
      filter.params
    ),
    content: CONTENT_KINDS.map((kind) => ({
      id: kind,
      count: asNumber(summary?.[kind]),
    })),
    first_timestamp: (summary?.first as string | undefined) ?? null,
    last_timestamp: (summary?.last as string | undefined) ?? null,
  };
  lruSet(facetsCache, cacheKey, result);
  return result;
}

export function queryStats(
  id: string,
  filters: ExportFilters
): ExportStats | null {
  const record = records.get(id);
  if (!record || record.status !== "ready") return null;
  const tz = hostTimezoneInfo();
  const cacheKey = `${id}:${record.modified_at}:${tz.timezone}:${tz.timezone_label}:${JSON.stringify(filters)}`;
  const cached = statsCache.get(cacheKey);
  if (cached) {
    lruSet(statsCache, cacheKey, cached);
    return cached;
  }
  const db = openIndex(record.indexPath);
  const filter = buildFilter(filters);
  const ftsJoin = filter.from.includes("JOIN")
    ? " JOIN messages_fts f ON f.rowid = m.rowid"
    : "";
  const summary = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COUNT(DISTINCT m.author_id) AS authors,
              COUNT(DISTINCT m.channel_id) AS channels,
              MIN(m.timestamp) AS first,
              MAX(m.timestamp) AS last,
              SUM(m.attachment_count) AS attachments,
              SUM(CASE WHEN m.attachment_count > 0 THEN 1 ELSE 0 END) AS attachment_messages,
              SUM(m.reaction_count) AS reactions,
              SUM(m.edited) AS edited,
              SUM(CASE WHEN m.reply_to_id <> '' THEN 1 ELSE 0 END) AS replies,
              AVG(length(m.content)) AS average_length,
              SUM(CASE WHEN length(m.content) <= 50 THEN 1 ELSE 0 END) AS b_1_50,
              SUM(CASE WHEN length(m.content) > 50 AND length(m.content) <= 140 THEN 1 ELSE 0 END) AS b_51_140,
              SUM(CASE WHEN length(m.content) > 140 AND length(m.content) <= 280 THEN 1 ELSE 0 END) AS b_141_280,
              SUM(CASE WHEN length(m.content) > 280 AND length(m.content) <= 1000 THEN 1 ELSE 0 END) AS b_281_1000,
              SUM(CASE WHEN length(m.content) > 1000 THEN 1 ELSE 0 END) AS b_1001_plus
       FROM ${filter.from}${filter.where}`
    )
    .get(...filter.params) as Record<string, unknown> | undefined;
    const total = asNumber(summary?.total);
    const activity = db
      .prepare(
        `SELECT date(m.timestamp, 'localtime') AS day, COUNT(*) AS count
         FROM ${filter.from}${filter.where}
         GROUP BY day
         ORDER BY day ASC`
      )
      .all(...filter.params) as Array<Record<string, unknown>>;
    const clock = db
      .prepare(
        `SELECT CAST(strftime('%w', m.timestamp, 'localtime') AS INTEGER) AS weekday,
                CAST(strftime('%H', m.timestamp, 'localtime') AS INTEGER) AS hour,
                COUNT(*) AS count
         FROM ${filter.from}${filter.where}
         GROUP BY weekday, hour
         ORDER BY weekday, hour`
      )
      .all(...filter.params) as Array<Record<string, unknown>>;
    const activeDays = activity.filter((row) => row.day).length;
    const activityRows = activity
      .filter((row) => row.day)
      .map((row) => ({
        day: sqlValue(row.day),
        count: asNumber(row.count),
      }));
    const clockRows = clock
      .filter(
        (row) =>
          Number.isInteger(row.weekday) && Number.isInteger(row.hour)
      )
      .map((row) => ({
        weekday: asNumber(row.weekday),
        hour: asNumber(row.hour),
        count: asNumber(row.count),
      }));

    const tableQuery = (
      table: string,
      alias: string,
      columns: string,
      groupBy: string,
      order: string,
      limit: number
    ) =>
      db
        .prepare(
          `SELECT ${columns}
           FROM ${table}
           JOIN messages m ON m.id = ${alias}.message_id${ftsJoin}${filter.where}
           GROUP BY ${groupBy}
           ORDER BY ${order}
           LIMIT ?`
        )
        .all(...filter.params, limit) as Array<Record<string, unknown>>;

    const attachmentTypes = tableQuery(
      "attachments a",
      "a",
      "a.content_type AS type, COUNT(*) AS count",
      "a.content_type",
      "count DESC, a.content_type ASC",
      12
    );
    const topReactions = tableQuery(
      "reactions r",
      "r",
      "r.emoji AS emoji, r.emoji_id AS emoji_id, SUM(r.count) AS count",
      "r.emoji, r.emoji_id",
      "count DESC, r.emoji ASC",
      12
    );
    const topDomains = tableQuery(
      "links l",
      "l",
      "l.domain AS domain, COUNT(*) AS count",
      "l.domain",
      "count DESC, l.domain ASC",
      10
    );
    const topWords = tableQuery(
      "words w",
      "w",
      "w.word AS word, SUM(w.count) AS count",
      "w.word",
      "count DESC, w.word ASC",
      40
    );

    const linkMessages = db
      .prepare(
        `SELECT COUNT(DISTINCT l.message_id) AS count
         FROM links l JOIN messages m ON m.id = l.message_id${ftsJoin}${filter.where}`
      )
      .get(...filter.params) as { count?: number } | undefined;

    const medianOffset = Math.floor(total / 2);
    const median =
      total > 0
        ? (db
            .prepare(
              `SELECT length(m.content) AS len
               FROM ${filter.from}${filter.where}
               ORDER BY len ASC
               LIMIT 1 OFFSET ?`
            )
            .get(...filter.params, medianOffset) as
            | { len?: number }
            | undefined)
        : undefined;

    const messageShape =
      "m.id AS id, m.timestamp AS timestamp, m.author_name AS author_name, substr(m.content, 1, 220) AS content, length(m.content) AS length";
    const firstMessage = db
      .prepare(
        `SELECT ${messageShape}
         FROM ${filter.from}${filter.where}
         ORDER BY m.timestamp ASC, m.id ASC
         LIMIT 1`
      )
      .get(...filter.params) as Record<string, unknown> | undefined;
    const lastMessage = db
      .prepare(
        `SELECT ${messageShape}
         FROM ${filter.from}${filter.where}
         ORDER BY m.timestamp DESC, m.id DESC
         LIMIT 1`
      )
      .get(...filter.params) as Record<string, unknown> | undefined;
    const longestMessage = db
      .prepare(
        `SELECT ${messageShape}
         FROM ${filter.from}${filter.where}
         ORDER BY length(m.content) DESC, m.timestamp DESC
         LIMIT 1`
      )
      .get(...filter.params) as Record<string, unknown> | undefined;

    const gap = db
      .prepare(
        `SELECT timestamp, previous,
                (julianday(timestamp) - julianday(previous)) * 86400.0 AS seconds
         FROM (
           SELECT m.timestamp,
                  LAG(m.timestamp) OVER (ORDER BY m.timestamp, m.id) AS previous
           FROM ${filter.from}${filter.where}
         )
         WHERE previous IS NOT NULL
         ORDER BY seconds DESC, timestamp ASC
         LIMIT 1`
      )
      .get(...filter.params) as
      | { timestamp?: string; previous?: string; seconds?: number }
      | undefined;

    const lengthBuckets = [
      { label: "1-50", count: asNumber(summary?.b_1_50) },
      { label: "51-140", count: asNumber(summary?.b_51_140) },
      { label: "141-280", count: asNumber(summary?.b_141_280) },
      { label: "281-1000", count: asNumber(summary?.b_281_1000) },
      { label: "1001+", count: asNumber(summary?.b_1001_plus) },
    ];

    const busiestDay = activityRows.reduce<{ day: string; count: number } | null>(
      (best, row) => (!best || row.count > best.count ? row : best),
      null
    );
    const busiestHour = clockRows.reduce<{
      weekday: number;
      hour: number;
      count: number;
    } | null>(
      (best, row) => (!best || row.count > best.count ? row : best),
      null
    );
    let longestStreak = 0;
    let currentStreak = 0;
    let previousDay = 0;
    for (const row of activityRows) {
      const day = Date.parse(`${row.day}T00:00:00Z`);
      if (!Number.isFinite(day)) continue;
      currentStreak =
        previousDay && day - previousDay === 86_400_000 ? currentStreak + 1 : 1;
      previousDay = day;
      if (currentStreak > longestStreak) longestStreak = currentStreak;
    }
    const nightMessages = clockRows
      .filter((row) => row.hour >= 0 && row.hour < 6)
      .reduce((sum, row) => sum + row.count, 0);

  const result: ExportStats = {
    scope: hasFilters(filters) ? "filtered" : "all",
    timezone: tz.timezone,
    timezone_label: tz.timezone_label,
    total,
    authors: asNumber(summary?.authors),
    channels: asNumber(summary?.channels),
    first_timestamp: (summary?.first as string | undefined) ?? null,
    last_timestamp: (summary?.last as string | undefined) ?? null,
    active_days: activeDays,
    attachments: asNumber(summary?.attachments),
    reactions: asNumber(summary?.reactions),
    edited: asNumber(summary?.edited),
    replies: asNumber(summary?.replies),
    average_length: round1(asNumber(summary?.average_length)),
    median_length: asNumber(median?.len),
    messages_per_active_day: activeDays
      ? round1(total / activeDays)
      : 0,
    night_share: total ? nightMessages / total : 0,
    reply_rate: total ? asNumber(summary?.replies) / total : 0,
    edit_rate: total ? asNumber(summary?.edited) / total : 0,
    attachment_rate: total
      ? asNumber(summary?.attachment_messages) / total
      : 0,
    link_rate: total ? asNumber(linkMessages?.count) / total : 0,
    longest_streak_days: longestStreak,
    busiest_day: busiestDay,
    busiest_hour: busiestHour,
    longest_gap:
      gap?.timestamp && gap.previous
        ? {
            seconds: round1(asNumber(gap.seconds)),
            from: gap.previous,
            to: gap.timestamp,
          }
        : null,
    longest_message:
      longestMessage && sqlValue(longestMessage.id)
        ? {
            id: sqlValue(longestMessage.id),
            author_name:
              sqlValue(longestMessage.author_name) || "unknown",
            length: asNumber(longestMessage.length),
            content: sqlValue(longestMessage.content),
          }
        : null,
    first_message:
      firstMessage && sqlValue(firstMessage.id)
        ? {
            id: sqlValue(firstMessage.id),
            timestamp: sqlValue(firstMessage.timestamp),
            author_name: sqlValue(firstMessage.author_name) || "unknown",
            content: sqlValue(firstMessage.content),
          }
        : null,
    last_message:
      lastMessage && sqlValue(lastMessage.id)
        ? {
            id: sqlValue(lastMessage.id),
            timestamp: sqlValue(lastMessage.timestamp),
            author_name: sqlValue(lastMessage.author_name) || "unknown",
            content: sqlValue(lastMessage.content),
          }
        : null,
    activity: activityRows,
    clock: clockRows,
    top_authors: facetQuery(
      db,
      "author",
      filter.from,
      filter.where,
      filter.params
    ).slice(0, 10),
    top_channels: facetQuery(
      db,
      "channel",
      filter.from,
      filter.where,
      filter.params
    ).slice(0, 10),
    attachment_types: attachmentTypes.map((row) => ({
      type: sqlValue(row.type) || "unknown",
      count: asNumber(row.count),
    })),
    top_reactions: topReactions.map((row) => ({
      emoji: sqlValue(row.emoji) || "unknown",
      emoji_id: sqlValue(row.emoji_id) || null,
      count: asNumber(row.count),
    })),
    top_domains: topDomains.map((row) => ({
      domain: sqlValue(row.domain) || "unknown",
      count: asNumber(row.count),
    })),
    top_words: topWords.map((row) => ({
      word: sqlValue(row.word) || "unknown",
      count: asNumber(row.count),
    })),
    length_buckets: lengthBuckets,
  };
  lruSet(statsCache, cacheKey, result);
  return result;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export interface CheckpointOptions {
  year?: number;
  author?: string;
}

interface AuthorProfile {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

function lookupAuthorProfile(
  db: DatabaseSync,
  authorId: string
): AuthorProfile | null {
  if (!authorId) return null;
  const row = db
    .prepare(
      `SELECT author_name,
              author_global_name,
              json_extract(raw, '$.author.avatar_url') AS avatar_url
       FROM messages
       WHERE author_id = ?
       ORDER BY timestamp DESC, id DESC
       LIMIT 1`
    )
    .get(authorId) as
    | {
        author_name?: string | null;
        author_global_name?: string | null;
        avatar_url?: string | null;
      }
    | undefined;
  if (!row) return null;
  const username = sqlValue(row.author_name) || authorId;
  const displayName = sqlValue(row.author_global_name) || username;
  return {
    id: authorId,
    username,
    display_name: displayName,
    avatar_url: httpUrl(row.avatar_url),
  };
}

const MAX_RELATION_NODES = 12;
const MAX_RELATION_EDGES = 36;

function countAuthorMessages(
  db: DatabaseSync,
  authorId: string,
  scopeFilter: SqlFilter
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM ${scopeFilter.from}
       ${scopeFilter.where ? `${scopeFilter.where} AND` : "WHERE"} m.author_id = ?`
    )
    .get(...scopeFilter.params, authorId) as { count?: number } | undefined;
  return asNumber(row?.count);
}

function countAuthorsMessagesBatch(
  db: DatabaseSync,
  authorIds: string[],
  scopeFilter: SqlFilter
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!authorIds.length) return counts;
  const placeholders = authorIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT m.author_id AS id, COUNT(*) AS count
       FROM ${scopeFilter.from}
       ${scopeFilter.where ? `${scopeFilter.where} AND` : "WHERE"} m.author_id IN (${placeholders})
       GROUP BY m.author_id`
    )
    .all(...scopeFilter.params, ...authorIds) as Array<{
    id?: string;
    count?: number;
  }>;
  for (const row of rows) {
    const id = sqlValue(row.id);
    if (id) counts.set(id, asNumber(row.count));
  }
  return counts;
}

function buildCheckpointAuthor(
  db: DatabaseSync,
  authorId: string,
  count: number,
  denominator: number
): CheckpointAuthor {
  const profile = lookupAuthorProfile(db, authorId);
  return {
    id: authorId,
    username: profile?.username ?? authorId,
    display_name: profile?.display_name ?? authorId,
    avatar_url: profile?.avatar_url ?? null,
    count,
    share: denominator > 0 ? count / denominator : 0,
  };
}

function buildMonthlySeries(
  activity: Array<{ day: string; count: number }>,
  year: number | null,
  total: number
): CheckpointMonthlyPoint[] {
  if (total === 0) return [];
  const counts = new Map<string, number>();
  for (const row of activity) {
    if (row.day.length < 7) continue;
    const month = row.day.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    counts.set(month, (counts.get(month) ?? 0) + row.count);
  }
  if (year !== null) {
    const series: CheckpointMonthlyPoint[] = [];
    for (let month = 1; month <= 12; month += 1) {
      const key = `${year}-${String(month).padStart(2, "0")}`;
      series.push({ month: key, count: counts.get(key) ?? 0 });
    }
    return series;
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, count]) => ({ month, count }));
}

function toHighlightMessage(
  row: Record<string, unknown> | undefined
): CheckpointHighlightMessage | null {
  if (!row) return null;
  const id = sqlValue(row.id);
  if (!id) return null;
  const displayName =
    sqlValue(row.author_global_name) ||
    sqlValue(row.author_name) ||
    sqlValue(row.author_id) ||
    "unknown";
  return {
    id,
    timestamp: sqlValue(row.timestamp),
    author_id: sqlValue(row.author_id) || null,
    author_name: displayName,
    length: asNumber(row.length),
    content: sqlValue(row.content),
  };
}

function classifyCheckpointArchetype(
  stats: ExportStats,
  codeRate: number,
  topAuthorShare: number
): CheckpointArchetype | null {
  if (stats.total <= 0) return null;

  if (stats.night_share >= 0.25) {
    return {
      id: "night-owl",
      title: "Night Owl",
      icon: "Moon",
      evidence: `${Math.round(stats.night_share * 100)}% posted between 00:00–06:00 ${stats.timezone_label}`,
      metric_key: "night_share",
      metric_value: stats.night_share,
    };
  }
  if (codeRate >= 0.08) {
    return {
      id: "code-crafter",
      title: "Code Crafter",
      icon: "Code2",
      evidence: `${Math.round(codeRate * 100)}% of messages include code blocks`,
      metric_key: "code_rate",
      metric_value: codeRate,
    };
  }
  if (stats.link_rate >= 0.2) {
    return {
      id: "link-curator",
      title: "Link Curator",
      icon: "Link2",
      evidence: `${Math.round(stats.link_rate * 100)}% of messages share links`,
      metric_key: "link_rate",
      metric_value: stats.link_rate,
    };
  }
  if (stats.attachment_rate >= 0.25) {
    return {
      id: "media-vault",
      title: "Media Vault",
      icon: "Image",
      evidence: `${Math.round(stats.attachment_rate * 100)}% of messages include attachments`,
      metric_key: "attachment_rate",
      metric_value: stats.attachment_rate,
    };
  }
  if (stats.reply_rate >= 0.3) {
    return {
      id: "thread-starter",
      title: "Thread Starter",
      icon: "Reply",
      evidence: `${Math.round(stats.reply_rate * 100)}% of messages are direct replies`,
      metric_key: "reply_rate",
      metric_value: stats.reply_rate,
    };
  }
  if (stats.average_length >= 160) {
    return {
      id: "essayist",
      title: "Essayist",
      icon: "FileText",
      evidence: `Average message runs ${Math.round(stats.average_length)} characters`,
      metric_key: "average_length",
      metric_value: stats.average_length,
    };
  }
  if (stats.authors >= 5 && topAuthorShare <= 0.5) {
    return {
      id: "town-square",
      title: "Town Square",
      icon: "MessagesSquare",
      evidence: `${stats.authors} voices sharing the floor`,
      metric_key: "authors",
      metric_value: stats.authors,
    };
  }
  return {
    id: "steady-signal",
    title: "Steady Signal",
    icon: "Activity",
    evidence: `${stats.messages_per_active_day.toFixed(1)} messages per active day across ${stats.active_days} ${stats.active_days === 1 ? "day" : "days"}`,
    metric_key: "messages_per_active_day",
    metric_value: stats.messages_per_active_day,
  };
}

export function queryCheckpoint(
  id: string,
  options: CheckpointOptions = {}
): CheckpointData | null {
  const record = records.get(id);
  if (!record || record.status !== "ready") return null;

  const year =
    typeof options.year === "number" &&
    Number.isInteger(options.year) &&
    options.year >= 1000 &&
    options.year <= 9999
      ? options.year
      : null;
  const author = options.author?.trim() || null;

  const tz = hostTimezoneInfo();
  const cacheKey = `${id}:${record.modified_at}:${tz.timezone}:${tz.timezone_label}:${year ?? "all"}:${author ?? "all"}`;
  const cached = checkpointCache.get(cacheKey);
  if (cached) {
    lruSet(checkpointCache, cacheKey, cached);
    return cached;
  }

  const yearFilters: ExportFilters =
    year !== null
      ? {
          from: localBoundaryToUtc(new Date(year, 0, 1, 0, 0, 0, 0), "start"),
          to: localBoundaryToUtc(
            new Date(year, 11, 31, 23, 59, 59, 999),
            "end"
          ),
        }
      : {};
  const filters: ExportFilters = author
    ? { ...yearFilters, author }
    : yearFilters;

  const stats = queryStats(id, filters);
  if (!stats) return null;

  const db = openIndex(record.indexPath);
  const yearSqlFilter = buildFilter(yearFilters, false);
  const filter = buildFilter(filters, false);

  // 1. Available calendar years across the full archive (unfiltered).
  const yearRows = db
    .prepare(
      `SELECT DISTINCT strftime('%Y', timestamp, 'localtime') AS year
       FROM messages
       WHERE strftime('%Y', timestamp, 'localtime') GLOB '[0-9][0-9][0-9][0-9]'
       ORDER BY year DESC`
    )
    .all() as Array<{ year?: string }>;
  const availableYears = yearRows
    .map((row) => Number.parseInt(sqlValue(row.year), 10))
    .filter((value) => Number.isInteger(value));

  // 2. Code and media ratios for the filtered scope.
  const ratioRow = db
    .prepare(
      `SELECT SUM(m.has_code) AS code_messages,
              SUM(CASE WHEN m.has_image = 1 OR m.has_video = 1 THEN 1 ELSE 0 END) AS media_messages
       FROM ${filter.from}${filter.where}`
    )
    .get(...filter.params) as
    | { code_messages?: number; media_messages?: number }
    | undefined;
  const codeMessages = asNumber(ratioRow?.code_messages);
  const mediaMessages = asNumber(ratioRow?.media_messages);
  const codeRate = stats.total > 0 ? codeMessages / stats.total : 0;
  const mediaRate = stats.total > 0 ? mediaMessages / stats.total : 0;

  // 3. Top 5 authors with display names and avatar URLs (via index lookups).
  const topAuthorRows = db
    .prepare(
      `SELECT m.author_id AS id,
              COUNT(*) AS count
       FROM ${filter.from}
       ${filter.where ? `${filter.where} AND` : "WHERE"} COALESCE(m.author_id, '') <> ''
       GROUP BY m.author_id
       ORDER BY count DESC, m.author_id ASC
       LIMIT 5`
    )
    .all(...filter.params) as Array<{ id?: string; count?: number }>;
  const topAuthorsRich: CheckpointAuthor[] = topAuthorRows
    .map((row) => ({
      id: sqlValue(row.id),
      count: asNumber(row.count),
    }))
    .filter((row) => row.id)
    .map((row) => buildCheckpointAuthor(db, row.id, row.count, stats.total));

  // 4. Scope total, focus author rank & share when author-focused.
  let scopeTotal = stats.total;
  let authorShare: number | null = null;
  let focusAuthor: CheckpointFocusAuthor | null = null;
  if (author) {
    const scopeRow = db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM ${yearSqlFilter.from}${yearSqlFilter.where}`
      )
      .get(...yearSqlFilter.params) as { total?: number } | undefined;
    scopeTotal = asNumber(scopeRow?.total);
    authorShare = scopeTotal > 0 ? stats.total / scopeTotal : 0;

    const profile = lookupAuthorProfile(db, author);
    if (profile || stats.total > 0) {
      let rank: number | null = null;
      if (stats.total > 0) {
        const rankRow = db
          .prepare(
            `SELECT COUNT(*) AS ahead
             FROM (
               SELECT m.author_id, COUNT(*) AS cnt
               FROM ${yearSqlFilter.from}
               ${yearSqlFilter.where ? `${yearSqlFilter.where} AND` : "WHERE"} COALESCE(m.author_id, '') <> ''
               GROUP BY m.author_id
               HAVING cnt > ? OR (cnt = ? AND m.author_id < ?)
             )`
          )
          .get(...yearSqlFilter.params, stats.total, stats.total, author) as
          | { ahead?: number }
          | undefined;
        rank = asNumber(rankRow?.ahead) + 1;
      }
      focusAuthor = {
        id: author,
        username: profile?.username ?? author,
        display_name: profile?.display_name ?? author,
        avatar_url: profile?.avatar_url ?? null,
        count: stats.total,
        share: authorShare,
        rank,
      };
    }
  }

  // 5. Top reply pair ("duo") / focused author's "sidekick" + bounded relation graph
  //    computed from a single reply-join pass.
  let topSidekick: CheckpointSidekick | null = null;
  const relationScope = author ? yearSqlFilter : filter;
  const profileMemo = new Map<string, ReturnType<typeof lookupAuthorProfile>>();
  const getProfile = (authorId: string) => {
    if (!profileMemo.has(authorId)) {
      profileMemo.set(authorId, lookupAuthorProfile(db, authorId));
    }
    return profileMemo.get(authorId) ?? null;
  };
  const toAuthor = (authorId: string, msgCount: number, totalBase: number): CheckpointAuthor => {
    const profile = getProfile(authorId);
    const username = profile?.username || authorId;
    const displayName = profile?.display_name || username;
    return {
      id: authorId,
      username,
      display_name: displayName,
      avatar_url: profile?.avatar_url ?? null,
      count: msgCount,
      share: totalBase > 0 ? msgCount / totalBase : 0,
    };
  };

  let relationNodes: CheckpointRelationNode[] = [];
  let relationEdges: CheckpointRelationEdge[] = [];
  let totalRepliesInGraph = 0;

  if (author) {
    const rawEdges = db
      .prepare(
        `SELECT m.author_id AS source, t.author_id AS target, COUNT(*) AS count
         FROM ${yearSqlFilter.from}
         JOIN messages t ON t.id = m.reply_to_id
         ${yearSqlFilter.where ? `${yearSqlFilter.where} AND` : "WHERE"}
           COALESCE(m.reply_to_id, '') <> ''
           AND COALESCE(m.author_id, '') <> ''
           AND COALESCE(t.author_id, '') <> ''
           AND m.author_id <> t.author_id
           AND (m.author_id = ? OR t.author_id = ?)
         GROUP BY m.author_id, t.author_id
         ORDER BY count DESC, source ASC, target ASC
         LIMIT 240`
      )
      .all(...yearSqlFilter.params, author, author) as Array<{
      source?: string;
      target?: string;
      count?: number;
    }>;

    const partnerStats = new Map<string, { sent: number; received: number; total: number }>();
    const directEdges: CheckpointRelationEdge[] = [];
    for (const row of rawEdges) {
      const source = sqlValue(row.source);
      const target = sqlValue(row.target);
      const count = asNumber(row.count);
      if (!source || !target || count <= 0) continue;
      directEdges.push({ source, target, count });
      const partnerId = source === author ? target : source;
      const entry = partnerStats.get(partnerId) ?? { sent: 0, received: 0, total: 0 };
      if (source === author) entry.sent += count;
      else entry.received += count;
      entry.total += count;
      partnerStats.set(partnerId, entry);
    }

    const sortedPartners = [...partnerStats.entries()].sort(
      (a, b) => b[1].total - a[1].total || b[1].sent - a[1].sent || a[0].localeCompare(b[0])
    );
    const topPartner = sortedPartners[0];
    if (topPartner && topPartner[1].total > 0) {
      const [partnerId, pStats] = topPartner;
      const partnerCount = countAuthorMessages(db, partnerId, yearSqlFilter);
      topSidekick = {
        mode: "sidekick",
        primary: toAuthor(author, stats.total, scopeTotal),
        partner: toAuthor(partnerId, partnerCount, scopeTotal),
        sent: pStats.sent,
        received: pStats.received,
        total: pStats.total,
      };
    }

    const topPartnerIds = sortedPartners.slice(0, MAX_RELATION_NODES - 1).map(([id]) => id);
    if (topPartnerIds.length > 0) {
      const selectedIds = [author, ...topPartnerIds];
      const selectedSet = new Set(selectedIds);
      const hubEdges = directEdges
        .filter((edge) => selectedSet.has(edge.source) && selectedSet.has(edge.target))
        .slice(0, MAX_RELATION_EDGES);

      let peerEdges: CheckpointRelationEdge[] = [];
      const remainingBudget = MAX_RELATION_EDGES - hubEdges.length;
      if (remainingBudget > 0 && topPartnerIds.length > 1) {
        const ph = topPartnerIds.map(() => "?").join(", ");
        const peerRows = db
          .prepare(
            `SELECT m.author_id AS source, t.author_id AS target, COUNT(*) AS count
             FROM ${yearSqlFilter.from}
             JOIN messages t ON t.id = m.reply_to_id
             ${yearSqlFilter.where ? `${yearSqlFilter.where} AND` : "WHERE"}
               COALESCE(m.reply_to_id, '') <> ''
               AND m.author_id IN (${ph})
               AND t.author_id IN (${ph})
               AND m.author_id <> t.author_id
             GROUP BY m.author_id, t.author_id
             ORDER BY count DESC, source ASC, target ASC
             LIMIT ?`
          )
          .all(...yearSqlFilter.params, ...topPartnerIds, ...topPartnerIds, remainingBudget) as Array<{
          source?: string;
          target?: string;
          count?: number;
        }>;
        peerEdges = peerRows
          .map((r) => ({
            source: sqlValue(r.source),
            target: sqlValue(r.target),
            count: asNumber(r.count),
          }))
          .filter((e) => e.source && e.target && e.count > 0);
      }

      relationEdges = [...hubEdges, ...peerEdges];
      const msgCounts = countAuthorsMessagesBatch(db, selectedIds, relationScope);
      const sentMap = new Map<string, number>();
      const recvMap = new Map<string, number>();
      for (const e of relationEdges) {
        totalRepliesInGraph += e.count;
        sentMap.set(e.source, (sentMap.get(e.source) ?? 0) + e.count);
        recvMap.set(e.target, (recvMap.get(e.target) ?? 0) + e.count);
      }
      relationNodes = selectedIds.map((id) => {
        const p = getProfile(id);
        const username = p?.username || id;
        return {
          id,
          username,
          display_name: p?.display_name || username,
          avatar_url: p?.avatar_url ?? null,
          messages: id === author ? stats.total : (msgCounts.get(id) ?? 0),
          replies_sent: sentMap.get(id) ?? 0,
          replies_received: recvMap.get(id) ?? 0,
          is_focus: id === author,
        };
      });
    }
  } else {
    const rawEdges = db
      .prepare(
        `SELECT m.author_id AS source, t.author_id AS target, COUNT(*) AS count
         FROM ${filter.from}
         JOIN messages t ON t.id = m.reply_to_id
         ${filter.where ? `${filter.where} AND` : "WHERE"}
           COALESCE(m.reply_to_id, '') <> ''
           AND COALESCE(m.author_id, '') <> ''
           AND COALESCE(t.author_id, '') <> ''
           AND m.author_id <> t.author_id
         GROUP BY m.author_id, t.author_id
         ORDER BY count DESC, source ASC, target ASC
         LIMIT 240`
      )
      .all(...filter.params) as Array<{
      source?: string;
      target?: string;
      count?: number;
    }>;

    const edges: CheckpointRelationEdge[] = [];
    const pairAgg = new Map<string, { a: string; b: string; aToB: number; bToA: number; total: number }>();
    const degree = new Map<string, number>();

    for (const row of rawEdges) {
      const source = sqlValue(row.source);
      const target = sqlValue(row.target);
      const count = asNumber(row.count);
      if (!source || !target || count <= 0) continue;
      edges.push({ source, target, count });
      degree.set(source, (degree.get(source) ?? 0) + count);
      degree.set(target, (degree.get(target) ?? 0) + count);

      const a = source < target ? source : target;
      const b = source < target ? target : source;
      const key = `${a}\0${b}`;
      const pair = pairAgg.get(key) ?? { a, b, aToB: 0, bToA: 0, total: 0 };
      if (source === a) pair.aToB += count;
      else pair.bToA += count;
      pair.total += count;
      pairAgg.set(key, pair);
    }

    const topPair = [...pairAgg.values()].sort(
      (x, y) => y.total - x.total || x.a.localeCompare(y.a) || x.b.localeCompare(y.b)
    )[0];
    if (topPair && topPair.total > 0) {
      const primaryIsA = topPair.aToB >= topPair.bToA;
      const primaryId = primaryIsA ? topPair.a : topPair.b;
      const partnerId = primaryIsA ? topPair.b : topPair.a;
      const counts = countAuthorsMessagesBatch(db, [primaryId, partnerId], filter);
      topSidekick = {
        mode: "duo",
        primary: toAuthor(primaryId, counts.get(primaryId) ?? 0, stats.total),
        partner: toAuthor(partnerId, counts.get(partnerId) ?? 0, stats.total),
        sent: primaryIsA ? topPair.aToB : topPair.bToA,
        received: primaryIsA ? topPair.bToA : topPair.aToB,
        total: topPair.total,
      };
    }

    const selectedIds = [...degree.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_RELATION_NODES)
      .map(([id]) => id);

    if (selectedIds.length >= 2) {
      const selectedSet = new Set(selectedIds);
      relationEdges = edges
        .filter((e) => selectedSet.has(e.source) && selectedSet.has(e.target))
        .slice(0, MAX_RELATION_EDGES);

      const msgCounts = countAuthorsMessagesBatch(db, selectedIds, filter);
      const sentMap = new Map<string, number>();
      const recvMap = new Map<string, number>();
      for (const e of relationEdges) {
        totalRepliesInGraph += e.count;
        sentMap.set(e.source, (sentMap.get(e.source) ?? 0) + e.count);
        recvMap.set(e.target, (recvMap.get(e.target) ?? 0) + e.count);
      }
      relationNodes = selectedIds.map((id) => {
        const p = getProfile(id);
        const username = p?.username || id;
        return {
          id,
          username,
          display_name: p?.display_name || username,
          avatar_url: p?.avatar_url ?? null,
          messages: msgCounts.get(id) ?? 0,
          replies_sent: sentMap.get(id) ?? 0,
          replies_received: recvMap.get(id) ?? 0,
        };
      });
    }
  }

  const relationGraph: CheckpointRelationGraph = {
    mode: author ? "author" : "server",
    nodes: relationNodes,
    edges: relationEdges,
    total_replies: totalRepliesInGraph,
  };

  // 6. Highlight messages (longest requires non-whitespace text; includes timestamp).
  const highlightCols =
    "m.id AS id, m.timestamp AS timestamp, m.author_id AS author_id, m.author_name AS author_name, m.author_global_name AS author_global_name, substr(m.content, 1, 220) AS content, length(m.content) AS length";
  const longestRow = db
    .prepare(
      `SELECT ${highlightCols}
       FROM ${filter.from}
       ${filter.where ? `${filter.where} AND` : "WHERE"} length(trim(m.content)) > 0
       ORDER BY length(m.content) DESC, m.timestamp DESC, m.id DESC
       LIMIT 1`
    )
    .get(...filter.params) as Record<string, unknown> | undefined;
  const firstRow = db
    .prepare(
      `SELECT ${highlightCols}
       FROM ${filter.from}${filter.where}
       ORDER BY m.timestamp ASC, m.id ASC
       LIMIT 1`
    )
    .get(...filter.params) as Record<string, unknown> | undefined;
  const lastRow = db
    .prepare(
      `SELECT ${highlightCols}
       FROM ${filter.from}${filter.where}
       ORDER BY m.timestamp DESC, m.id DESC
       LIMIT 1`
    )
    .get(...filter.params) as Record<string, unknown> | undefined;

  const topAuthorShare = topAuthorsRich[0]?.share ?? 0;
  const result: CheckpointData = {
    year,
    available_years: availableYears,
    scope_total: scopeTotal,
    author_share: authorShare,
    focus_author: focusAuthor,
    stats,
    code_messages: codeMessages,
    code_rate: codeRate,
    media_messages: mediaMessages,
    media_rate: mediaRate,
    top_authors_rich: topAuthorsRich,
    top_sidekick: topSidekick,
    relation_graph: relationGraph,
    monthly_series: buildMonthlySeries(stats.activity, year, stats.total),
    highlights: {
      longest: toHighlightMessage(longestRow),
      first: toHighlightMessage(firstRow),
      last: toHighlightMessage(lastRow),
    },
    archetype: classifyCheckpointArchetype(stats, codeRate, topAuthorShare),
  };

  lruSet(checkpointCache, cacheKey, result);
  return result;
}
