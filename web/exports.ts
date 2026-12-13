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

export type CheckpointSuperlativeId =
  | "night-owl"
  | "early-bird"
  | "novelist"
  | "one-word-sniper"
  | "question-machine"
  | "caps-shouter"
  | "reaction-magnet"
  | "link-curator"
  | "media-hoarder"
  | "ghost-reviver"
  | "edit-perfectionist"
  | "sticker-goblin";

export interface CheckpointSuperlative {
  id: CheckpointSuperlativeId;
  title: string;
  tagline: string;
  winner: CheckpointAuthor;
  metric_label: string;
  metric_value: number;
  sample_size: number;
}

export interface CheckpointPingPongPair {
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  exchanges: number;
  median_reply_sec: number;
}

export interface CheckpointMonologueRecord {
  author: CheckpointAuthor;
  channel_id: string | null;
  channel_name: string | null;
  streak_count: number;
  started_at: string;
  ended_at: string;
}

export interface CheckpointSilenceBreaker {
  author: CheckpointAuthor;
  revivals: number;
  longest_gap_sec: number;
}

export interface CheckpointDynamics {
  conversation_starters: Array<{ author: CheckpointAuthor; count: number }>;
  conversation_closers: Array<{ author: CheckpointAuthor; count: number }>;
  silence_breakers: CheckpointSilenceBreaker[];
  fastest_responders: Array<{
    author: CheckpointAuthor;
    median_reply_sec: number;
    replies: number;
  }>;
  ping_pong_pairs: CheckpointPingPongPair[];
  longest_monologue: CheckpointMonologueRecord | null;
  avg_burst_length: number;
}

export interface CheckpointPeakHourRecord {
  hour_bucket: string;
  count: number;
  top_channel: string | null;
}

export interface CheckpointTimeRecords {
  midnight_to_5am_count: number;
  midnight_to_5am_share: number;
  weekend_share: number;
  weekday_share: number;
  weekend_persona: "weekend-warrior" | "weekday-grinder" | "always-on";
  peak_single_hour: CheckpointPeakHourRecord | null;
  peak_single_day_vs_avg: number;
  active_day_coverage: number;
  longest_streak_range: { start: string; end: string; days: number } | null;
}

export interface CheckpointReactedMessage extends CheckpointHighlightMessage {
  reaction_count: number;
  top_reactions: Array<{
    emoji: string;
    emoji_id: string | null;
    count: number;
  }>;
}

export interface CheckpointDistinctiveWord {
  word: string;
  count: number;
  lift: number;
}

export interface CheckpointLaughSignature {
  style:
    | "lol-lmao"
    | "haha"
    | "cjk-laugh"
    | "emoji-laugh"
    | "skull-dead"
    | "stoic";
  label: string;
  count: number;
  rate: number;
}

export interface CheckpointContentGems {
  most_reacted: CheckpointReactedMessage | null;
  distinctive_words: CheckpointDistinctiveWord[];
  laugh_signature: CheckpointLaughSignature | null;
  question_rate: number;
  caps_rate: number;
  one_word_rate: number;
  double_text_rate: number;
}

export interface CheckpointMutualPair {
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  sent: number;
  received: number;
  total: number;
  reciprocity: number;
}

export interface CheckpointChannelClique {
  channel_id: string;
  channel_name: string;
  total_messages: number;
  regulars: CheckpointAuthor[];
  concentration: number;
}

export interface CheckpointSocialExtras {
  inseparable_duos: CheckpointMutualPair[];
  one_sided_crushes: CheckpointMutualPair[];
  channel_cliques: CheckpointChannelClique[];
}

export interface CheckpointExtras {
  chronotype: {
    id:
      | "dawn-patrol"
      | "daywalker"
      | "sunset-crew"
      | "midnight-goblin"
      | "vampire-shift";
    title: string;
    peak_window: string;
    hourly_24: number[];
  };
  chat_dna: {
    verbosity: number;
    nocturnal: number;
    social: number;
    expressive: number;
    multimedia: number;
  };
  cursed_hours: {
    most_chaotic_minute_pace: number;
    ghost_town_hour: number;
    sleep_window: string;
  };
  milestones: Array<{
    threshold: number;
    message: CheckpointHighlightMessage;
  }>;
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
  superlatives?: CheckpointSuperlative[];
  dynamics?: CheckpointDynamics;
  time_records?: CheckpointTimeRecords;
  content_gems?: CheckpointContentGems;
  social_extras?: CheckpointSocialExtras;
  extras?: CheckpointExtras;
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
const countCache = new Map<string, number>();
const availableYearsCache = new Map<string, number[]>();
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
    countCache.clear();
    availableYearsCache.clear();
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
  for (const key of countCache.keys()) {
    if (key.startsWith(prefix)) countCache.delete(key);
  }
  for (const key of availableYearsCache.keys()) {
    if (key.startsWith(prefix)) availableYearsCache.delete(key);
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
  const mtime = Math.floor(info.mtimeMs);
  if (
    previous?.status === "ready" &&
    previous.size_bytes === info.size &&
    Math.floor(Date.parse(previous.modified_at)) === mtime &&
    existsSync(indexPath)
  ) {
    previous.has_attachments = existsSync(join(directory, "attachments"));
    return;
  }
  const indexMeta = readIndexMeta(indexPath);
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

  evictExportCaches(id);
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
      record.modified_at = new Date(info.mtimeMs).toISOString();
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
    attachments: (() => {
      const unique = new Map<string, string>();
      attachments.forEach((attachment, attachmentIndex) => {
        const attId = sqlValue(attachment.id) || `attachment-${attachmentIndex}`;
        if (!unique.has(attId)) {
          unique.set(attId, sqlValue(attachment.content_type) || "unknown");
        }
      });
      return [...unique.entries()].map(([attId, type]) => ({
        id: attId,
        type,
      }));
    })(),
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
      CREATE TABLE reactions (
        message_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        emoji_id TEXT,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE links (
        message_id TEXT NOT NULL,
        domain TEXT NOT NULL
      );
      CREATE TABLE words (
        message_id TEXT NOT NULL,
        word TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0
      );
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
      "INSERT INTO attachments (message_id, attachment_id, content_type) VALUES (?, ?, ?)"
    );
    const insertReaction = db.prepare(
      "INSERT INTO reactions (message_id, emoji, emoji_id, count) VALUES (?, ?, ?, ?)"
    );
    const insertLink = db.prepare(
      "INSERT INTO links (message_id, domain) VALUES (?, ?)"
    );
    const insertWord = db.prepare(
      "INSERT INTO words (message_id, word, count) VALUES (?, ?, ?)"
    );
    const seenMessageIds = new Set<string>();
    let processed = 0;
    let deleteAttachments: ReturnType<DatabaseSync["prepare"]> | null = null;
    let deleteReactions: ReturnType<DatabaseSync["prepare"]> | null = null;
    let deleteLinks: ReturnType<DatabaseSync["prepare"]> | null = null;
    let deleteWords: ReturnType<DatabaseSync["prepare"]> | null = null;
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
        if (seenMessageIds.has(normalized.id)) {
          deleteAttachments ??= db.prepare(
            "DELETE FROM attachments WHERE message_id = ?"
          );
          deleteReactions ??= db.prepare(
            "DELETE FROM reactions WHERE message_id = ?"
          );
          deleteLinks ??= db.prepare(
            "DELETE FROM links WHERE message_id = ?"
          );
          deleteWords ??= db.prepare(
            "DELETE FROM words WHERE message_id = ?"
          );
          deleteAttachments.run(normalized.id);
          deleteReactions.run(normalized.id);
          deleteLinks.run(normalized.id);
          deleteWords.run(normalized.id);
        } else {
          seenMessageIds.add(normalized.id);
          count += 1;
        }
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
        processed += 1;
        if (processed % 20000 === 0) {
          db.exec("COMMIT");
          db.exec("BEGIN");
        }
      },
      onProgress,
    });
    db.exec("COMMIT");
    committed = true;
    db.exec(`
      CREATE UNIQUE INDEX attachments_unique ON attachments(message_id, attachment_id);
      CREATE UNIQUE INDEX reactions_unique ON reactions(message_id, emoji);
      CREATE UNIQUE INDEX links_unique ON links(message_id, domain);
      CREATE UNIQUE INDEX words_unique ON words(message_id, word);
      CREATE INDEX messages_time ON messages(timestamp, id);
      CREATE INDEX messages_author ON messages(author_id);
      CREATE INDEX messages_channel ON messages(channel_id);
      CREATE INDEX words_word ON words(word);
    `);
    if (channelNames.size) {
      db.exec("BEGIN");
      try {
        const updateChannel = db.prepare(
          "UPDATE messages SET channel_name = ? WHERE channel_id = ? AND channel_name <> ?"
        );
        for (const [channelId, channelName] of channelNames) {
          const resolvedName = channelName || channelId;
          updateChannel.run(resolvedName, channelId, resolvedName);
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // No active transaction.
        }
        throw err;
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
    db.exec("ANALYZE;");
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
  db.exec("PRAGMA cache_size = -64000; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 268435456;");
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
      .slice(0, 32)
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

function parseEmbedArray(parsed: unknown): MessageEmbedSummary[] {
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

function parseMentionArray(parsed: unknown): MessageMentionSummary[] {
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

function parseStickerArray(parsed: unknown): MessageStickerSummary[] {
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

function parseRawSummaryFields(raw: unknown): {
  author_avatar_url: string | null;
  embeds: MessageEmbedSummary[];
  stickers: MessageStickerSummary[];
  mentions: MessageMentionSummary[];
} {
  if (typeof raw !== "string" || !raw) {
    return { author_avatar_url: null, embeds: [], stickers: [], mentions: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { author_avatar_url: null, embeds: [], stickers: [], mentions: [] };
  }
  if (!parsed || typeof parsed !== "object") {
    return { author_avatar_url: null, embeds: [], stickers: [], mentions: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const author =
    obj.author && typeof obj.author === "object"
      ? (obj.author as Record<string, unknown>)
      : null;
  return {
    author_avatar_url: httpUrl(author?.avatar_url),
    embeds: parseEmbedArray(obj.embeds),
    stickers: parseStickerArray(obj.sticker_items),
    mentions: parseMentionArray(obj.mentions),
  };
}

function canonicalFilterKey(filters: ExportFilters): string {
  return JSON.stringify({
    q: filters.q?.trim() || "",
    author: filters.author || "",
    channel: filters.channel || "",
    from: filters.from || "",
    to: filters.to || "",
    weekday: filters.weekday ?? null,
    hour: filters.hour ?? null,
    content: filters.content || "",
  });
}

export function queryMessages(
  id: string,
  filters: ExportFilters,
  offset: number,
  limit: number,
  order: "asc" | "desc"
): MessagePage | null {
  const record = records.get(id);
  if (!record || record.status !== "ready") return null;
  const db = openIndex(record.indexPath);
  const filter = buildFilter(filters);
  const direction = order === "asc" ? "ASC" : "DESC";
  const pageColumns = `m.id, m.timestamp, m.author_id, m.author_name,
                m.author_global_name, m.author_bot, m.channel_id,
                m.channel_name, substr(m.content, 1, 1200) AS content,
                length(m.content) AS content_length,
                m.attachment_count, m.reaction_count, m.reply_to_id,
                m.edited, m.raw`;

  let rows: Array<Record<string, unknown>>;
  if (filter.where !== "") {
    const rowidRows = db
      .prepare(
        `SELECT m.rowid AS rowid
         FROM ${filter.from}${filter.where}
         ORDER BY m.timestamp ${direction}, m.id ${direction}
         LIMIT ? OFFSET ?`
      )
      .all(...filter.params, limit, offset) as Array<{ rowid?: number }>;
    if (rowidRows.length === 0) {
      rows = [];
    } else {
      const rowids = rowidRows.map((row) => asNumber(row.rowid));
      const placeholders = rowids.map(() => "?").join(", ");
      rows = db
        .prepare(
          `SELECT ${pageColumns}
           FROM messages m
           WHERE m.rowid IN (${placeholders})
           ORDER BY m.timestamp ${direction}, m.id ${direction}`
        )
        .all(...rowids) as Array<Record<string, unknown>>;
    }
  } else {
    rows = db
      .prepare(
        `SELECT ${pageColumns}
         FROM messages m
         ORDER BY m.timestamp ${direction}, m.id ${direction}
         LIMIT ? OFFSET ?`
      )
      .all(limit, offset) as Array<Record<string, unknown>>;
  }

  let total: number;
  if (!hasFilters(filters) && record.message_count !== null) {
    total = record.message_count;
  } else if (offset === 0 && rows.length < limit) {
    total = rows.length;
  } else {
    const countKey = `${id}:${record.modified_at}:${canonicalFilterKey(filters)}`;
    const cachedCount = countCache.get(countKey);
    if (cachedCount !== undefined) {
      lruSet(countCache, countKey, cachedCount);
      total = cachedCount;
    } else {
      const isSoleFtsFilter =
        Boolean(filters.q?.trim()) &&
        !filters.author &&
        !filters.channel &&
        !filters.from &&
        !filters.to &&
        filters.weekday === undefined &&
        filters.hour === undefined &&
        !filters.content &&
        ftsQuery(filters.q ?? "")?.mode === "fts";
      const totalRow = isSoleFtsFilter
        ? (db
            .prepare(
              "SELECT COUNT(*) AS total FROM messages_fts WHERE messages_fts MATCH ?"
            )
            .get(filter.params[0]) as { total?: number } | undefined)
        : (db
            .prepare(
              `SELECT COUNT(*) AS total FROM ${filter.from}${filter.where}`
            )
            .get(...filter.params) as { total?: number } | undefined);
      total = asNumber(totalRow?.total);
      lruSet(countCache, countKey, total);
    }
  }

  const reactionsByMessage = new Map<
    string,
    Array<{ emoji: string; emoji_id: string | null; count: number }>
  >();
  const reactedIds = rows
    .filter((row) => asNumber(row.reaction_count) > 0)
    .map((row) => sqlValue(row.id))
    .filter(Boolean);
  if (reactedIds.length) {
    const placeholders = reactedIds.map(() => "?").join(", ");
    const reactionRows = db
      .prepare(
        `SELECT message_id, emoji, emoji_id, count FROM reactions
         WHERE message_id IN (${placeholders})
         ORDER BY count DESC, emoji ASC`
      )
      .all(...reactedIds) as Array<Record<string, unknown>>;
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
    messages: rows.map((row) => {
      const rawFields = parseRawSummaryFields(row.raw);
      return {
        id: sqlValue(row.id),
        timestamp: sqlValue(row.timestamp),
        author_id: sqlValue(row.author_id) || null,
        author_name: sqlValue(row.author_name) || null,
        author_global_name: sqlValue(row.author_global_name) || null,
        author_avatar_url: rawFields.author_avatar_url,
        author_bot: Boolean(row.author_bot),
        channel_id: sqlValue(row.channel_id) || null,
        channel_name: sqlValue(row.channel_name) || null,
        content: sqlValue(row.content),
        content_length: asNumber(row.content_length),
        attachment_count: asNumber(row.attachment_count),
        reaction_count: asNumber(row.reaction_count),
        reactions: reactionsByMessage.get(sqlValue(row.id)) ?? [],
        embeds: rawFields.embeds,
        stickers: rawFields.stickers,
        mentions: rawFields.mentions,
        reply_to_id: sqlValue(row.reply_to_id) || null,
        edited: Boolean(row.edited),
      };
    }),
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

    const unfiltered = !hasFilters(filters);
    const tableQuery = (
      table: string,
      alias: string,
      columns: string,
      groupBy: string,
      order: string,
      limit: number
    ) =>
      unfiltered
        ? (db
            .prepare(
              `SELECT ${columns}
               FROM ${table}
               GROUP BY ${groupBy}
               ORDER BY ${order}
               LIMIT ?`
            )
            .all(limit) as Array<Record<string, unknown>>)
        : (db
            .prepare(
              `SELECT ${columns}
               FROM ${table}
               JOIN messages m ON m.id = ${alias}.message_id${ftsJoin}${filter.where}
               GROUP BY ${groupBy}
               ORDER BY ${order}
               LIMIT ?`
            )
            .all(...filter.params, limit) as Array<Record<string, unknown>>);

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

    const linkMessages = unfiltered
      ? (db
          .prepare("SELECT COUNT(DISTINCT message_id) AS count FROM links")
          .get() as { count?: number } | undefined)
      : (db
          .prepare(
            `SELECT COUNT(DISTINCT l.message_id) AS count
             FROM links l JOIN messages m ON m.id = l.message_id${ftsJoin}${filter.where}`
          )
          .get(...filter.params) as { count?: number } | undefined);

    let medianLength = 0;
    if (total > 0) {
      const medianTarget = Math.floor(total / 2);
      const histRows = db
        .prepare(
          `SELECT length(m.content) AS len, COUNT(*) AS cnt
           FROM ${filter.from}${filter.where}
           GROUP BY len
           ORDER BY len ASC`
        )
        .all(...filter.params) as Array<{ len?: number; cnt?: number }>;
      let cumulative = 0;
      for (const row of histRows) {
        cumulative += asNumber(row.cnt);
        if (cumulative > medianTarget) {
          medianLength = asNumber(row.len);
          break;
        }
      }
    }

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
    median_length: medianLength,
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
    top_authors: (
      (unfiltered ? facetsCache.get(`${id}:${record.modified_at}`)?.authors : undefined) ??
      facetQuery(db, "author", filter.from, filter.where, filter.params)
    ).slice(0, 10),
    top_channels: (
      (unfiltered ? facetsCache.get(`${id}:${record.modified_at}`)?.channels : undefined) ??
      facetQuery(db, "channel", filter.from, filter.where, filter.params)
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
       WHERE rowid = (
         SELECT rowid
         FROM messages
         WHERE author_id = ?
         ORDER BY timestamp DESC, id DESC
         LIMIT 1
       )`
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

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function pad2(value: number): string {
  return String(((value % 24) + 24) % 24).padStart(2, "0");
}

function daysInCalendarYear(year: number): number {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
}

function medianFromSecHistogram(hist: Map<number, number>, count: number): number {
  if (count <= 0) return 0;
  const target = Math.floor(count / 2);
  const keys = [...hist.keys()].sort((a, b) => a - b);
  let cumulative = 0;
  for (const sec of keys) {
    cumulative += hist.get(sec) ?? 0;
    if (cumulative > target) return sec;
  }
  return keys[keys.length - 1] ?? 0;
}

function emptyCheckpointDynamics(): CheckpointDynamics {
  return {
    conversation_starters: [],
    conversation_closers: [],
    silence_breakers: [],
    fastest_responders: [],
    ping_pong_pairs: [],
    longest_monologue: null,
    avg_burst_length: 0,
  };
}

function emptyCheckpointTimeRecords(): CheckpointTimeRecords {
  return {
    midnight_to_5am_count: 0,
    midnight_to_5am_share: 0,
    weekend_share: 0,
    weekday_share: 0,
    weekend_persona: "always-on",
    peak_single_hour: null,
    peak_single_day_vs_avg: 0,
    active_day_coverage: 0,
    longest_streak_range: null,
  };
}

function emptyCheckpointContentGems(): CheckpointContentGems {
  return {
    most_reacted: null,
    distinctive_words: [],
    laugh_signature: null,
    question_rate: 0,
    caps_rate: 0,
    one_word_rate: 0,
    double_text_rate: 0,
  };
}

function emptyCheckpointSocialExtras(): CheckpointSocialExtras {
  return {
    inseparable_duos: [],
    one_sided_crushes: [],
    channel_cliques: [],
  };
}

function emptyCheckpointExtras(): CheckpointExtras {
  return {
    chronotype: {
      id: "daywalker",
      title: "Daywalker",
      peak_window: "10:00–16:00",
      hourly_24: Array.from({ length: 24 }, () => 0),
    },
    chat_dna: {
      verbosity: 0,
      nocturnal: 0,
      social: 0,
      expressive: 0,
      multimedia: 0,
    },
    cursed_hours: {
      most_chaotic_minute_pace: 0,
      ghost_town_hour: 0,
      sleep_window: "00:00–04:00",
    },
    milestones: [],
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

  // 1. Available calendar years across the full archive (unfiltered, cached).
  const yearsCacheKey = `${id}:${record.modified_at}:${tz.timezone}:${tz.timezone_label}`;
  let availableYears = availableYearsCache.get(yearsCacheKey);
  if (availableYears) {
    lruSet(availableYearsCache, yearsCacheKey, availableYears);
  } else {
    const yearRows = db
      .prepare(
        `SELECT year
         FROM (
           SELECT DISTINCT strftime('%Y', timestamp, 'localtime') AS year
           FROM messages
         )
         WHERE year GLOB '[0-9][0-9][0-9][0-9]'
         ORDER BY year DESC`
      )
      .all() as Array<{ year?: string }>;
    availableYears = yearRows
      .map((row) => Number.parseInt(sqlValue(row.year), 10))
      .filter((value) => Number.isInteger(value));
    lruSet(availableYearsCache, yearsCacheKey, availableYears);
  }

  // Shared author profile memo for all Checkpoint author lookups.
  const profileMemo = new Map<string, ReturnType<typeof lookupAuthorProfile>>();
  const getProfile = (authorId: string) => {
    if (!profileMemo.has(authorId)) {
      profileMemo.set(authorId, lookupAuthorProfile(db, authorId));
    }
    return profileMemo.get(authorId) ?? null;
  };
  const toAuthor = (
    authorId: string,
    msgCount: number,
    totalBase: number
  ): CheckpointAuthor => {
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

  // 3. Top 5 authors with display names and avatar URLs (via shared profileMemo).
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
    .map((row) => toAuthor(row.id, row.count, stats.total));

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

    const profile = getProfile(author);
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
  const replyPairsForSocial: Array<{
    a: string;
    b: string;
    aToB: number;
    bToA: number;
    total: number;
  }> = [];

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

    for (const [partnerId, pStats] of partnerStats.entries()) {
      replyPairsForSocial.push({
        a: author,
        b: partnerId,
        aToB: pStats.sent,
        bToA: pStats.received,
        total: pStats.total,
      });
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

    for (const pair of pairAgg.values()) {
      replyPairsForSocial.push(pair);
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

  // 7. Story-driven Checkpoint analytics (superlatives, dynamics, time_records,
  //    content_gems, social_extras, extras).
  let superlatives: CheckpointSuperlative[] = [];
  let dynamics: CheckpointDynamics = emptyCheckpointDynamics();
  let timeRecords: CheckpointTimeRecords = emptyCheckpointTimeRecords();
  let contentGems: CheckpointContentGems = emptyCheckpointContentGems();
  let socialExtras: CheckpointSocialExtras = emptyCheckpointSocialExtras();
  let extras: CheckpointExtras = emptyCheckpointExtras();

  if (stats.total > 0) {
    // 7a. Single streaming pass over channel-ordered timeline for dynamics + double_text_rate.
    const SESSION_GAP_SEC = 1800; // 30 min
    const REVIVAL_GAP_SEC = 21600; // 6 hours
    const QUICK_REPLY_SEC = 300; // 5 min

    const starterCounts = new Map<string, number>();
    const closerCounts = new Map<string, number>();
    const revivalStats = new Map<string, { revivals: number; longestGapSec: number }>();
    const responderHists = new Map<string, { count: number; hist: Map<number, number> }>();
    const pingPongStats = new Map<
      string,
      { a: string; b: string; aToB: number; bToA: number; exchanges: number; hist: Map<number, number> }
    >();
    const dynAuthorCounts = new Map<string, number>();

    const monologueState: {
      best: {
        authorId: string;
        channelId: string | null;
        channelName: string | null;
        streakCount: number;
        startedAt: string;
        endedAt: string;
      } | null;
    } = { best: null };
    let totalBurstMessages = 0;
    let totalBursts = 0;
    let doubleTextCount = 0;

    let prevChannelId = "";
    let prevAuthorId = "";
    let prevAuthorBot = 0;
    let prevTsMs = Number.NaN;

    let burstAuthorId = "";
    let burstAuthorBot = 0;
    let burstChannelId = "";
    let burstChannelName = "";
    let burstCount = 0;
    let burstStartTs = "";
    let burstEndTs = "";

    const flushBurst = () => {
      if (burstCount <= 0) return;
      if (!author || burstAuthorId === author) {
        totalBurstMessages += burstCount;
        totalBursts += 1;
      }
      if (
        burstAuthorBot === 0 &&
        burstAuthorId &&
        burstCount >= 2 &&
        (!author || burstAuthorId === author)
      ) {
        if (
          !monologueState.best ||
          burstCount > monologueState.best.streakCount ||
          (burstCount === monologueState.best.streakCount && burstStartTs < monologueState.best.startedAt)
        ) {
          monologueState.best = {
            authorId: burstAuthorId,
            channelId: burstChannelId || null,
            channelName: burstChannelName || burstChannelId || null,
            streakCount: burstCount,
            startedAt: burstStartTs,
            endedAt: burstEndTs,
          };
        }
      }
      burstCount = 0;
    };

    const timelineStmt = db.prepare(
      `SELECT m.channel_id AS channel_id,
              m.channel_name AS channel_name,
              m.author_id AS author_id,
              m.author_bot AS author_bot,
              m.timestamp AS timestamp
       FROM ${relationScope.from}${relationScope.where}
       ORDER BY m.channel_id ASC, m.timestamp ASC, m.id ASC`
    );

    for (const rawRow of timelineStmt.iterate(...relationScope.params)) {
      const row = rawRow as Record<string, unknown>;
      const chId = sqlValue(row.channel_id);
      const chName = sqlValue(row.channel_name) || chId;
      const aId = sqlValue(row.author_id);
      const isBot = asNumber(row.author_bot) ? 1 : 0;
      const ts = sqlValue(row.timestamp);
      const tsMs = Date.parse(ts);

      if (aId) {
        dynAuthorCounts.set(aId, (dynAuthorCounts.get(aId) ?? 0) + 1);
      }

      const sameChannel = prevChannelId !== "" && chId === prevChannelId;
      const gapSec =
        sameChannel && Number.isFinite(tsMs) && Number.isFinite(prevTsMs)
          ? Math.max(0, (tsMs - prevTsMs) / 1000)
          : Number.POSITIVE_INFINITY;

      if (!sameChannel || gapSec >= SESSION_GAP_SEC) {
        if (prevAuthorId && prevAuthorBot === 0) {
          closerCounts.set(prevAuthorId, (closerCounts.get(prevAuthorId) ?? 0) + 1);
        }
        flushBurst();

        if (aId && isBot === 0) {
          starterCounts.set(aId, (starterCounts.get(aId) ?? 0) + 1);
        }
        if (sameChannel && Number.isFinite(gapSec) && gapSec >= REVIVAL_GAP_SEC && aId && isBot === 0) {
          const prevRev = revivalStats.get(aId) ?? { revivals: 0, longestGapSec: 0 };
          prevRev.revivals += 1;
          if (gapSec > prevRev.longestGapSec) prevRev.longestGapSec = gapSec;
          revivalStats.set(aId, prevRev);
        }

        burstAuthorId = aId;
        burstAuthorBot = isBot;
        burstChannelId = chId;
        burstChannelName = chName;
        burstCount = 1;
        burstStartTs = ts;
        burstEndTs = ts;
      } else {
        if (aId === prevAuthorId && aId !== "") {
          burstCount += 1;
          burstEndTs = ts;
          if (gapSec <= QUICK_REPLY_SEC && (!author || aId === author)) {
            doubleTextCount += 1;
          }
        } else {
          flushBurst();
          burstAuthorId = aId;
          burstAuthorBot = isBot;
          burstChannelId = chId;
          burstChannelName = chName;
          burstCount = 1;
          burstStartTs = ts;
          burstEndTs = ts;

          if (
            isBot === 0 &&
            prevAuthorBot === 0 &&
            aId &&
            prevAuthorId &&
            gapSec <= QUICK_REPLY_SEC
          ) {
            const secBucket = Math.min(QUICK_REPLY_SEC, Math.max(0, Math.round(gapSec)));
            const resp = responderHists.get(aId) ?? { count: 0, hist: new Map<number, number>() };
            resp.count += 1;
            resp.hist.set(secBucket, (resp.hist.get(secBucket) ?? 0) + 1);
            responderHists.set(aId, resp);

            const pa = prevAuthorId < aId ? prevAuthorId : aId;
            const pb = prevAuthorId < aId ? aId : prevAuthorId;
            const pKey = `${pa}\0${pb}`;
            const pp = pingPongStats.get(pKey) ?? {
              a: pa,
              b: pb,
              aToB: 0,
              bToA: 0,
              exchanges: 0,
              hist: new Map<number, number>(),
            };
            if (aId === pa) pp.aToB += 1;
            else pp.bToA += 1;
            pp.exchanges += 1;
            pp.hist.set(secBucket, (pp.hist.get(secBucket) ?? 0) + 1);
            pingPongStats.set(pKey, pp);
          }
        }
      }

      prevChannelId = chId;
      prevAuthorId = aId;
      prevAuthorBot = isBot;
      prevTsMs = tsMs;
    }

    if (prevAuthorId && prevAuthorBot === 0) {
      closerCounts.set(prevAuthorId, (closerCounts.get(prevAuthorId) ?? 0) + 1);
    }
    flushBurst();

    const dynBase = scopeTotal > 0 ? scopeTotal : stats.total;
    const toDynAuthor = (authorId: string) =>
      toAuthor(authorId, dynAuthorCounts.get(authorId) ?? 0, dynBase);

    const conversationStarters = [...starterCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([aId, cnt]) => ({ author: toDynAuthor(aId), count: cnt }));

    const conversationClosers = [...closerCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([aId, cnt]) => ({ author: toDynAuthor(aId), count: cnt }));

    const silenceBreakers: CheckpointSilenceBreaker[] = [...revivalStats.entries()]
      .sort(
        (a, b) =>
          b[1].revivals - a[1].revivals ||
          b[1].longestGapSec - a[1].longestGapSec ||
          a[0].localeCompare(b[0])
      )
      .slice(0, 5)
      .map(([aId, info]) => ({
        author: toDynAuthor(aId),
        revivals: info.revivals,
        longest_gap_sec: round1(info.longestGapSec),
      }));

    const responderCandidates = [...responderHists.entries()].map(([aId, info]) => ({
      authorId: aId,
      replies: info.count,
      medianSec: medianFromSecHistogram(info.hist, info.count),
    }));
    const minResponderReplies = responderCandidates.some((c) => c.replies >= 3) ? 3 : 2;
    const fastestResponders = responderCandidates
      .filter((c) => c.replies >= minResponderReplies)
      .sort(
        (a, b) =>
          a.medianSec - b.medianSec ||
          b.replies - a.replies ||
          a.authorId.localeCompare(b.authorId)
      )
      .slice(0, 5)
      .map((c) => ({
        author: toDynAuthor(c.authorId),
        median_reply_sec: c.medianSec,
        replies: c.replies,
      }));

    const pingPongPairs: CheckpointPingPongPair[] = [...pingPongStats.values()]
      .filter((pp) => {
        if (pp.exchanges < 2 || pp.aToB < 1 || pp.bToA < 1) return false;
        if (author && pp.a !== author && pp.b !== author) return false;
        return true;
      })
      .sort(
        (x, y) =>
          y.exchanges - x.exchanges ||
          medianFromSecHistogram(x.hist, x.exchanges) -
            medianFromSecHistogram(y.hist, y.exchanges) ||
          x.a.localeCompare(y.a)
      )
      .slice(0, 5)
      .map((pp) => {
        const primaryId = author
          ? author
          : pp.aToB >= pp.bToA
            ? pp.a
            : pp.b;
        const partnerId = primaryId === pp.a ? pp.b : pp.a;
        return {
          primary: toDynAuthor(primaryId),
          partner: toDynAuthor(partnerId),
          exchanges: pp.exchanges,
          median_reply_sec: medianFromSecHistogram(pp.hist, pp.exchanges),
        };
      });

    const monologueRecord: CheckpointMonologueRecord | null = monologueState.best
      ? {
          author: toDynAuthor(monologueState.best.authorId),
          channel_id: monologueState.best.channelId,
          channel_name: monologueState.best.channelName,
          streak_count: monologueState.best.streakCount,
          started_at: monologueState.best.startedAt,
          ended_at: monologueState.best.endedAt,
        }
      : null;

    dynamics = {
      conversation_starters: conversationStarters,
      conversation_closers: conversationClosers,
      silence_breakers: silenceBreakers,
      fastest_responders: fastestResponders,
      ping_pong_pairs: pingPongPairs,
      longest_monologue: monologueRecord,
      avg_burst_length:
        totalBursts > 0 ? round1(totalBurstMessages / totalBursts) : 0,
    };

    // 7b. Time records (clock + activity + single peak hour query).
    const hourly24 = Array.from({ length: 24 }, () => 0);
    let midnightTo5amCount = 0;
    let weekendCount = 0;
    for (const row of stats.clock) {
      if (row.hour >= 0 && row.hour < 24) {
        hourly24[row.hour] += row.count;
      }
      if (row.hour >= 0 && row.hour < 5) {
        midnightTo5amCount += row.count;
      }
      if (row.weekday === 0 || row.weekday === 6) {
        weekendCount += row.count;
      }
    }
    const midnightTo5amShare = midnightTo5amCount / stats.total;
    const weekendShare = weekendCount / stats.total;
    const weekdayShare = 1 - weekendShare;
    const weekendPersona: CheckpointTimeRecords["weekend_persona"] =
      weekendShare >= 0.36
        ? "weekend-warrior"
        : weekendShare <= 0.2
          ? "weekday-grinder"
          : "always-on";

    const peakHourRow = db
      .prepare(
        `SELECT strftime('%Y-%m-%d %H:00', m.timestamp, 'localtime') AS hour_bucket,
                COUNT(*) AS count
         FROM ${filter.from}${filter.where}
         GROUP BY hour_bucket
         ORDER BY count DESC, hour_bucket ASC
         LIMIT 1`
      )
      .get(...filter.params) as { hour_bucket?: string; count?: number } | undefined;

    let peakSingleHour: CheckpointPeakHourRecord | null = null;
    if (peakHourRow?.hour_bucket && asNumber(peakHourRow.count) > 0) {
      const hourBucket = sqlValue(peakHourRow.hour_bucket);
      const dayPart = hourBucket.slice(0, 10);
      const topChRow = db
        .prepare(
          `SELECT COALESCE(NULLIF(m.channel_name, ''), m.channel_id) AS channel_name,
                  COUNT(*) AS cnt
           FROM ${filter.from}
           ${filter.where ? `${filter.where} AND` : "WHERE"}
             m.timestamp >= date(?, '-1 day')
             AND m.timestamp <= date(?, '+2 day')
             AND strftime('%Y-%m-%d %H:00', m.timestamp, 'localtime') = ?
           GROUP BY m.channel_id
           ORDER BY cnt DESC, channel_name ASC
           LIMIT 1`
        )
        .get(...filter.params, dayPart, dayPart, hourBucket) as
        | { channel_name?: string }
        | undefined;
      peakSingleHour = {
        hour_bucket: hourBucket,
        count: asNumber(peakHourRow.count),
        top_channel: sqlValue(topChRow?.channel_name) || null,
      };
    }

    let bestStreakStart = "";
    let bestStreakEnd = "";
    let bestStreakDays = 0;
    let curStreakStart = "";
    let curStreakDays = 0;
    let prevDayMs = 0;
    for (const row of stats.activity) {
      const dayMs = Date.parse(`${row.day}T00:00:00Z`);
      if (!Number.isFinite(dayMs)) continue;
      if (prevDayMs && dayMs - prevDayMs === 86_400_000) {
        curStreakDays += 1;
      } else {
        curStreakStart = row.day;
        curStreakDays = 1;
      }
      prevDayMs = dayMs;
      if (curStreakDays > bestStreakDays) {
        bestStreakDays = curStreakDays;
        bestStreakStart = curStreakStart;
        bestStreakEnd = row.day;
      }
    }

    let activeDayCoverage = 0;
    if (stats.active_days > 0) {
      if (year !== null) {
        activeDayCoverage = Math.min(1, stats.active_days / daysInCalendarYear(year));
      } else if (stats.activity.length > 0) {
        const firstDayMs = Date.parse(`${stats.activity[0].day}T00:00:00Z`);
        const lastDayMs = Date.parse(
          `${stats.activity[stats.activity.length - 1].day}T00:00:00Z`
        );
        const spanDays =
          Number.isFinite(firstDayMs) && Number.isFinite(lastDayMs)
            ? Math.max(1, Math.round((lastDayMs - firstDayMs) / 86_400_000) + 1)
            : stats.active_days;
        activeDayCoverage = Math.min(1, stats.active_days / spanDays);
      }
    }

    const avgPerActiveDay =
      stats.active_days > 0 ? stats.total / stats.active_days : 0;
    const peakSingleDayVsAvg =
      stats.busiest_day && avgPerActiveDay > 0
        ? round1(stats.busiest_day.count / avgPerActiveDay)
        : 0;

    timeRecords = {
      midnight_to_5am_count: midnightTo5amCount,
      midnight_to_5am_share: midnightTo5amShare,
      weekend_share: weekendShare,
      weekday_share: weekdayShare,
      weekend_persona: weekendPersona,
      peak_single_hour: peakSingleHour,
      peak_single_day_vs_avg: peakSingleDayVsAvg,
      active_day_coverage: activeDayCoverage,
      longest_streak_range:
        bestStreakDays > 0
          ? { start: bestStreakStart, end: bestStreakEnd, days: bestStreakDays }
          : null,
    };

    // 7c. Content gems: most_reacted, laugh_signature, rates, distinctive_words.
    const mostReactedRow = db
      .prepare(
        `SELECT ${highlightCols}, m.reaction_count AS reaction_count
         FROM ${filter.from}
         ${filter.where ? `${filter.where} AND` : "WHERE"} m.reaction_count > 0
         ORDER BY m.reaction_count DESC, m.timestamp DESC, m.id DESC
         LIMIT 1`
      )
      .get(...filter.params) as Record<string, unknown> | undefined;

    let mostReacted: CheckpointReactedMessage | null = null;
    const baseReacted = toHighlightMessage(mostReactedRow);
    if (baseReacted && mostReactedRow) {
      const rxRows = db
        .prepare(
          `SELECT emoji, emoji_id, count
           FROM reactions
           WHERE message_id = ?
           ORDER BY count DESC, emoji ASC
           LIMIT 6`
        )
        .all(baseReacted.id) as Array<Record<string, unknown>>;
      mostReacted = {
        ...baseReacted,
        reaction_count: asNumber(mostReactedRow.reaction_count),
        top_reactions: rxRows.map((rx) => ({
          emoji: sqlValue(rx.emoji) || "?",
          emoji_id: sqlValue(rx.emoji_id) || null,
          count: asNumber(rx.count),
        })),
      };
    }

    const gemRow = db
      .prepare(
        `SELECT SUM(CASE WHEN instr(m.content, '?') > 0 OR instr(m.content, '？') > 0 THEN 1 ELSE 0 END) AS question_cnt,
                SUM(CASE WHEN length(trim(m.content)) >= 4
                              AND m.content GLOB '*[A-Z]*[A-Z]*[A-Z]*[A-Z]*'
                              AND m.content NOT GLOB '*[a-z]*' THEN 1 ELSE 0 END) AS caps_cnt,
                SUM(CASE WHEN length(trim(m.content)) > 0
                              AND instr(trim(m.content), ' ') = 0
                              AND instr(trim(m.content), char(10)) = 0
                              AND instr(trim(m.content), char(9)) = 0 THEN 1 ELSE 0 END) AS one_word_cnt,
                SUM(CASE WHEN lower(m.content) LIKE '%lol%'
                              OR lower(m.content) LIKE '%lmao%'
                              OR lower(m.content) LIKE '%lmfao%'
                              OR lower(m.content) LIKE '%rofl%' THEN 1 ELSE 0 END) AS laugh_lol,
                SUM(CASE WHEN lower(m.content) LIKE '%haha%'
                              OR lower(m.content) LIKE '%hehe%'
                              OR lower(m.content) LIKE '%hihi%' THEN 1 ELSE 0 END) AS laugh_haha,
                SUM(CASE WHEN instr(m.content, '哈哈') > 0
                              OR instr(m.content, '笑死') > 0
                              OR instr(m.content, '笑翻') > 0
                              OR instr(m.content, 'ㅋㅋ') > 0
                              OR instr(m.content, 'ｗｗ') > 0 THEN 1 ELSE 0 END) AS laugh_cjk,
                SUM(CASE WHEN instr(m.content, '😂') > 0
                              OR instr(m.content, '🤣') > 0
                              OR instr(m.content, '😆') > 0
                              OR instr(m.content, '😹') > 0 THEN 1 ELSE 0 END) AS laugh_emoji,
                SUM(CASE WHEN instr(m.content, '💀') > 0
                              OR instr(m.content, '☠') > 0
                              OR lower(m.content) LIKE '%im dead%'
                              OR lower(m.content) LIKE '%i''m dead%' THEN 1 ELSE 0 END) AS laugh_skull
         FROM ${filter.from}${filter.where}`
      )
      .get(...filter.params) as Record<string, unknown> | undefined;

    const questionRate = asNumber(gemRow?.question_cnt) / stats.total;
    const capsRate = asNumber(gemRow?.caps_cnt) / stats.total;
    const oneWordRate = asNumber(gemRow?.one_word_cnt) / stats.total;
    const doubleTextRate = doubleTextCount / stats.total;

    const laughCandidates: Array<{
      style: CheckpointLaughSignature["style"];
      label: string;
      count: number;
    }> = [
      { style: "lol-lmao", label: "lol / lmao", count: asNumber(gemRow?.laugh_lol) },
      { style: "haha", label: "haha / hehe", count: asNumber(gemRow?.laugh_haha) },
      { style: "cjk-laugh", label: "哈哈 / 笑死", count: asNumber(gemRow?.laugh_cjk) },
      { style: "emoji-laugh", label: "😂 / 🤣", count: asNumber(gemRow?.laugh_emoji) },
      { style: "skull-dead", label: "💀 / dead", count: asNumber(gemRow?.laugh_skull) },
    ];
    laughCandidates.sort((a, b) => b.count - a.count);
    const topLaugh = laughCandidates[0];
    const laughSignature: CheckpointLaughSignature =
      topLaugh && topLaugh.count > 0
        ? {
            style: topLaugh.style,
            label: topLaugh.label,
            count: topLaugh.count,
            rate: topLaugh.count / stats.total,
          }
        : {
            style: "stoic",
            label: "Stoic",
            count: 0,
            rate: 0,
          };

    // Distinctive words (author vs year/server scope, or year vs all-time).
    let distinctiveWords: CheckpointDistinctiveWord[] = [];
    const baselineFilter = author
      ? yearSqlFilter
      : year !== null
        ? buildFilter({}, false)
        : null;
    if (baselineFilter) {
      const targetWordRows = db
        .prepare(
          `SELECT w.word AS word, SUM(w.count) AS cnt
           FROM words w
           JOIN messages m ON m.id = w.message_id${filter.where}
           GROUP BY w.word
           ORDER BY cnt DESC, w.word ASC
           LIMIT 60`
        )
        .all(...filter.params) as Array<{ word?: string; cnt?: number }>;

      const targetTotalRow = db
        .prepare(
          `SELECT SUM(w.count) AS total
           FROM words w
           JOIN messages m ON m.id = w.message_id${filter.where}`
        )
        .get(...filter.params) as { total?: number } | undefined;
      const targetTotalWords = asNumber(targetTotalRow?.total);

      const candidateWords = targetWordRows
        .map((r) => ({ word: sqlValue(r.word), count: asNumber(r.cnt) }))
        .filter((r) => r.word && r.count > 0);

      if (candidateWords.length > 0 && targetTotalWords > 0) {
        const baseTotalRow = baselineFilter.where
          ? (db
              .prepare(
                `SELECT SUM(w.count) AS total
                 FROM words w
                 JOIN messages m ON m.id = w.message_id${baselineFilter.where}`
              )
              .get(...baselineFilter.params) as { total?: number } | undefined)
          : (db
              .prepare("SELECT SUM(count) AS total FROM words")
              .get() as { total?: number } | undefined);
        const baseTotalWords = asNumber(baseTotalRow?.total);

        if (baseTotalWords > targetTotalWords) {
          const ph = candidateWords.map(() => "?").join(", ");
          const baseWordRows = baselineFilter.where
            ? (db
                .prepare(
                  `SELECT w.word AS word, SUM(w.count) AS cnt
                   FROM words w
                   JOIN messages m ON m.id = w.message_id
                   ${baselineFilter.where} AND w.word IN (${ph})
                   GROUP BY w.word`
                )
                .all(
                  ...baselineFilter.params,
                  ...candidateWords.map((w) => w.word)
                ) as Array<{ word?: string; cnt?: number }>)
            : (db
                .prepare(
                  `SELECT word, SUM(count) AS cnt
                   FROM words
                   WHERE word IN (${ph})
                   GROUP BY word`
                )
                .all(...candidateWords.map((w) => w.word)) as Array<{
                word?: string;
                cnt?: number;
              }>);
          const baseMap = new Map<string, number>();
          for (const row of baseWordRows) {
            baseMap.set(sqlValue(row.word), asNumber(row.cnt));
          }
          const minWordCount = candidateWords.some((w) => w.count >= 2) ? 2 : 1;
          distinctiveWords = candidateWords
            .filter((w) => w.count >= minWordCount)
            .map((w) => {
              const baseCnt = baseMap.get(w.word) ?? w.count;
              const targetRate = (w.count + 0.5) / (targetTotalWords + 1);
              const baseRate = (baseCnt + 0.5) / (baseTotalWords + 1);
              return {
                word: w.word,
                count: w.count,
                lift: round2(targetRate / baseRate),
              };
            })
            .filter((w) => w.lift > 1)
            .sort((a, b) => b.lift - a.lift || b.count - a.count || a.word.localeCompare(b.word))
            .slice(0, 10);
        }
      }
    }
    if (distinctiveWords.length === 0 && stats.top_words.length > 0) {
      distinctiveWords = stats.top_words.slice(0, 10).map((w) => ({
        word: w.word,
        count: w.count,
        lift: 1,
      }));
    }

    contentGems = {
      most_reacted: mostReacted,
      distinctive_words: distinctiveWords,
      laugh_signature: laughSignature,
      question_rate: questionRate,
      caps_rate: capsRate,
      one_word_rate: oneWordRate,
      double_text_rate: doubleTextRate,
    };

    // 7d. Superlatives (12 awards, bot-excluded, min sample guard, max 2/author if >= 6 eligible).
    const minSample = scopeTotal >= 200 ? 15 : scopeTotal >= 50 ? 5 : 3;
    const superRows = db
      .prepare(
        `SELECT m.author_id AS author_id,
                COUNT(*) AS msg_count,
                SUM(CASE WHEN CAST(strftime('%H', m.timestamp, 'localtime') AS INTEGER) BETWEEN 0 AND 4 THEN 1 ELSE 0 END) AS night_cnt,
                SUM(CASE WHEN CAST(strftime('%H', m.timestamp, 'localtime') AS INTEGER) BETWEEN 5 AND 8 THEN 1 ELSE 0 END) AS early_cnt,
                AVG(CASE WHEN m.has_text = 1 THEN length(m.content) END) AS avg_len,
                SUM(CASE WHEN length(trim(m.content)) > 0
                              AND instr(trim(m.content), ' ') = 0
                              AND instr(trim(m.content), char(10)) = 0
                              AND instr(trim(m.content), char(9)) = 0 THEN 1 ELSE 0 END) AS one_word_cnt,
                SUM(CASE WHEN instr(m.content, '?') > 0 OR instr(m.content, '？') > 0 THEN 1 ELSE 0 END) AS question_cnt,
                SUM(CASE WHEN length(trim(m.content)) >= 4
                              AND m.content GLOB '*[A-Z]*[A-Z]*[A-Z]*[A-Z]*'
                              AND m.content NOT GLOB '*[a-z]*' THEN 1 ELSE 0 END) AS caps_cnt,
                SUM(m.reaction_count) AS reaction_sum,
                SUM(m.has_link) AS link_cnt,
                SUM(CASE WHEN m.has_image = 1 OR m.has_video = 1 THEN 1 ELSE 0 END) AS media_cnt,
                SUM(m.edited) AS edit_cnt,
                SUM(m.has_sticker) AS sticker_cnt
         FROM ${relationScope.from}
         ${relationScope.where ? `${relationScope.where} AND` : "WHERE"}
           m.author_bot = 0
           AND COALESCE(m.author_id, '') <> ''
         GROUP BY m.author_id
         HAVING COUNT(*) >= ?`
      )
      .all(...relationScope.params, minSample) as Array<Record<string, unknown>>;

    interface SuperRow {
      authorId: string;
      msgCount: number;
      nightShare: number;
      earlyShare: number;
      avgLen: number;
      oneWordShare: number;
      questionShare: number;
      capsShare: number;
      reactionsPerMsg: number;
      linkShare: number;
      mediaShare: number;
      revivals: number;
      editShare: number;
      stickerShare: number;
    }

    const eligibleSuper: SuperRow[] = superRows
      .map((r) => {
        const aId = sqlValue(r.author_id);
        const cnt = asNumber(r.msg_count);
        if (!aId || cnt <= 0) return null;
        return {
          authorId: aId,
          msgCount: cnt,
          nightShare: asNumber(r.night_cnt) / cnt,
          earlyShare: asNumber(r.early_cnt) / cnt,
          avgLen: asNumber(r.avg_len),
          oneWordShare: asNumber(r.one_word_cnt) / cnt,
          questionShare: asNumber(r.question_cnt) / cnt,
          capsShare: asNumber(r.caps_cnt) / cnt,
          reactionsPerMsg: asNumber(r.reaction_sum) / cnt,
          linkShare: asNumber(r.link_cnt) / cnt,
          mediaShare: asNumber(r.media_cnt) / cnt,
          revivals: revivalStats.get(aId)?.revivals ?? 0,
          editShare: asNumber(r.edit_cnt) / cnt,
          stickerShare: asNumber(r.sticker_cnt) / cnt,
        };
      })
      .filter((r): r is SuperRow => r !== null);

    const maxAwardsPerAuthor = eligibleSuper.length >= 6 ? 2 : Number.POSITIVE_INFINITY;
    const awardCounts = new Map<string, number>();

    const superlativeSpecs: Array<{
      id: CheckpointSuperlativeId;
      title: string;
      tagline: string;
      score: (row: SuperRow) => number;
      formatLabel: (val: number) => string;
      minValue: number;
    }> = [
      {
        id: "night-owl",
        title: "Night Owl",
        tagline: "Most active between midnight and 5 AM",
        score: (r) => r.nightShare,
        formatLabel: (v) => `${Math.round(v * 100)}% late-night`,
        minValue: 0.05,
      },
      {
        id: "early-bird",
        title: "Early Bird",
        tagline: "First to clock in between 5 AM and 9 AM",
        score: (r) => r.earlyShare,
        formatLabel: (v) => `${Math.round(v * 100)}% early morning`,
        minValue: 0.05,
      },
      {
        id: "novelist",
        title: "The Novelist",
        tagline: "Writes paragraphs where others write sentences",
        score: (r) => r.avgLen,
        formatLabel: (v) => `${Math.round(v)} avg chars`,
        minValue: 30,
      },
      {
        id: "one-word-sniper",
        title: "One-Word Sniper",
        tagline: "Maximum impact, minimum syllables",
        score: (r) => r.oneWordShare,
        formatLabel: (v) => `${Math.round(v * 100)}% single-word`,
        minValue: 0.1,
      },
      {
        id: "question-machine",
        title: "Question Machine",
        tagline: "Always asking the next question",
        score: (r) => r.questionShare,
        formatLabel: (v) => `${Math.round(v * 100)}% questions`,
        minValue: 0.05,
      },
      {
        id: "caps-shouter",
        title: "Caps Shouter",
        tagline: "Leaves Caps Lock on for emphasis",
        score: (r) => r.capsShare,
        formatLabel: (v) => `${Math.round(v * 100)}% ALL CAPS`,
        minValue: 0.01,
      },
      {
        id: "reaction-magnet",
        title: "Reaction Magnet",
        tagline: "Pulls the highest reactions per message",
        score: (r) => r.reactionsPerMsg,
        formatLabel: (v) => `${round2(v)} reactions/msg`,
        minValue: 0.05,
      },
      {
        id: "link-curator",
        title: "Link Curator",
        tagline: "Always dropping articles, clips, and receipts",
        score: (r) => r.linkShare,
        formatLabel: (v) => `${Math.round(v * 100)}% with links`,
        minValue: 0.05,
      },
      {
        id: "media-hoarder",
        title: "Media Hoarder",
        tagline: "Speaks fluently in images and videos",
        score: (r) => r.mediaShare,
        formatLabel: (v) => `${Math.round(v * 100)}% media`,
        minValue: 0.05,
      },
      {
        id: "ghost-reviver",
        title: "Ghost Reviver",
        tagline: "Brings quiet channels back from 6h+ silence",
        score: (r) => r.revivals,
        formatLabel: (v) => `${Math.round(v)} revivals`,
        minValue: 1,
      },
      {
        id: "edit-perfectionist",
        title: "Edit Perfectionist",
        tagline: "Never met a typo they didn't fix",
        score: (r) => r.editShare,
        formatLabel: (v) => `${Math.round(v * 100)}% edited`,
        minValue: 0.03,
      },
      {
        id: "sticker-goblin",
        title: "Sticker Goblin",
        tagline: "Keeps the sticker drawer working overtime",
        score: (r) => r.stickerShare,
        formatLabel: (v) => `${Math.round(v * 100)}% stickers`,
        minValue: 0.02,
      },
    ];

    for (const spec of superlativeSpecs) {
      const ranked = eligibleSuper
        .map((row) => ({ row, val: spec.score(row) }))
        .filter((item) => item.val >= spec.minValue)
        .sort(
          (a, b) =>
            b.val - a.val ||
            b.row.msgCount - a.row.msgCount ||
            a.row.authorId.localeCompare(b.row.authorId)
        );
      const winnerEntry = ranked.find(
        (item) => (awardCounts.get(item.row.authorId) ?? 0) < maxAwardsPerAuthor
      );
      if (!winnerEntry) continue;
      awardCounts.set(
        winnerEntry.row.authorId,
        (awardCounts.get(winnerEntry.row.authorId) ?? 0) + 1
      );
      superlatives.push({
        id: spec.id,
        title: spec.title,
        tagline: spec.tagline,
        winner: toAuthor(winnerEntry.row.authorId, winnerEntry.row.msgCount, dynBase),
        metric_label: spec.formatLabel(winnerEntry.val),
        metric_value: round2(winnerEntry.val),
        sample_size: winnerEntry.row.msgCount,
      });
    }

    // 7e. Social extras: inseparable_duos, one_sided_crushes, channel_cliques.
    const mutualPairs: CheckpointMutualPair[] = [];
    const oneSidedPairs: CheckpointMutualPair[] = [];
    for (const pair of replyPairsForSocial) {
      const primaryIsA = pair.aToB >= pair.bToA;
      const primaryId = primaryIsA ? pair.a : pair.b;
      const partnerId = primaryIsA ? pair.b : pair.a;
      const sent = primaryIsA ? pair.aToB : pair.bToA;
      const received = primaryIsA ? pair.bToA : pair.aToB;
      const maxDir = Math.max(sent, received);
      const reciprocity = maxDir > 0 ? round2(Math.min(sent, received) / maxDir) : 0;
      const entry: CheckpointMutualPair = {
        primary: toDynAuthor(primaryId),
        partner: toDynAuthor(partnerId),
        sent,
        received,
        total: pair.total,
        reciprocity,
      };
      if (sent >= 1 && received >= 1 && reciprocity >= 0.4) {
        mutualPairs.push(entry);
      } else if (pair.total >= 3 && reciprocity <= 0.25) {
        oneSidedPairs.push(entry);
      }
    }
    mutualPairs.sort(
      (a, b) =>
        b.total - a.total ||
        b.reciprocity - a.reciprocity ||
        a.primary.id.localeCompare(b.primary.id)
    );
    oneSidedPairs.sort(
      (a, b) =>
        b.total - a.total ||
        a.reciprocity - b.reciprocity ||
        a.primary.id.localeCompare(b.primary.id)
    );

    const cliqueRows = db
      .prepare(
        `WITH channel_totals AS (
           SELECT m.channel_id AS channel_id,
                  COALESCE(NULLIF(MAX(m.channel_name), ''), m.channel_id) AS channel_name,
                  COUNT(*) AS total_messages
           FROM ${relationScope.from}
           ${relationScope.where ? `${relationScope.where} AND` : "WHERE"}
             m.author_bot = 0
             AND COALESCE(m.channel_id, '') <> ''
           GROUP BY m.channel_id
           ORDER BY total_messages DESC, m.channel_id ASC
           LIMIT 8
         ),
         ranked_authors AS (
           SELECT m.channel_id AS channel_id,
                  m.author_id AS author_id,
                  COUNT(*) AS cnt,
                  ROW_NUMBER() OVER (
                    PARTITION BY m.channel_id
                    ORDER BY COUNT(*) DESC, m.author_id ASC
                  ) AS rn
           FROM ${relationScope.from}
           ${relationScope.where ? `${relationScope.where} AND` : "WHERE"}
             m.author_bot = 0
             AND COALESCE(m.author_id, '') <> ''
             AND m.channel_id IN (SELECT channel_id FROM channel_totals)
           GROUP BY m.channel_id, m.author_id
         )
         SELECT ct.channel_id AS channel_id,
                ct.channel_name AS channel_name,
                ct.total_messages AS total_messages,
                ra.author_id AS author_id,
                ra.cnt AS cnt
         FROM channel_totals ct
         JOIN ranked_authors ra ON ra.channel_id = ct.channel_id AND ra.rn <= 3
         ORDER BY ct.total_messages DESC, ct.channel_id ASC, ra.rn ASC`
      )
      .all(...relationScope.params, ...relationScope.params) as Array<
      Record<string, unknown>
    >;

    const cliqueMap = new Map<
      string,
      { channel_id: string; channel_name: string; total_messages: number; regulars: CheckpointAuthor[] }
    >();
    for (const row of cliqueRows) {
      const chId = sqlValue(row.channel_id);
      const aId = sqlValue(row.author_id);
      const chTotal = asNumber(row.total_messages);
      const cnt = asNumber(row.cnt);
      if (!chId || !aId || chTotal <= 0) continue;
      let clique = cliqueMap.get(chId);
      if (!clique) {
        clique = {
          channel_id: chId,
          channel_name: sqlValue(row.channel_name) || chId,
          total_messages: chTotal,
          regulars: [],
        };
        cliqueMap.set(chId, clique);
      }
      clique.regulars.push(toAuthor(aId, cnt, chTotal));
    }

    const channelCliques: CheckpointChannelClique[] = [...cliqueMap.values()].map(
      (clique) => {
        const topSum = clique.regulars.reduce((sum, reg) => sum + reg.count, 0);
        return {
          channel_id: clique.channel_id,
          channel_name: clique.channel_name,
          total_messages: clique.total_messages,
          regulars: clique.regulars,
          concentration:
            clique.total_messages > 0
              ? Math.min(1, round2(topSum / clique.total_messages))
              : 0,
        };
      }
    );

    socialExtras = {
      inseparable_duos: mutualPairs.slice(0, 5),
      one_sided_crushes: oneSidedPairs.slice(0, 5),
      channel_cliques: channelCliques,
    };

    // 7f. Extras: chronotype, chat_dna, cursed_hours, milestones.
    let peakWindowStart = 0;
    let peakWindowSum = -1;
    let quietWindowStart = 0;
    let quietWindowSum = Number.POSITIVE_INFINITY;
    for (let h = 0; h < 24; h += 1) {
      const winSum =
        hourly24[h] +
        hourly24[(h + 1) % 24] +
        hourly24[(h + 2) % 24] +
        hourly24[(h + 3) % 24];
      if (winSum > peakWindowSum) {
        peakWindowSum = winSum;
        peakWindowStart = h;
      }
      if (winSum < quietWindowSum) {
        quietWindowSum = winSum;
        quietWindowStart = h;
      }
    }
    const peakMid = (peakWindowStart + 2) % 24;
    let chronotypeId: CheckpointExtras["chronotype"]["id"] = "daywalker";
    let chronotypeTitle = "Daywalker";
    if (peakMid >= 5 && peakMid < 10) {
      chronotypeId = "dawn-patrol";
      chronotypeTitle = "Dawn Patrol";
    } else if (peakMid >= 10 && peakMid < 17) {
      chronotypeId = "daywalker";
      chronotypeTitle = "Daywalker";
    } else if (peakMid >= 17 && peakMid < 21) {
      chronotypeId = "sunset-crew";
      chronotypeTitle = "Sunset Crew";
    } else if (peakMid >= 21 || peakMid < 1) {
      chronotypeId = "midnight-goblin";
      chronotypeTitle = "Midnight Goblin";
    } else {
      chronotypeId = "vampire-shift";
      chronotypeTitle = "Vampire Shift";
    }

    let ghostTownHour = 0;
    let ghostTownMin = hourly24[0];
    for (let h = 1; h < 24; h += 1) {
      if (hourly24[h] < ghostTownMin) {
        ghostTownMin = hourly24[h];
        ghostTownHour = h;
      }
    }

    const paceRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM ${filter.from}${filter.where}
         GROUP BY substr(m.timestamp, 1, 16)
         ORDER BY cnt DESC
         LIMIT 1`
      )
      .get(...filter.params) as { cnt?: number } | undefined;

    const MILESTONE_THRESHOLDS = [
      1, 100, 1000, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000,
    ];
    const milestones: Array<{
      threshold: number;
      message: CheckpointHighlightMessage;
    }> = [];
    const firstHighlight = toHighlightMessage(firstRow);
    const milestoneStmt = db.prepare(
      `SELECT ${highlightCols}
       FROM ${filter.from}${filter.where}
       ORDER BY m.timestamp ASC, m.id ASC
       LIMIT 1 OFFSET ?`
    );
    for (const threshold of MILESTONE_THRESHOLDS) {
      if (threshold > stats.total) break;
      if (threshold === 1) {
        if (firstHighlight) {
          milestones.push({ threshold, message: firstHighlight });
        }
      } else {
        const mRow = milestoneStmt.get(...filter.params, threshold - 1) as
          | Record<string, unknown>
          | undefined;
        const msg = toHighlightMessage(mRow);
        if (msg) milestones.push({ threshold, message: msg });
      }
    }

    extras = {
      chronotype: {
        id: chronotypeId,
        title: chronotypeTitle,
        peak_window: `${pad2(peakWindowStart)}:00–${pad2(peakWindowStart + 4)}:00`,
        hourly_24: hourly24,
      },
      chat_dna: {
        verbosity: clampScore((stats.average_length / 180) * 100),
        nocturnal: clampScore((stats.night_share / 0.4) * 100),
        social: clampScore((stats.reply_rate / 0.4) * 100),
        expressive: clampScore(
          (stats.reactions / stats.total) * 50 +
            laughSignature.rate * 150 +
            capsRate * 100
        ),
        multimedia: clampScore(((mediaRate + stats.link_rate) / 0.4) * 100),
      },
      cursed_hours: {
        most_chaotic_minute_pace: asNumber(paceRow?.cnt),
        ghost_town_hour: ghostTownHour,
        sleep_window: `${pad2(quietWindowStart)}:00–${pad2(quietWindowStart + 4)}:00`,
      },
      milestones,
    };
  }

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
    superlatives,
    dynamics,
    time_records: timeRecords,
    content_gems: contentGems,
    social_extras: socialExtras,
    extras,
  };

  lruSet(checkpointCache, cacheKey, result);
  return result;
}
