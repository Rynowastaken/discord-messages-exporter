#!/usr/bin/env node
/**
 * Local web console for discord-messages-exporter.
 *
 * Serves the built React app and a small JSON API that runs the exporter
 * in-process. Jobs keep their work directory under web/runs/<id>/work, so
 * stopping and resuming uses the exporter's own done markers.
 *
 * The Discord token is read from DISCORD_TOKEN or from the job request. It is
 * held only in memory for the life of the job and is never written to disk,
 * logged, or included in API responses.
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  createWriteStream,
  realpathSync,
} from "node:fs";
import {
  access,
  copyFile,
  cp,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  brotliCompress,
  brotliCompressSync,
  constants as zlibConstants,
  createBrotliCompress,
  createGzip,
  gzip,
  gzipSync,
} from "node:zlib";
import { DIST_DIR, DIST_SHARE_DIR, RUNS_DIR } from "./paths.js";
import {
  clearStoredToken,
  initTokenStorage,
  readStoredToken,
  writeStoredToken,
} from "./token-store.js";
import {
  applyChannelNames,
  closeExportCaches,
  CONTENT_KINDS,
  discardImport,
  ensureIndexed,
  finalizeImport,
  getExport,
  getExportDirectory,
  getExportKind,
  getExportSourcePath,
  getUnresolvedChannelIds,
  hideJobExport,
  listExports,
  prepareImport,
  queryCheckpoint,
  queryFacets,
  queryMessage,
  queryMessages,
  queryStats,
  refreshExport,
  refreshExports,
  reindexExport,
  removeImport,
  type CheckpointData,
  type ExportFilters,
  type MessageContentKind,
} from "./exports.js";
import {
  DiscordClient,
  DiscordError,
  type DiscordChannel,
  type DiscordGuild,
  type DiscordUser,
} from "../src/api.js";
import { mergeLines, type AssemblyResult } from "../src/assemble.js";
import {
  Crawler,
  discoverAuthor,
  type AuthorInfo,
  type CrawlConfig,
  type CrawlReport,
  type CrawlStats,
} from "../src/crawl.js";
import {
  parseDate,
  snowflakeAt,
  splitRanges,
  StopSignal,
  toSnowflake,
} from "../src/util.js";
import { VERSION } from "../src/version.js";
import {
  configuredOutputDir,
  currentSettings,
  getBackgroundInfo,
  loadSettings,
  MAX_SETTINGS_BODY,
  saveSettings,
} from "./settings.js";
import { checkForUpdates } from "./updates.js";
import { listDirectories } from "./fs-browser.js";
import { buildLogDump, installLogCapture } from "./log-buffer.js";
import {
  downloadExportAttachments,
  readAttachmentManifest,
  type AttachmentDownloadStats,
} from "../src/attachments.js";

let storedToken: { token: string; isBot: boolean } | null = null;

function isTruthyEnv(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

/** Strip an accidental leading "Bot " prefix when a bot token is pasted/configured. */
export function normalizeToken(raw: string, isBot: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return isBot ? trimmed.replace(/^bot\s+/i, "").trim() : trimmed;
}

function environmentBotToken(): string {
  return normalizeToken(process.env.DISCORD_BOT_TOKEN ?? "", true);
}

function environmentTokenIsBot(): boolean {
  if (environmentBotToken()) return true;
  if ((process.env.DISCORD_TOKEN_TYPE ?? "").trim().toLowerCase() === "bot") {
    return true;
  }
  return (
    isTruthyEnv(process.env.DISCORD_TOKEN_IS_BOT) ||
    isTruthyEnv(process.env.DISCORD_IS_BOT) ||
    isTruthyEnv(process.env.DISCORD_BOT)
  );
}

function environmentToken(): string {
  const botToken = environmentBotToken();
  if (botToken) return botToken;
  const raw = (process.env.DISCORD_TOKEN ?? "").trim();
  if (!raw) return "";
  return normalizeToken(raw, environmentTokenIsBot());
}

function serverToken(): string {
  return environmentToken() || storedToken?.token || "";
}

function serverTokenIsBot(): boolean {
  return environmentToken() ? environmentTokenIsBot() : storedToken?.isBot ?? false;
}

function tokenSource(): "env" | "stored" | "none" {
  if (environmentToken()) return "env";
  return storedToken ? "stored" : "none";
}
const MAX_JOBS = 25;
const MAX_BODY = 64 * 1024;
const MAX_EXPORT_BYTES = Math.max(
  1,
  Number(
    process.env.DISCORD_MESSAGES_EXPORTER_MAX_BYTES ??
      process.env.DISCORD_AUTHOR_EXPORT_MAX_BYTES
  ) || 2 * 1024 * 1024 * 1024
);
const TERMINAL = new Set([
  "done",
  "partial",
  "failed",
  "stopped",
  "empty",
]);
const ACTIVE = new Set(["queued", "resolving", "running", "stopping"]);
const MODES = new Set(["author", "channel", "server"]);
const TEXT_CHANNEL_TYPES = new Set([0, 5]);

export type ClientFactory = (
  token: string,
  options: { rate?: number; isBot?: boolean }
) => DiscordClient;

let clientFactory: ClientFactory = (token, options) =>
  new DiscordClient(token, options);

/** Replace the Discord client constructor. Tests use this; production does not. */
export function setClientFactory(factory: ClientFactory | null): void {
  clientFactory =
    factory ??
    ((token, options) => new DiscordClient(token, options));
}

function createClient(
  token: string,
  options: { rate?: number; isBot?: boolean }
): DiscordClient {
  return clientFactory(token, options);
}

type Mode = "author" | "channel" | "server";
type Json = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function text(value: unknown): string {
  return value === null || value === undefined
    ? ""
    : String(value).trim();
}

function asInt(
  value: unknown,
  fallback: number,
  low: number,
  high: number
): number {
  const number =
    typeof value === "number" ? value : Number.parseInt(text(value), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(low, Math.min(high, Math.trunc(number)));
}

function asFloat(
  value: unknown,
  fallback: number,
  low: number,
  high: number
): number {
  const number =
    typeof value === "number" ? value : Number.parseFloat(text(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.max(low, Math.min(high, number));
}

function round(value: number, digits = 1): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

interface JobStatsPayload extends Json {
  ranges_total: number;
  ranges_done: number;
  pages: number;
  messages_scanned: number;
  messages_matched: number;
  rate_limited: number;
  elapsed: number;
  pages_per_second: number;
  errors: number;
}

function statsPayload(stats: CrawlStats): JobStatsPayload {
  return {
    ranges_total: stats.rangesTotal,
    ranges_done: stats.rangesDone,
    pages: stats.pages,
    messages_scanned: stats.messagesScanned,
    messages_matched: stats.messagesMatched,
    rate_limited: stats.rateLimited,
    elapsed: round(stats.elapsed, 1),
    pages_per_second: round(stats.pagesPerSecond, 2),
    errors: stats.errors.length,
  };
}

interface ChannelOption {
  id: string;
  name: string;
}

/** Guild channels that carry ordinary message history, in display order. */
export function textChannels(channels: DiscordChannel[] | null | undefined): ChannelOption[] {
  const selected: Array<ChannelOption & { position: number }> = [];
  for (const channel of channels ?? []) {
    const kind = Number(channel.type ?? -1);
    if (!TEXT_CHANNEL_TYPES.has(kind)) continue;
    const channelId = text(channel.id);
    if (!channelId) continue;
    const position = Number(channel.position ?? 0);
    selected.push({
      id: channelId,
      name: text(channel.name) || channelId,
      position: Number.isFinite(position) ? position : 0,
    });
  }
  selected.sort((a, b) =>
    a.position === b.position
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.position - b.position
  );
  return selected.map((channel) => ({
    id: channel.id,
    name: channel.name,
  }));
}

function guildIconUrl(
  guildId: string,
  iconHash: string | null | undefined,
  size = 64
): string | null {
  if (!iconHash) return null;
  const extension = iconHash.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/icons/${guildId}/${iconHash}.${extension}?size=${size}`;
}

function userAvatarUrl(
  userId: string,
  avatarHash: string | null | undefined,
  size = 64
): string {
  if (!avatarHash) {
    let index = 0;
    try {
      index = Number((toSnowflake(userId) >> 22n) % 6n);
    } catch {
      index = 0;
    }
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
  }
  const extension = avatarHash.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.${extension}?size=${size}`;
}

function authorInfoPayload(info: AuthorInfo): Json {
  return {
    total_results: info.totalResults,
    first_timestamp: info.firstTimestamp,
    first_id: info.firstId,
    last_timestamp: info.lastTimestamp,
    last_id: info.lastId,
  };
}

interface JobConfig {
  mode: Mode;
  channel: string;
  author: string;
  server: string;
  since: string;
  until: string;
  ranges: number;
  workers: number;
  rate: number;
  include_attachments: boolean;
  download_attachments: boolean;
  check_total: boolean;
  is_bot: boolean;
  output_dir: string;
}

interface ChannelPlan {
  id: string;
  name: string;
  lo: bigint;
  hi: bigint;
  ranges: number;
  range_count: number;
}

interface ChannelState extends ChannelOption {
  status: string;
  ranges_total: number;
  ranges_done: number;
  pages: number;
  matched: number;
  scanned: number;
}

interface RangePayload {
  index: number;
  lo: string | null;
  hi: string | null;
  pages: number;
  matched: number;
  share?: number;
}

interface ThroughputSample {
  t: number;
  pages: number;
}

export const SERVER_MANIFEST_VERSION = 1;
export const SERVER_MANIFEST_FILENAME = "server-manifest.json";

export interface ServerManifestChannel {
  id: string;
  name: string;
  lo: string;
  hi: string;
  ranges: number;
  range_count: number;
  status: string;
  ranges_done: number;
  pages: number;
  matched: number;
  scanned: number;
  output_file: string | null;
  error?: string | null;
}

export interface ServerManifest {
  version: 1;
  mode: "server";
  guildId: string;
  guildName: string | null;
  since: string;
  until: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  interruptedReason: string | null;
  channels: ServerManifestChannel[];
}

export async function loadServerManifest(
  manifestPath: string
): Promise<ServerManifest | null> {
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(
      `Could not read ${SERVER_MANIFEST_FILENAME}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Corrupt ${SERVER_MANIFEST_FILENAME}: invalid JSON (${
        err instanceof Error ? err.message : String(err)
      })`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Corrupt ${SERVER_MANIFEST_FILENAME}: expected a JSON object`
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== SERVER_MANIFEST_VERSION) {
    throw new Error(
      `Unsupported ${SERVER_MANIFEST_FILENAME} version: expected ${SERVER_MANIFEST_VERSION}, got ${String(obj.version)}`
    );
  }
  if (obj.mode !== "server") {
    throw new Error(
      `Corrupt ${SERVER_MANIFEST_FILENAME}: expected mode "server", got ${String(obj.mode)}`
    );
  }
  if (typeof obj.guildId !== "string" || !obj.guildId.trim()) {
    throw new Error(
      `Corrupt ${SERVER_MANIFEST_FILENAME}: missing guildId`
    );
  }
  if (!Array.isArray(obj.channels)) {
    throw new Error(
      `Corrupt ${SERVER_MANIFEST_FILENAME}: channels must be an array`
    );
  }
  for (let i = 0; i < obj.channels.length; i += 1) {
    const entry = obj.channels[i] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] is not an object`
      );
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] is missing id`
      );
    }
    if (typeof entry.name !== "string") {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] is missing name`
      );
    }
    if (typeof entry.status !== "string" || !entry.status) {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] is missing status`
      );
    }
    try {
      toSnowflake(String(entry.lo ?? ""));
      toSnowflake(String(entry.hi ?? ""));
    } catch {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] has invalid lo/hi bounds`
      );
    }
    if (
      !Number.isInteger(entry.ranges) ||
      (entry.ranges as number) < 1 ||
      !Number.isInteger(entry.range_count) ||
      (entry.range_count as number) < 1
    ) {
      throw new Error(
        `Corrupt ${SERVER_MANIFEST_FILENAME}: channels[${i}] has invalid range counts`
      );
    }
  }
  return obj as unknown as ServerManifest;
}

async function saveServerManifest(
  manifestPath: string,
  manifest: ServerManifest
): Promise<void> {
  const tmpPath = `${manifestPath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(manifest, null, 2), "utf8");
  await rename(tmpPath, manifestPath);
}

function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof DiscordError) return err.status === 401;
  if (Array.isArray(err)) {
    return err.some((item) => isUnauthorizedError(item));
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bHTTP 401\b|\b401\b.*Unauthorized/i.test(msg);
}

function isForbiddenError(err: unknown): boolean {
  if (err instanceof DiscordError) return err.status === 403;
  if (Array.isArray(err)) {
    return err.some((item) => isForbiddenError(item));
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bHTTP 403\b|Missing Access|Missing Permissions/i.test(msg);
}

export class Job {
  readonly id: string;
  readonly createdAt: string;
  readonly config: JobConfig;
  readonly jobDir: string;
  readonly workdir: string;
  readonly outPath: string;

  token: string;
  tokenSource: "request" | "server" | "none";
  status = "queued";
  stage = "queued";
  channel: { id: string; name: string | null } | null = null;
  guild: { id: string; name: string | null } | null = null;
  author: {
    id: string | null;
    username: string | null;
    global_name: string | null;
  } | null = null;
  channels: ChannelState[] = [];
  info: Json | null = null;
  stats: JobStatsPayload | Json = {};
  ranges: RangePayload[] = [];
  throughput: ThroughputSample[] = [];
  assembly: Json | null = null;
  attachmentDownload: AttachmentDownloadStats | null = null;
  attachmentError: string | null = null;
  savedTo: string | null = null;
  saveError: string | null = null;
  error: string | null = null;
  errors: string[] = [];
  tokenDeath = false;
  interruptedReason: string | null = null;
  startedAt: string | null = null;
  finishedAt: string | null = null;
  stopSignal = new StopSignal();

  private running = false;
  private client: DiscordClient | null = null;
  private plannedRanges = 0;
  private runStartPages = 0;
  private runStarted = 0;
  private throughputCompactAt = 900;
  private finalChannels = new Set<string>();
  private rangesRefreshing = false;
  private multiRefreshing = false;
  private outputSizeBytes: number | null = null;
  private doneMarkerCache = new Map<string, RangePayload>();

  constructor(payload: Json) {
    this.id = randomBytes(6).toString("hex");
    this.createdAt = nowIso();
    let mode = text(payload.mode || "author").toLowerCase();
    if (!MODES.has(mode)) mode = "author";
    const selectedMode = mode as Mode;
    const rawToken = text(payload.token);
    const isBot = rawToken ? Boolean(payload.is_bot ?? false) : serverTokenIsBot();
    const token = normalizeToken(rawToken, isBot);
    this.config = {
      mode: selectedMode,
      channel: text(payload.channel),
      author:
        selectedMode === "author" ? text(payload.author) : "",
      server:
        selectedMode === "server" ? text(payload.server) : "",
      since: text(payload.since),
      until: text(payload.until),
      ranges: asInt(payload.ranges, 140, 1, 1000),
      workers: asInt(payload.workers, 4, 1, 32),
      rate: asFloat(payload.rate, 3.0, 0.5, 10.0),
      include_attachments: Boolean(payload.include_attachments ?? true),
      download_attachments: Boolean(payload.download_attachments ?? false),
      check_total: Boolean(payload.check_total ?? false),
      output_dir: configuredOutputDir(),
      // The server token's type is configured once; a pasted token declares
      // its own type. Never guess from the token's shape.
      is_bot: isBot,
    };
    if (selectedMode === "server") this.config.channel = "";
    this.token = token;
    this.tokenSource = token
      ? "request"
      : serverToken()
        ? "server"
        : "none";
    this.jobDir = join(RUNS_DIR, this.id);
    this.workdir = join(this.jobDir, "work");
    this.outPath = join(this.jobDir, "messages.json");
  }

  // --------------------------------------------------------------- helpers

  private async rangesSnapshot(): Promise<RangePayload[]> {
    const doneDir = join(this.workdir, "done");
    let names: string[];
    try {
      names = await readdir(doneDir);
    } catch {
      return [];
    }
    const items: RangePayload[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".done")).sort()) {
      const cached = this.doneMarkerCache.get(name);
      if (cached) {
        items.push({ ...cached });
        continue;
      }
      try {
        const data = JSON.parse(
          await readFile(join(doneDir, name), "utf8")
        ) as Json;
        const parsed: RangePayload = {
          index: asInt(data.index ?? data.idx, items.length, 0, 1_000_000),
          lo: data.lo === undefined ? null : text(data.lo),
          hi: data.hi === undefined ? null : text(data.hi),
          pages: asInt(data.pages, 0, 0, 100_000_000),
          matched: asInt(data.matched, 0, 0, 100_000_000),
        };
        this.doneMarkerCache.set(name, parsed);
        items.push({ ...parsed });
      } catch {
        // A corrupt marker is ignored, exactly as in the crawler.
      }
    }
    items.sort((a, b) => a.index - b.index);
    const peak = Math.max(1, ...items.map((item) => item.pages));
    for (const item of items) {
      item.share = round(item.pages / peak, 4);
    }
    return items;
  }

  private async refreshRanges(): Promise<void> {
    if (this.rangesRefreshing) return;
    this.rangesRefreshing = true;
    try {
      this.ranges = await this.rangesSnapshot();
    } finally {
      this.rangesRefreshing = false;
    }
  }

  private pushThroughput(elapsed: number, pages: number): void {
    const rounded = round(elapsed, 1);
    const last = this.throughput[this.throughput.length - 1];
    if (!last || rounded - last.t >= 1) {
      this.throughput.push({ t: rounded, pages });
      if (this.throughput.length > this.throughputCompactAt) {
        // Keep 1-second resolution for the most recent 600 samples and one
        // end-of-minute sample for every earlier minute so perMinute() never
        // loses prior cumulative baselines on long exports.
        const splitAt = this.throughput.length - 600;
        const byMinute = new Map<number, ThroughputSample>();
        for (let i = 0; i < splitAt; i += 1) {
          const sample = this.throughput[i];
          byMinute.set(Math.floor(sample.t / 60), sample);
        }
        this.throughput = [
          ...byMinute.values(),
          ...this.throughput.slice(splitAt),
        ];
        this.throughputCompactAt = this.throughput.length + 300;
      }
    }
  }

  private onProgress = (stats: CrawlStats): void => {
    this.stats = statsPayload(stats);
    this.pushThroughput(stats.elapsed, stats.pages);
    void this.refreshRanges();
  };

  private eta(): number | null {
    const stats = this.stats as Partial<JobStatsPayload>;
    const done = stats.ranges_done ?? 0;
    const total = stats.ranges_total ?? 0;
    const pages = stats.pages ?? 0;
    const rate = stats.pages_per_second ?? 0;
    if (!done || !total || !pages || !rate) return null;
    const pagesLeft = (total - done) * (pages / Math.max(done, 1));
    return round(pagesLeft / rate, 1);
  }

  downloadName(): string {
    if (this.config.mode === "channel") {
      return `messages_channel_${this.config.channel}.json`;
    }
    if (this.config.mode === "server") {
      return `messages_server_${this.config.server}.json`;
    }
    return `messages_${this.config.author}.json`;
  }

  private channelWorkdir(channelId: string): string {
    return join(this.workdir, channelId);
  }

  private async computeMulti(): Promise<JobStatsPayload> {
    let pages = 0;
    let scanned = 0;
    let matched = 0;
    let done = 0;
    for (const channel of this.channels) {
      let channelDone: number;
      let channelPages: number;
      let channelMatched: number;
      let channelScanned: number;
      if (this.finalChannels.has(channel.id)) {
        channelDone = channel.ranges_done || 0;
        channelPages = channel.pages || 0;
        channelMatched = channel.matched || 0;
        channelScanned = channel.scanned || 0;
      } else {
        channelDone = 0;
        channelPages = 0;
        channelMatched = 0;
        channelScanned = 0;
        const doneDir = join(this.channelWorkdir(channel.id), "done");
        try {
          const names = (await readdir(doneDir)).filter((entry) =>
            entry.endsWith(".done")
          );
          const markers = await Promise.all(
            names.map(async (name) => {
              try {
                return JSON.parse(
                  await readFile(join(doneDir, name), "utf8")
                ) as Json;
              } catch {
                return null;
              }
            })
          );
          for (const marker of markers) {
            if (!marker) continue;
            channelDone += 1;
            channelPages += asInt(marker.pages, 0, 0, 100_000_000);
            channelMatched += asInt(marker.matched, 0, 0, 100_000_000);
            channelScanned += asInt(marker.scanned, 0, 0, 100_000_000);
          }
        } catch {
          // No done directory yet.
        }
        channel.ranges_done = channelDone;
        channel.pages = channelPages;
        channel.matched = channelMatched;
        channel.scanned = channelScanned;
      }
      done += channelDone;
      pages += channelPages;
      matched += channelMatched;
      scanned += channelScanned;
    }
    const elapsed = this.runStarted
      ? Math.max(0, (performance.now() - this.runStarted) / 1000)
      : 0;
    const fresh = Math.max(0, pages - this.runStartPages);
    return {
      ranges_total: this.plannedRanges,
      ranges_done: done,
      pages,
      messages_scanned: scanned,
      messages_matched: matched,
      rate_limited: this.client?.rateLimited ?? 0,
      elapsed: round(elapsed, 1),
      pages_per_second: elapsed ? round(fresh / elapsed, 2) : 0,
      errors: this.errors.length,
      channels_total: this.channels.length,
      channels_done: this.channels.filter(
        (channel) =>
          channel.status === "done" || channel.status === "empty"
      ).length,
    } as JobStatsPayload;
  }

  private async refreshMulti(): Promise<void> {
    if (this.multiRefreshing) return;
    this.multiRefreshing = true;
    try {
      const snapshot = await this.computeMulti();
      this.stats = snapshot;
      this.pushThroughput(
        snapshot.elapsed,
        Math.max(0, snapshot.pages - this.runStartPages)
      );
    } finally {
      this.multiRefreshing = false;
    }
  }

  asDict(full = true): Json {
    let output: Json | null = null;
    if (
      (this.status === "done" || this.status === "partial") &&
      this.outputSizeBytes !== null
    ) {
      output = {
        download_url: `/api/jobs/${this.id}/download`,
        download_name: this.downloadName(),
        size_bytes: this.outputSizeBytes,
      };
    }
    const payload: Json = {
      id: this.id,
      status: this.status,
      stage: this.stage,
      mode: this.config.mode,
      created_at: this.createdAt,
      started_at: this.startedAt,
      finished_at: this.finishedAt,
      config: { ...this.config },
      token_source: this.tokenSource,
      channel: this.channel,
      guild: this.guild,
      author: this.author,
      info: this.info,
      stats: { ...this.stats },
      eta_seconds: this.eta(),
      assembly: this.assembly,
      attachment_download: this.attachmentDownload,
      attachment_error: this.attachmentError,
      saved_to: this.savedTo,
      save_error: this.saveError,
      error: this.error,
      errors: this.errors.slice(0, 20),
      token_death: this.tokenDeath,
      interrupted_reason: this.interruptedReason,
      no_access_channels: this.channels.filter(
        (channel) => channel.status === "no_access"
      ).length,
      output,
    };
    if (full) {
      payload.ranges = this.ranges.map((item) => ({ ...item }));
      payload.throughput = this.throughput.map((item) => ({ ...item }));
      payload.channels = this.channels.map((channel) => ({ ...channel }));
    }
    return payload;
  }

  // ------------------------------------------------------------------- run

  start(): void {
    void this.run();
  }

  resume(override?: { token?: string; isBot?: boolean }): boolean {
    if (this.running) return false;
    if (override?.token) {
      const isBot = Boolean(override.isBot ?? false);
      this.token = normalizeToken(override.token, isBot);
      this.config.is_bot = isBot;
      this.tokenSource = "request";
    } else if (override && serverToken()) {
      this.config.is_bot = serverTokenIsBot();
      this.tokenSource = "server";
    }
    this.stopSignal = new StopSignal();
    this.status = "queued";
    this.stage = "queued";
    this.error = null;
    this.errors = [];
    this.tokenDeath = false;
    this.interruptedReason = null;
    this.assembly = null;
    this.outputSizeBytes = null;
    this.attachmentDownload = null;
    this.attachmentError = null;
    this.savedTo = null;
    this.saveError = null;
    this.finishedAt = null;
    this.throughput = [];
    this.throughputCompactAt = 900;
    this.doneMarkerCache.clear();
    console.log(`[job ${this.id}] resuming · ${this.label()}`);
    this.start();
    return true;
  }

  stop(): boolean {
    if (!["queued", "resolving", "running"].includes(this.status)) {
      return false;
    }
    this.stopSignal.set();
    this.status = "stopping";
    return true;
  }

  private checkStop(): boolean {
    if (!this.stopSignal.isSet()) return false;
    this.status = "stopped";
    this.stage = "stopped";
    this.error =
      "Stopped. Progress is kept; resume to fetch only the missing ranges.";
    return true;
  }

  private bounds(channelId: string): [bigint, bigint] {
    // A channel's own snowflake predates every message in it, so it is a safe
    // lower bound when no ``since`` is set.
    const channelSnowflake = toSnowflake(channelId);
    const loId = this.config.since
      ? maxBigInt(snowflakeAt(parseDate(this.config.since)), channelSnowflake)
      : channelSnowflake;
    const hiId = this.config.until
      ? snowflakeAt(parseDate(this.config.until))
      : snowflakeAt(new Date());
    return [loId, hiId];
  }

  private recordAssembly(result: AssemblyResult): void {
    this.outputSizeBytes = result.sizeBytes;
    this.assembly = {
      total: result.total,
      wrong_author: result.wrongAuthor,
      attachments: result.attachments,
      size_bytes: result.sizeBytes,
      oldest_timestamp: result.oldestTimestamp,
      newest_timestamp: result.newestTimestamp,
      duplicate_ids: result.duplicateIds,
    };
  }

  private crawlConfig(options: {
    channelId: string;
    loId: bigint;
    hiId: bigint;
    workdir: string;
    outPath: string;
    channelName: string | null;
    lineOutput?: boolean;
    ranges?: number;
  }): CrawlConfig {
    return {
      channelId: options.channelId,
      authorId:
        this.config.mode === "author" ? this.config.author : null,
      loId: options.loId,
      hiId: options.hiId,
      workdir: options.workdir,
      outPath: options.outPath,
      guildId: this.guild?.id ?? null,
      channelName: options.channelName,
      guildName: this.guild?.name ?? null,
      ranges: options.ranges ?? this.config.ranges,
      workers: this.config.workers,
      rate: this.config.rate,
      includeAttachments: this.config.include_attachments,
      downloadAttachments: this.config.download_attachments,
      keepIds: this.config.check_total,
      lineOutput: options.lineOutput ?? false,
      mode: this.config.mode,
    };
  }

  /** Avoid empty slices when the window is narrower than the range count. */
  private rangeCount(loId: bigint, hiId: bigint): number {
    const span = hiId - loId;
    const requested = BigInt(this.config.ranges);
    const wanted = span < requested ? span : requested;
    return Number(wanted < 1n ? 1n : wanted);
  }

  /** Scale per-channel ranges in server mode unless a prior crawl.json exists. */
  private async serverRangeCount(
    channelId: string,
    loId: bigint,
    hiId: bigint,
    channelCount: number
  ): Promise<number> {
    const base = this.rangeCount(loId, hiId);
    try {
      const manifestRaw = await readFile(
        join(this.channelWorkdir(channelId), "crawl.json"),
        "utf8"
      );
      const manifest = JSON.parse(manifestRaw) as { ranges?: number };
      if (
        Number.isInteger(manifest.ranges) &&
        manifest.ranges! > 0 &&
        manifest.ranges! <= 1000
      ) {
        return manifest.ranges!;
      }
    } catch {
      // No prior crawl.json — size ranges from span and channel count.
    }
    const spanMs = Number((hiId - loId) >> 22n);
    const days = Math.max(1, spanMs / 86_400_000);
    const bySpan = Math.max(4, Math.ceil(days / 3));
    const perChannelCap =
      channelCount >= 25
        ? Math.max(16, Math.ceil(2400 / channelCount))
        : base;
    return Math.max(1, Math.min(base, bySpan, perChannelCap));
  }

  private async attachChannel(client: DiscordClient): Promise<DiscordChannel> {
    const channel = await client.channel(this.config.channel);
    const guildId = text(channel.guild_id);
    let guildName: string | null = null;
    if (guildId) {
      try {
        guildName = (await client.guild(guildId)).name ?? null;
      } catch (err) {
        if (!(err instanceof DiscordError)) throw err;
      }
    }
    this.channel = {
      id: this.config.channel,
      name: channel.name ?? null,
    };
    this.guild = { id: guildId, name: guildName };
    return channel;
  }

  private async finishSingle(
    report: CrawlReport,
    emptyMessage: string
  ): Promise<void> {
    this.stats = statsPayload(report.stats);
    await this.refreshRanges();
    if (this.stopSignal.isSet()) {
      this.status = "stopped";
      this.stage = "stopped";
      this.error =
        "Stopped. Progress is kept; resume to fetch only the missing ranges.";
      return;
    }
    if (report.stats.errors.length) {
      this.status = "partial";
      this.stage = "partial";
      this.errors = report.stats.errors.slice(0, 20);
      if (isUnauthorizedError(report.stats.errors)) {
        this.tokenDeath = true;
        this.interruptedReason = "token_expired";
        this.error =
          "Discord invalidated the token (HTTP 401 Unauthorized) mid-crawl. " +
          "Completed range progress is saved — connect a new Bot Token and click Resume.";
      } else {
        this.error =
          `${report.stats.errors.length} range(s) failed. Resume to retry ` +
          "only those ranges.";
      }
      return;
    }
    if (report.empty) {
      this.status = "empty";
      this.stage = "empty";
      this.error = emptyMessage;
      return;
    }
    if (!report.assembly) {
      this.status = "failed";
      this.stage = "failed";
      this.error = "Crawl finished without an assembly result.";
      return;
    }
    this.recordAssembly(report.assembly);
    if (!(await this.archiveAttachments())) return;
    await this.saveExportCopy();
    this.status = "done";
    this.stage = "done";
  }

  private async archiveAttachments(): Promise<boolean> {
    if (!this.config.download_attachments) return true;
    this.stage = "attachments";
    this.attachmentError = null;
    try {
      this.attachmentDownload = await downloadExportAttachments({
        sourcePath: this.outPath,
        outDir: join(this.jobDir, "attachments"),
        isStopped: () => this.stopSignal.isSet(),
        onProgress: (progress) => {
          this.attachmentDownload = progress;
        },
      });
      if (this.attachmentDownload.failed > 0) {
        this.attachmentError =
          `${this.attachmentDownload.failed} attachment(s) could not be ` +
          "downloaded. The JSON export is still complete.";
      }
    } catch (err) {
      this.attachmentError =
        `attachments: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (this.stopSignal.isSet()) {
      this.status = "stopped";
      this.stage = "stopped";
      this.error =
        "Stopped while archiving attachments. Resume to finish the files.";
      return false;
    }
    return true;
  }

  private exportLabel(): string {
    const raw =
      this.config.mode === "server"
        ? this.guild?.name || `server ${this.config.server}`
        : this.config.mode === "channel"
          ? this.channel?.name || `channel ${this.config.channel}`
          : [
              this.author?.global_name ||
                this.author?.username ||
                this.config.author,
              this.channel?.name,
            ]
              .filter(Boolean)
              .join(" - ");
    return (
      raw
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 90)
        .replace(/[. ]+$/, "") || `export ${this.id}`
    );
  }

  private async freeOutputDirectory(root: string, label: string): Promise<string> {
    for (let index = 0; index < 1000; index += 1) {
      const name = index === 0 ? label : `${label} (${index + 1})`;
      const candidate = join(root, name);
      try {
        await access(candidate);
      } catch {
        return candidate;
      }
    }
    return join(root, `${label} ${this.id}`);
  }

  private async saveExportCopy(): Promise<void> {
    if (!this.config.output_dir) return;
    this.stage = "saving";
    try {
      const folder = await this.freeOutputDirectory(
        this.config.output_dir,
        this.exportLabel()
      );
      await mkdir(folder, { recursive: true });
      await copyFile(this.outPath, join(folder, "messages.json"));
      const attachmentDir = join(this.jobDir, "attachments");
      if (this.config.download_attachments) {
        let hasAttachments = false;
        try {
          await access(attachmentDir);
          hasAttachments = true;
        } catch {
          hasAttachments = false;
        }
        if (hasAttachments) {
          await cp(attachmentDir, join(folder, "attachments"), {
            recursive: true,
          });
        }
      }
      this.savedTo = folder;
      this.saveError = null;
    } catch (err) {
      this.saveError =
        `could not save a copy: ${err instanceof Error ? err.message : err}`;
    }
  }

  private async run(): Promise<void> {
    this.running = true;
    this.status = "resolving";
    this.stage = "resolving";
    this.startedAt = nowIso();
    this.finishedAt = null;
    const token = this.token || serverToken();
    try {
      if (!token) {
        throw new Error(
          "no Discord token: set DISCORD_TOKEN on the server or paste one in the form"
        );
      }
      const mode = this.config.mode;
      if (
        mode === "author" &&
        (!this.config.channel || !this.config.author)
      ) {
        throw new Error("channel and author ids are required");
      }
      if (mode === "channel" && !this.config.channel) {
        throw new Error("a channel id is required");
      }
      if (mode === "server" && !this.config.server) {
        throw new Error("a server id is required");
      }

      const client = createClient(token, {
        rate: this.config.rate,
        isBot: this.config.is_bot,
      });
      this.client = client;
      if (mode === "server") await this.runServer(client);
      else if (mode === "channel") await this.runChannel(client);
      else await this.runAuthor(client);
    } catch (err) {
      this.status = "failed";
      this.stage = "failed";
      if (err instanceof DiscordError && err.status === 401) {
        this.tokenDeath = true;
        this.interruptedReason = "token_expired";
        this.error =
          "Discord rejected or revoked the token (HTTP 401 Unauthorized). " +
          "Connect a new Bot Token and click Resume.";
      } else if (err instanceof DiscordError) {
        this.error = `Discord error ${err.status}: ${err.body.slice(0, 300)}`;
      } else if (err instanceof Error) {
        this.error = err.message || err.name;
        if (err instanceof TypeError || err instanceof ReferenceError) {
          // Real programming faults are worth a stack in the server log;
          // validation and Discord failures are reported to the console only.
          console.error(`[job ${this.id}]`, err);
        }
      } else {
        this.error = String(err);
      }
      console.error(`[job ${this.id}] failed: ${this.error}`);
    } finally {
      this.finishedAt = nowIso();
      this.token = "";
      this.client = null;
      if (!TERMINAL.has(this.status)) {
        this.status = "failed";
        this.stage = "failed";
      }
      console.log(`[job ${this.id}] ${this.status} · ${this.label()}`);
      this.running = false;
    }
  }

  private label(): string {
    if (this.config.mode === "channel") {
      return `channel ${this.config.channel}`;
    }
    if (this.config.mode === "server") {
      return `server ${this.config.server}`;
    }
    return `${this.config.author} in ${this.config.channel}`;
  }

  private async runAuthor(client: DiscordClient): Promise<void> {
    const channel = await this.attachChannel(client);
    if (this.checkStop()) return;

    const guildId = this.guild?.id ?? "";
    let loId: bigint;
    let hiId: bigint;
    let ranges: number | undefined;

    if (this.config.is_bot) {
      // Discord's /messages/search endpoint is user-only. In bot mode, fall
      // back to channel-snowflake bounds and filter messages by authorId locally.
      this.info = {
        total_results: null,
        first_timestamp: null,
        first_id: null,
        last_timestamp: null,
        last_id: null,
        note: "Message search counts are unavailable for bot tokens; crawling the channel window directly.",
      };
      this.author = {
        id: this.config.author,
        username: null,
        global_name: null,
      };
      [loId, hiId] = this.bounds(this.config.channel);
      if (hiId <= loId) {
        this.status = "empty";
        this.stage = "empty";
        this.error = "The selected window is empty.";
        return;
      }
      ranges = this.rangeCount(loId, hiId);
    } else {
      const info = await discoverAuthor(
        client,
        guildId,
        this.config.channel,
        this.config.author
      );
      this.info = authorInfoPayload(info);
      try {
        const latest = await client.search(guildId, {
          channelId: this.config.channel,
          authorId: this.config.author,
          sortOrder: "desc",
        });
        const user = latest.messages?.[0]?.[0]?.author;
        this.author = user
          ? {
              id: user.id ?? null,
              username: user.username ?? null,
              global_name: user.global_name ?? null,
            }
          : { id: this.config.author, username: null, global_name: null };
      } catch (err) {
        if (!(err instanceof DiscordError)) throw err;
        this.author = {
          id: this.config.author,
          username: null,
          global_name: null,
        };
      }
      if (this.checkStop()) return;

      if (!info.totalResults) {
        this.status = "empty";
        this.stage = "empty";
        this.error = `No messages by ${this.config.author} in this channel.`;
        return;
      }

      loId = this.config.since
        ? snowflakeAt(parseDate(this.config.since))
        : BigInt(info.firstId ?? "0");
      hiId = this.config.until
        ? snowflakeAt(parseDate(this.config.until))
        : snowflakeAt(new Date());
    }

    await mkdir(this.jobDir, { recursive: true });
    const config = this.crawlConfig({
      channelId: this.config.channel,
      loId,
      hiId,
      workdir: this.workdir,
      outPath: this.outPath,
      channelName: channel.name ?? null,
      ranges,
    });
    this.status = "running";
    this.stage = "crawling";
    const crawler = new Crawler(config, client, {
      progress: this.onProgress,
      progressInterval: 1.0,
      stopSignal: this.stopSignal,
    });
    const report = await crawler.run();
    await this.finishSingle(
      report,
      "No messages in this channel for the selected window."
    );
  }

  private async runChannel(client: DiscordClient): Promise<void> {
    const channel = await this.attachChannel(client);
    this.author = null;
    if (this.checkStop()) return;

    const [loId, hiId] = this.bounds(this.config.channel);
    if (hiId <= loId) {
      this.status = "empty";
      this.stage = "empty";
      this.error = "The selected window is empty.";
      return;
    }

    await mkdir(this.jobDir, { recursive: true });
    const config = this.crawlConfig({
      channelId: this.config.channel,
      loId,
      hiId,
      workdir: this.workdir,
      outPath: this.outPath,
      channelName: channel.name ?? null,
      ranges: this.rangeCount(loId, hiId),
    });
    this.status = "running";
    this.stage = "crawling";
    const crawler = new Crawler(config, client, {
      progress: this.onProgress,
      progressInterval: 1.0,
      stopSignal: this.stopSignal,
    });
    const report = await crawler.run();
    await this.finishSingle(
      report,
      "No messages in this channel for the selected window."
    );
  }

  private async runServer(client: DiscordClient): Promise<void> {
    const guildId = this.config.server;
    await mkdir(this.workdir, { recursive: true });
    const manifestPath = join(this.workdir, SERVER_MANIFEST_FILENAME);

    // Load and validate any existing checkpoint manifest before touching Discord.
    const existingManifest = await loadServerManifest(manifestPath);
    const priorByChannelId = new Map<string, ServerManifestChannel>();
    if (existingManifest && existingManifest.guildId === guildId) {
      for (const entry of existingManifest.channels) {
        priorByChannelId.set(entry.id, entry);
      }
    }

    const guild: DiscordGuild = await client.guild(guildId);
    const channels = textChannels(await client.guildChannels(guildId));
    this.guild = { id: guildId, name: guild.name ?? null };
    this.channel = null;
    this.author = null;
    if (this.checkStop()) return;
    if (!channels.length && !priorByChannelId.size) {
      this.status = "empty";
      this.stage = "empty";
      this.error = "No text channels were visible in this server.";
      return;
    }

    const sinceId = this.config.since
      ? snowflakeAt(parseDate(this.config.since))
      : null;
    const untilId = this.config.until
      ? snowflakeAt(parseDate(this.config.until))
      : snowflakeAt(new Date());

    const plans: ChannelPlan[] = [];
    const seenIds = new Set<string>();
    const skippedCompleted = new Set<string>();
    const channelErrors = new Map<string, string | null>();
    const outputs: string[] = [];

    // First preserve channel order from any prior manifest so completed channels
    // and in-progress range bounds survive token swaps intact.
    if (existingManifest && existingManifest.guildId === guildId) {
      const liveNames = new Map(channels.map((c) => [c.id, c.name]));
      for (const saved of existingManifest.channels) {
        seenIds.add(saved.id);
        const name = liveNames.get(saved.id) ?? saved.name;
        const loId = toSnowflake(saved.lo);
        const hiId = toSnowflake(saved.hi);
        plans.push({
          id: saved.id,
          name,
          lo: loId,
          hi: hiId,
          ranges: saved.ranges,
          range_count: saved.range_count,
        });
      }
    }

    for (const channel of channels) {
      if (seenIds.has(channel.id)) continue;
      seenIds.add(channel.id);
      let channelId: bigint;
      try {
        channelId = toSnowflake(channel.id);
      } catch {
        continue;
      }
      const loId =
        sinceId !== null && sinceId > channelId ? sinceId : channelId;
      if (untilId <= loId) continue;
      const rangeCount = await this.serverRangeCount(
        channel.id,
        loId,
        untilId,
        channels.length
      );
      const ranges = splitRanges(loId, untilId, rangeCount).length;
      if (!ranges) continue;
      plans.push({
        id: channel.id,
        name: channel.name,
        lo: loId,
        hi: untilId,
        ranges,
        range_count: rangeCount,
      });
    }

    if (!plans.length) {
      this.status = "empty";
      this.stage = "empty";
      this.error = "The selected window is empty for every text channel.";
      return;
    }

    this.finalChannels = new Set();
    this.channels = [];
    for (const plan of plans) {
      const prior = priorByChannelId.get(plan.id);
      const outPath = join(this.channelWorkdir(plan.id), "messages.jsonl");
      let reusedDone = false;
      if (prior && prior.status === "done") {
        try {
          await access(outPath);
          reusedDone = true;
        } catch {
          reusedDone = false;
        }
      }
      if (reusedDone && prior) {
        skippedCompleted.add(plan.id);
        this.finalChannels.add(plan.id);
        outputs.push(outPath);
        this.channels.push({
          id: plan.id,
          name: plan.name,
          status: "done",
          ranges_total: plan.ranges,
          ranges_done: prior.ranges_done,
          pages: prior.pages,
          matched: prior.matched,
          scanned: prior.scanned,
        });
      } else if (prior && prior.status === "empty") {
        skippedCompleted.add(plan.id);
        this.finalChannels.add(plan.id);
        this.channels.push({
          id: plan.id,
          name: plan.name,
          status: "empty",
          ranges_total: plan.ranges,
          ranges_done: prior.ranges_done,
          pages: prior.pages,
          matched: prior.matched,
          scanned: prior.scanned,
        });
      } else {
        this.channels.push({
          id: plan.id,
          name: plan.name,
          status: "pending",
          ranges_total: plan.ranges,
          ranges_done: 0,
          pages: 0,
          matched: 0,
          scanned: 0,
        });
      }
    }

    const manifestCreatedAt = existingManifest?.createdAt ?? nowIso();
    const persistManifest = async (
      status: string,
      interruptedReason: string | null = null
    ): Promise<void> => {
      const manifest: ServerManifest = {
        version: SERVER_MANIFEST_VERSION,
        mode: "server",
        guildId,
        guildName: this.guild?.name ?? null,
        since: this.config.since,
        until: this.config.until,
        createdAt: manifestCreatedAt,
        updatedAt: nowIso(),
        status,
        interruptedReason,
        channels: plans.map((plan, idx) => {
          const ch = this.channels[idx];
          const outFile =
            ch.status === "done"
              ? join(this.channelWorkdir(plan.id), "messages.jsonl")
              : null;
          return {
            id: plan.id,
            name: plan.name,
            lo: String(plan.lo),
            hi: String(plan.hi),
            ranges: plan.ranges,
            range_count: plan.range_count,
            status: ch.status,
            ranges_done: ch.ranges_done,
            pages: ch.pages,
            matched: ch.matched,
            scanned: ch.scanned,
            output_file: outFile,
            error: channelErrors.get(plan.id) ?? null,
          };
        }),
      };
      await saveServerManifest(manifestPath, manifest);
    };

    this.plannedRanges = plans.reduce((sum, plan) => sum + plan.ranges, 0);
    console.log(
      `[job ${this.id}] planned ${plans.length} channels · ${this.plannedRanges} ranges` +
        (skippedCompleted.size
          ? ` (${skippedCompleted.size} already completed from checkpoint)`
          : "")
    );
    this.runStarted = performance.now();
    const initial = await this.computeMulti();
    this.runStartPages = initial.pages;
    this.status = "running";
    this.stage = "crawling";
    await persistManifest("running", null);
    await this.refreshMulti();

    const failures: string[] = [];
    const noAccessChannels: string[] = [];
    let tokenDeathTriggered = false;

    for (let index = 0; index < plans.length; index += 1) {
      const plan = plans[index];
      const channel = this.channels[index];
      if (skippedCompleted.has(channel.id)) continue;
      if (this.stopSignal.isSet()) break;
      channel.status = "running";
      await this.refreshMulti();
      const workdir = this.channelWorkdir(channel.id);
      const outPath = join(workdir, "messages.jsonl");
      const config = this.crawlConfig({
        channelId: channel.id,
        loId: plan.lo,
        hiId: plan.hi,
        workdir,
        outPath,
        channelName: channel.name,
        lineOutput: true,
        ranges: plan.range_count,
      });
      const crawler = new Crawler(config, client, {
        progress: () => {
          void this.refreshMulti();
        },
        progressInterval: 1.0,
        stopSignal: this.stopSignal,
      });
      let report: CrawlReport;
      try {
        report = await crawler.run();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        if (isUnauthorizedError(err)) {
          tokenDeathTriggered = true;
          this.tokenDeath = true;
          this.interruptedReason = "token_expired";
          channel.status = "token_expired";
          channelErrors.set(channel.id, detail);
          failures.push(`#${channel.name}: token invalidated (HTTP 401)`);
          this.errors = failures.slice(0, 20);
          console.error(
            `[job ${this.id}] #${channel.name}: HTTP 401 token death — stopping server crawl immediately`
          );
          await this.refreshMulti();
          await persistManifest("token_expired", "token_expired");
          break;
        }
        if (this.config.is_bot && isForbiddenError(err)) {
          channel.status = "no_access";
          channelErrors.set(channel.id, detail);
          noAccessChannels.push(`#${channel.name}`);
          failures.push(`#${channel.name}: no bot access (HTTP 403)`);
          this.errors = failures.slice(0, 20);
          this.finalChannels.add(channel.id);
          console.warn(
            `[job ${this.id}] #${channel.name}: skipped (no_access / HTTP 403)`
          );
          await this.refreshMulti();
          await persistManifest("running", null);
          continue;
        }
        // One channel must not sink the run.
        channel.status = "failed";
        channelErrors.set(channel.id, detail);
        failures.push(`#${channel.name}: ${detail}`);
        this.errors = failures.slice(0, 20);
        this.finalChannels.add(channel.id);
        console.error(`[job ${this.id}] #${channel.name}: failed · ${detail}`);
        await this.refreshMulti();
        await persistManifest("running", null);
        continue;
      }
      if (this.stopSignal.isSet()) {
        channel.status = "stopped";
        await persistManifest("stopped", "user_stopped");
        break;
      }
      channel.scanned = report.stats.messagesScanned;
      channel.ranges_done = report.stats.rangesDone;
      channel.pages = report.stats.pages;
      channel.matched = report.stats.messagesMatched;

      if (report.stats.errors.length) {
        if (isUnauthorizedError(report.stats.errors)) {
          tokenDeathTriggered = true;
          this.tokenDeath = true;
          this.interruptedReason = "token_expired";
          channel.status = "token_expired";
          channelErrors.set(channel.id, report.stats.errors[0] ?? "HTTP 401");
          failures.push(
            `#${channel.name}: token invalidated (HTTP 401 Unauthorized)`
          );
          this.errors = failures.slice(0, 20);
          console.error(
            `[job ${this.id}] #${channel.name}: HTTP 401 token death — stopping server crawl immediately`
          );
          await this.refreshMulti();
          await persistManifest("token_expired", "token_expired");
          break;
        }
        this.finalChannels.add(channel.id);
        if (this.config.is_bot && isForbiddenError(report.stats.errors)) {
          channel.status = "no_access";
          channelErrors.set(
            channel.id,
            report.stats.errors[0] ?? "HTTP 403 Missing Access"
          );
          noAccessChannels.push(`#${channel.name}`);
          failures.push(
            `#${channel.name}: no bot access (HTTP 403 Missing Access)`
          );
        } else {
          channel.status = "failed";
          channelErrors.set(
            channel.id,
            report.stats.errors[0] ??
              `${report.stats.errors.length} range(s) failed`
          );
          failures.push(
            `#${channel.name}: ${report.stats.errors.length} range(s) failed`
          );
        }
      } else if (report.empty) {
        this.finalChannels.add(channel.id);
        channel.status = "empty";
        channelErrors.set(channel.id, null);
      } else if (report.assembly) {
        this.finalChannels.add(channel.id);
        channel.status = "done";
        channelErrors.set(channel.id, null);
        outputs.push(outPath);
      } else {
        this.finalChannels.add(channel.id);
        channel.status = "failed";
        channelErrors.set(channel.id, "no assembly result");
        failures.push(`#${channel.name}: no assembly result`);
      }
      this.errors = failures.slice(0, 20);
      console.log(
        `[job ${this.id}] #${channel.name}: ${channel.status} · ${channel.matched} matched · ${channel.pages} pages`
      );
      await this.refreshMulti();
      await persistManifest("running", null);
    }

    if (this.stopSignal.isSet()) {
      this.status = "stopped";
      this.stage = "stopped";
      this.interruptedReason = "user_stopped";
      this.error =
        "Stopped. Progress is kept; resume to fetch only the missing ranges.";
      await persistManifest("stopped", "user_stopped");
      return;
    }

    if (tokenDeathTriggered) {
      if (outputs.length) {
        const metadata = this.buildServerMetadata(plans.length, client);
        console.log(
          `[job ${this.id}] token died — merging ${outputs.length} already-completed channel stream(s)`
        );
        const result = await mergeLines(outputs, this.outPath, metadata);
        this.recordAssembly(result);
        await this.refreshMulti();
        await this.saveExportCopy();
        this.status = "partial";
        this.stage = "partial";
      } else {
        this.status = "stopped";
        this.stage = "stopped";
      }
      this.error =
        "Discord invalidated the token (HTTP 401 Unauthorized) mid-crawl. " +
        "Remaining channels were skipped to avoid cascading failures, and progress is saved in server-manifest.json. " +
        "Connect a new Bot Token and click Resume to continue.";
      await persistManifest(this.status, "token_expired");
      return;
    }

    if (!outputs.length) {
      this.status = failures.length ? "failed" : "empty";
      this.stage = this.status;
      if (noAccessChannels.length && noAccessChannels.length === failures.length) {
        this.error =
          `Bot lacks View Channel / Read Message History access in all ${noAccessChannels.length} channel(s) (HTTP 403). ` +
          "Update bot permissions and click Resume.";
      } else {
        this.error = failures.length
          ? failures[0]
          : "No messages were found in this server's text channels.";
      }
      await persistManifest(this.status, null);
      return;
    }

    const metadata = this.buildServerMetadata(plans.length, client);
    console.log(
      `[job ${this.id}] merging ${outputs.length} channel stream(s)` +
        (client.rateLimited > 0
          ? ` (rate-limited ${client.rateLimited} times)`
          : "")
    );
    const result = await mergeLines(outputs, this.outPath, metadata);
    console.log(
      `[job ${this.id}] merged ${result.total} messages (${result.sizeBytes} bytes)`
    );
    this.recordAssembly(result);
    await this.refreshMulti();
    if (!(await this.archiveAttachments())) {
      await persistManifest("stopped", "user_stopped");
      return;
    }
    await this.saveExportCopy();
    if (failures.length) {
      this.status = "partial";
      this.stage = "partial";
      const otherFailures = failures.length - noAccessChannels.length;
      if (noAccessChannels.length > 0 && otherFailures === 0) {
        this.error =
          `${noAccessChannels.length} channel(s) skipped (no bot access / HTTP 403 Missing Permissions). ` +
          "All accessible channels were exported; grant permissions and click Resume to include the rest.";
      } else if (noAccessChannels.length > 0) {
        this.error =
          `${otherFailures} channel(s) failed and ${noAccessChannels.length} channel(s) skipped (no bot access). ` +
          "The export contains the channels that finished; resume to retry the rest.";
      } else {
        this.error =
          `${failures.length} channel(s) failed. The export contains the ` +
          "channels that finished; resume to retry the rest.";
      }
    } else {
      this.status = "done";
      this.stage = "done";
    }
    await persistManifest(this.status, null);
  }

  private buildServerMetadata(channelCount: number, _client: DiscordClient): Json {
    return {
      mode: "server",
      guild: this.guild,
      channels: this.channels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        status: channel.status,
      })),
      target_user_id: null,
      ordering: "chronological across all channels (oldest first)",
      attachments_note: this.config.include_attachments
        ? this.config.download_attachments
          ? "Attachment metadata is included and binaries are copied into this export's attachments directory after the merge. url/proxy_url remain signed CDN links that expire."
          : "Attachment binaries were NOT downloaded. Only metadata is included; url/proxy_url are signed CDN links that expire."
        : "Attachment records were excluded from this export.",
      window: {
        since: this.config.since || null,
        until: this.config.until || null,
      },
      crawl: {
        ranges: this.config.ranges,
        workers: this.config.workers,
        pace_requests_per_second: this.config.rate,
        channels: channelCount,
      },
    };
  }
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

const JOBS = new Map<string, Job>();

function listJobs(): Json[] {
  return [...JOBS.values()]
    .sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0
    )
    .map((job) => job.asDict(false));
}

function getJob(jobId: string): Job | null {
  return JOBS.get(jobId) ?? null;
}

function addJob(job: Job): void {
  JOBS.set(job.id, job);
  if (JOBS.size > MAX_JOBS) {
    const excess = JOBS.size - MAX_JOBS;
    const candidates = [...JOBS.values()]
      .filter((item) => !ACTIVE.has(item.status))
      .sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
      )
      .slice(0, excess);
    for (const item of candidates) JOBS.delete(item.id);
  }
}

// ------------------------------------------------------------------ routing

class HttpRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const BODY_READ_TIMEOUT_MS = 30_000;
const COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE_STATIC_EXTS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".html",
  ".svg",
  ".json",
  ".map",
  ".txt",
]);

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const REQUEST_BY_RESPONSE = new WeakMap<ServerResponse, IncomingMessage>();

type CompressionEncoding = "br" | "gzip" | null;

function isAlreadyCompressedMime(contentType: string): boolean {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (mime === "image/svg+xml") return false;
  return (
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime === "font/woff2"
  );
}

function chooseEncoding(
  req: IncomingMessage | undefined,
  contentType?: string
): CompressionEncoding {
  if (!req) return null;
  if (contentType && isAlreadyCompressedMime(contentType)) return null;
  const header = req.headers["accept-encoding"];
  if (typeof header !== "string" || !header) return null;
  let brAllowed = false;
  let gzipAllowed = false;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    if (name !== "br" && name !== "gzip") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k?.trim() === "q" && v !== undefined) {
        const parsed = Number.parseFloat(v.trim());
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    if (name === "br") brAllowed = true;
    if (name === "gzip") gzipAllowed = true;
  }
  if (brAllowed) return "br";
  if (gzipAllowed) return "gzip";
  return null;
}

function compressBufferSync(
  body: Buffer,
  req: IncomingMessage | undefined,
  contentType: string
): { body: Buffer; encoding: CompressionEncoding } {
  if (body.length < COMPRESS_MIN_BYTES) {
    return { body, encoding: null };
  }
  const encoding = chooseEncoding(req, contentType);
  if (!encoding) return { body, encoding: null };
  if (encoding === "br") {
    return {
      body: brotliCompressSync(body, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      }),
      encoding,
    };
  }
  return { body: gzipSync(body, { level: 5 }), encoding };
}

async function compressBufferAsync(
  body: Buffer,
  req: IncomingMessage | undefined,
  contentType: string
): Promise<{ body: Buffer; encoding: CompressionEncoding }> {
  if (body.length < COMPRESS_MIN_BYTES) {
    return { body, encoding: null };
  }
  const encoding = chooseEncoding(req, contentType);
  if (!encoding) return { body, encoding: null };
  if (encoding === "br") {
    return {
      body: await brotliCompressAsync(body, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      }),
      encoding,
    };
  }
  return { body: await gzipAsync(body, { level: 5 }), encoding };
}

function weakEtag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

function matchesIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const header = req.headers["if-none-match"];
  if (typeof header !== "string" || !header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//, "");
  for (const part of trimmed.split(",")) {
    const candidate = part.trim().replace(/^W\//, "");
    if (candidate === target) return true;
  }
  return false;
}

async function readJson(
  req: IncomingMessage,
  limit = MAX_BODY,
  timeoutMs = BODY_READ_TIMEOUT_MS
): Promise<Json> {
  const declared = Number.parseInt(
    text(req.headers["content-length"]),
    10
  );
  if (Number.isFinite(declared)) {
    if (declared > limit) {
      throw new HttpRequestError(413, "request body is too large");
    }
    if (declared <= 0) return {};
  }
  if (req.readableEnded) return {};
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolveBody, rejectBody) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      if (err) rejectBody(err);
      else resolveBody();
    };
    const timer = setTimeout(() => {
      req.pause();
      done(new HttpRequestError(408, "request body timed out"));
    }, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        req.pause();
        done(new HttpRequestError(413, "request body is too large"));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => done();
    const onError = (err: Error) => done(err);
    const onAborted = () =>
      done(new HttpRequestError(400, "request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Json)
      : {};
  } catch {
    throw new HttpRequestError(400, "invalid JSON body");
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(
  res: ServerResponse,
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): void {
  const contentType = "application/json; charset=utf-8";
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const { body, encoding } = compressBufferSync(
    raw,
    REQUEST_BY_RESPONSE.get(res),
    contentType
  );
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  };
  if (encoding) {
    headers["Content-Encoding"] = encoding;
    headers.Vary = "Accept-Encoding";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function streamFile(
  res: ServerResponse,
  filePath: string,
  size: number,
  headers: Record<string, string>
): void {
  const stream = createReadStream(filePath);
  res.on("close", () => {
    if (!res.writableEnded) stream.destroy();
  });
  res.on("error", () => {
    stream.destroy();
  });
  stream.on("error", () => {
    if (!res.headersSent && !res.destroyed) {
      apiError(res, "could not read file", 500);
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.once("open", () => {
    if (res.destroyed) {
      stream.destroy();
      return;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Length": String(size),
      "X-Content-Type-Options": "nosniff",
    });
    stream.pipe(res);
  });
}

function streamCompressedFile(
  res: ServerResponse,
  filePath: string,
  encoding: "br" | "gzip",
  headers: Record<string, string>
): void {
  const stream = createReadStream(filePath);
  const compressor =
    encoding === "br"
      ? createBrotliCompress({
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        })
      : createGzip({ level: 5 });
  const abort = () => {
    stream.destroy();
    compressor.destroy();
  };
  res.on("close", () => {
    if (!res.writableEnded) abort();
  });
  res.on("error", abort);
  stream.on("error", () => {
    compressor.destroy();
    if (!res.headersSent && !res.destroyed) {
      apiError(res, "could not read file", 500);
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  compressor.on("error", () => {
    stream.destroy();
    if (!res.headersSent && !res.destroyed) {
      apiError(res, "could not compress file", 500);
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.once("open", () => {
    if (res.destroyed) {
      abort();
      return;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Encoding": encoding,
      Vary: "Accept-Encoding",
      "X-Content-Type-Options": "nosniff",
    });
    stream.pipe(compressor).pipe(res);
  });
}

function safeHeaderToken(value: string, fallback: string): string {
  const cleaned = value.replace(/[\r\n\0"]/g, "").trim();
  return cleaned || fallback;
}

function apiError(
  res: ServerResponse,
  message: string,
  status = 400,
  extraHeaders?: Record<string, string>
): void {
  sendJson(res, { error: message }, status, extraHeaders);
}

async function sendLogDump(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const jobs = listJobs();
  const activeJobs = jobs.filter((job) =>
    ["queued", "resolving", "running", "stopping"].includes(
      String(job.status)
    )
  ).length;
  const contentType = "text/plain; charset=utf-8";
  const raw = Buffer.from(
    buildLogDump({
      version: VERSION,
      tokenSource: tokenSource(),
      tokenStorage: await initTokenStorage(),
      activeJobs,
      totalJobs: jobs.length,
    }),
    "utf8"
  );
  const { body, encoding } = await compressBufferAsync(raw, req, contentType);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="discord-messages-exporter_${stamp}.log"`,
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (encoding) {
    headers["Content-Encoding"] = encoding;
    headers.Vary = "Accept-Encoding";
  }
  res.writeHead(200, headers);
  res.end(body);
}

let cachedDistRoot: string | null = null;

async function resolveDistRoot(): Promise<string> {
  if (cachedDistRoot) return cachedDistRoot;
  const resolved = await realpath(DIST_DIR);
  if (!(await stat(resolved)).isDirectory()) {
    throw new Error("not a directory");
  }
  cachedDistRoot = resolved;
  return resolved;
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string
): Promise<void> {
  let root: string;
  try {
    root = await resolveDistRoot();
  } catch {
    const body = Buffer.from(
      "The web UI is not built yet. Run `npm run build` in web/ first.",
      "utf8"
    );
    res.writeHead(503, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(body.length),
    });
    res.end(body);
    return;
  }
  let relative: string;
  try {
    relative = decodeURIComponent(pathname.replace(/^\/+/, "")) || "index.html";
  } catch {
    apiError(res, "forbidden", 403);
    return;
  }
  if (relative.includes("\0")) {
    apiError(res, "forbidden", 403);
    return;
  }
  let candidate = resolve(root, relative);
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    apiError(res, "forbidden", 403);
    return;
  }
  let targetInfo;
  try {
    targetInfo = await stat(candidate);
    if (targetInfo.isDirectory()) {
      candidate = join(candidate, "index.html");
      targetInfo = await stat(candidate);
    }
  } catch {
    if (extname(relative)) {
      apiError(res, "not found", 404);
      return;
    }
    candidate = join(root, "index.html");
    try {
      targetInfo = await stat(candidate);
    } catch {
      apiError(res, "not found", 404);
      return;
    }
  }
  if (!targetInfo.isFile()) {
    apiError(res, "not found", 404);
    return;
  }
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    apiError(res, "not found", 404);
    return;
  }
  if (realTarget !== root && !realTarget.startsWith(root + sep)) {
    apiError(res, "forbidden", 403);
    return;
  }
  const ext = extname(realTarget).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const etag = weakEtag(targetInfo.size, targetInfo.mtimeMs);
  const assetsRoot = join(root, "assets");
  const cacheControl =
    basename(realTarget) === "index.html"
      ? "no-cache"
      : realTarget.startsWith(assetsRoot + sep)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=3600";
  if (matchesIfNoneMatch(req, etag)) {
    const notModifiedHeaders: Record<string, string> = {
      ETag: etag,
      "Cache-Control": cacheControl,
      "Referrer-Policy": "no-referrer",
    };
    if (COMPRESSIBLE_STATIC_EXTS.has(ext)) {
      notModifiedHeaders.Vary = "Accept-Encoding";
    }
    res.writeHead(304, notModifiedHeaders);
    res.end();
    return;
  }
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    ETag: etag,
    "Cache-Control": cacheControl,
    "Referrer-Policy": "no-referrer",
  };
  const encoding =
    COMPRESSIBLE_STATIC_EXTS.has(ext) && targetInfo.size >= COMPRESS_MIN_BYTES
      ? chooseEncoding(req, contentType)
      : null;
  if (encoding) {
    streamCompressedFile(res, realTarget, encoding, headers);
    return;
  }
  if (COMPRESSIBLE_STATIC_EXTS.has(ext)) {
    headers.Vary = "Accept-Encoding";
  }
  streamFile(res, realTarget, targetInfo.size, headers);
}

async function downloadJob(res: ServerResponse, job: Job): Promise<void> {
  if (job.status !== "done" && job.status !== "partial") {
    apiError(res, "job has no finished output yet", 409);
    return;
  }
  let info;
  try {
    info = await stat(job.outPath);
  } catch {
    apiError(res, "job has no finished output yet", 409);
    return;
  }
  const name = job.downloadName().replace(/[^A-Za-z0-9._-]+/g, "_");
  streamFile(res, job.outPath, info.size, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${name}"`,
  });
}

interface BrowserBody extends Json {
  token?: string;
  is_bot?: boolean;
  kind?: string;
  server?: string;
  channel?: string;
  query?: string;
  mode?: string;
  author?: string;
  remember?: boolean;
}

function suppliedToken(body: BrowserBody): {
  token: string;
  isBot: boolean;
  supplied: boolean;
} {
  const rawSupplied = text(body.token);
  const isBot = rawSupplied
    ? Boolean(body.is_bot ?? false)
    : serverTokenIsBot();
  const supplied = normalizeToken(rawSupplied, isBot);
  return {
    token: supplied || serverToken(),
    isBot,
    supplied: Boolean(supplied),
  };
}

async function handleMe(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const body = (await readJson(req)) as BrowserBody;
  const { token, isBot, supplied } = suppliedToken(body);
  if (!token) {
    apiError(
      res,
      "no Discord token: set DISCORD_TOKEN on the server or add one in Settings",
      400
    );
    return;
  }
  try {
    const client = createClient(token, { rate: 1.5, isBot });
    const user: DiscordUser = await client.me();
    sendJson(res, {
      user: {
        id: text(user.id),
        username: user.username ?? "",
        global_name: user.global_name ?? null,
        bot: Boolean(user.bot),
        avatar: user.avatar ?? null,
      },
    });
  } catch (err) {
    if (err instanceof DiscordError && err.status === 401) {
      apiError(
        res,
        supplied
          ? "Discord rejected this token. Check that it is current and, for a bot token, that Bot token is ticked."
          : "Discord rejected the server token. Check DISCORD_TOKEN and DISCORD_TOKEN_IS_BOT on the server.",
        401
      );
      return;
    }
    if (err instanceof DiscordError) {
      apiError(res, `Discord error ${err.status}: ${err.body.slice(0, 300)}`, 502);
      return;
    }
    apiError(res, err instanceof Error ? err.message : String(err), 500);
  }
}

async function handleBrowse(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const body = (await readJson(req)) as BrowserBody;
  const kind = text(body.kind).toLowerCase();
  const { token, isBot } = suppliedToken(body);
  if (!["guilds", "channels", "members", "authors"].includes(kind)) {
    apiError(res, "unknown list kind");
    return;
  }
  if (!token) {
    apiError(
      res,
      "no Discord token: set DISCORD_TOKEN on the server or add one in Settings",
      400
    );
    return;
  }
  try {
    const client = createClient(token, { rate: 3.0, isBot });
    if (kind === "guilds") {
      const rows = (await client.userGuilds())
        .filter((guild) => guild.id)
        .map((guild) => ({
          id: text(guild.id),
          name: guild.name || text(guild.id),
          icon_url: guildIconUrl(text(guild.id), guild.icon),
        }))
        .sort((a, b) =>
          a.name.toLocaleLowerCase("en-US") <
          b.name.toLocaleLowerCase("en-US")
            ? -1
            : 1
        );
      sendJson(res, { guilds: rows });
      return;
    }
    if (kind === "channels") {
      const serverId = text(body.server);
      if (!serverId) {
        apiError(res, "a server id is required");
        return;
      }
      sendJson(res, {
        channels: textChannels(await client.guildChannels(serverId)),
      });
      return;
    }
    if (kind === "authors") {
      const channelId = text(body.channel);
      if (!channelId) {
        apiError(res, "a channel id is required");
        return;
      }
      const authors: Json[] = [];
      const seen = new Set<string>();
      let before: bigint | null = null;
      for (let page = 0; page < 3; page += 1) {
        const batch = await client.messagesBefore(channelId, before);
        if (!batch.length) break;
        for (const message of batch) {
          const user = message.author;
          const userId = text(user?.id);
          if (!userId || seen.has(userId)) continue;
          seen.add(userId);
          authors.push({
            id: userId,
            username: user?.username ?? "",
            global_name: user?.global_name ?? null,
            nick: null,
            bot: Boolean(user?.bot),
            avatar_url: userAvatarUrl(userId, user?.avatar),
          });
        }
        const oldest = text(batch[batch.length - 1]?.id);
        if (!oldest || batch.length < 100) break;
        before = toSnowflake(oldest);
      }
      sendJson(res, { authors: authors.slice(0, 100) });
      return;
    }

    const serverId = text(body.server);
    const query = text(body.query);
    if (!serverId) {
      apiError(res, "a server id is required");
      return;
    }
    if (!query) {
      sendJson(res, { members: [] });
      return;
    }
    const rows: Json[] = [];
    const seen = new Set<string>();
    for (const member of await client.searchMembers(serverId, query)) {
      const user = member.user;
      const userId = text(user?.id);
      if (!userId || seen.has(userId)) continue;
      seen.add(userId);
      rows.push({
        id: userId,
        username: user?.username ?? "",
        global_name: user?.global_name ?? null,
        nick: member.nick ?? null,
        bot: Boolean(user?.bot),
        avatar_url: userAvatarUrl(userId, user?.avatar),
      });
    }
    sendJson(res, { members: rows });
  } catch (err) {
    const detail =
      err instanceof DiscordError
        ? `Discord error ${err.status}: ${err.body.slice(0, 300)}`
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`[browse ${kind}] ${detail}`);
    if (err instanceof DiscordError) {
      if (kind === "members" && err.status === 403) {
        apiError(
          res,
          "Discord did not allow the member list for this token. Paste the author ID instead.",
          403
        );
      } else if (kind === "authors" && err.status === 403) {
        apiError(
          res,
          "Discord did not allow this channel's recent authors. Paste the author ID instead.",
          403
        );
      } else {
        apiError(res, detail, 502);
      }
      return;
    }
    apiError(res, detail, 500);
  }
}

async function lookupMessageCount(
  client: DiscordClient,
  guildId: string,
  channelId?: string
): Promise<{ total_results: number | null } | null> {
  if (!guildId) return null;
  try {
    const result = await client.search(guildId, {
      channelId: channelId ?? null,
      sortOrder: "desc",
    });
    return { total_results: result.total_results ?? null };
  } catch (err) {
    if (err instanceof DiscordError) return null;
    throw err;
  }
}

async function handleInfo(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {  const body = (await readJson(req)) as BrowserBody;
  let mode = text(body.mode || "author").toLowerCase();
  if (!MODES.has(mode)) mode = "author";
  const channelId = text(body.channel);
  const authorId = text(body.author);
  const serverId = text(body.server);
  const { token, isBot } = suppliedToken(body);
  if (mode === "author" && (!channelId || !authorId)) {
    apiError(res, "channel and author ids are required");
    return;
  }
  if (mode === "channel" && !channelId) {
    apiError(res, "a channel id is required");
    return;
  }
  if (mode === "server" && !serverId) {
    apiError(res, "a server id is required");
    return;
  }
  if (!token) {
    apiError(res, "no Discord token: set DISCORD_TOKEN or paste one", 400);
    return;
  }
  try {
    const client = createClient(token, { rate: 1.5, isBot });
    const botSearchNote =
      "Message search counts are unavailable for bot tokens; exports scan the channel window directly.";
    if (mode === "server") {
      const guild = await client.guild(serverId);
      const channels = textChannels(await client.guildChannels(serverId));
      const messageCount = isBot
        ? { total_results: null, note: botSearchNote }
        : await lookupMessageCount(client, serverId);
      sendJson(res, {
        mode,
        guild: { id: serverId, name: guild.name ?? null },
        channels,
        channel_count: channels.length,
        info: messageCount,
      });
      return;
    }

    const channel = await client.channel(channelId);
    const guildId = text(channel.guild_id);
    let guildName: string | null = null;
    if (guildId) {
      try {
        guildName = (await client.guild(guildId)).name ?? null;
      } catch (err) {
        if (!(err instanceof DiscordError)) throw err;
      }
    }
    if (mode === "channel") {
      const info = isBot
        ? { total_results: null, note: botSearchNote }
        : guildId
          ? await lookupMessageCount(client, guildId, channelId)
          : null;
      sendJson(res, {
        mode,
        channel: { id: channelId, name: channel.name ?? null },
        guild: { id: guildId, name: guildName },
        info,
      });
      return;
    }

    const author: Json = {
      id: authorId,
      username: null,
      global_name: null,
    };
    if (isBot) {
      sendJson(res, {
        mode,
        channel: { id: channelId, name: channel.name ?? null },
        guild: { id: guildId, name: guildName },
        author,
        info: {
          total_results: null,
          first_timestamp: null,
          first_id: null,
          last_timestamp: null,
          last_id: null,
          note: botSearchNote,
        },
      });
      return;
    }

    const info = await discoverAuthor(client, guildId, channelId, authorId);
    try {
      const latest = await client.search(guildId, {
        channelId,
        authorId,
        sortOrder: "desc",
      });
      const user = latest.messages?.[0]?.[0]?.author;
      if (user) {
        author.username = user.username ?? null;
        author.global_name = user.global_name ?? null;
      }
    } catch (err) {
      if (!(err instanceof DiscordError)) throw err;
    }
    sendJson(res, {
      mode,
      channel: { id: channelId, name: channel.name ?? null },
      guild: { id: guildId, name: guildName },
      author,
      info: authorInfoPayload(info),
    });
  } catch (err) {
    if (err instanceof DiscordError) {
      apiError(res, `Discord error ${err.status}: ${err.body.slice(0, 300)}`, 502);
      return;
    }
    apiError(res, err instanceof Error ? err.message : String(err), 500);
  }
}

async function handleStartJob(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const body = await readJson(req);
  const job = new Job(body);
  if (
    job.config.mode === "author" &&
    (!job.config.channel || !job.config.author)
  ) {
    apiError(res, "channel and author ids are required");
    return;
  }
  if (job.config.mode === "channel" && !job.config.channel) {
    apiError(res, "a channel id is required");
    return;
  }
  if (job.config.mode === "server" && !job.config.server) {
    apiError(res, "a server id is required");
    return;
  }
  if (!(job.token || serverToken())) {
    apiError(
      res,
      "no Discord token: set DISCORD_TOKEN on the server or paste one in the form",
      400
    );
    return;
  }
  const target =
    job.config.mode === "server"
      ? job.config.server
      : job.config.channel;
  console.log(
    `[job ${job.id}] starting · ${job.config.mode}${target ? ` ${target}` : ""}`
  );
  addJob(job);
  job.start();
  sendJson(res, { job: job.asDict(false) }, 202);
}

function jobParts(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

function normalizeTimestamp(value: string | null, endOfDay: boolean): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}${endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z"}`;
  }
  return value;
}

function exportFilters(search: URLSearchParams): ExportFilters {
  const weekdayRaw = search.get("weekday");
  const hourRaw = search.get("hour");
  const weekday = Number.parseInt(weekdayRaw ?? "", 10);
  const hour = Number.parseInt(hourRaw ?? "", 10);
  const contentRaw = (search.get("content") ?? "").trim();
  return {
    q: (search.get("q") ?? "").trim(),
    author: (search.get("author") ?? "").trim(),
    channel: (search.get("channel") ?? "").trim(),
    from: normalizeTimestamp(search.get("from"), false),
    to: normalizeTimestamp(search.get("to"), true),
    weekday:
      weekdayRaw !== null && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6
        ? weekday
        : undefined,
    hour:
      hourRaw !== null && Number.isInteger(hour) && hour >= 0 && hour <= 23
        ? hour
        : undefined,
    content: CONTENT_KINDS.includes(contentRaw as MessageContentKind)
      ? (contentRaw as MessageContentKind)
      : undefined,
  };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site) {
    if (site !== "same-origin" && site !== "none") return false;
  }
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    return Boolean(host) && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

async function looksLikeJsonObject(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer
      .subarray(0, bytesRead)
      .toString("utf8")
      .replace(/^﻿/, "")
      .trimStart();
    return text.startsWith("{");
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

function exportDownloadName(name: string): string {
  const base = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!base) return "export.json";
  return base.toLowerCase().endsWith(".json") ? base : `${base}.json`;
}

async function handleImport(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const declared = Number.parseInt(
    text(req.headers["content-length"]),
    10
  );
  if (Number.isFinite(declared) && declared > MAX_EXPORT_BYTES) {
    apiError(
      res,
      `the export is larger than ${Math.round(
        MAX_EXPORT_BYTES / (1024 * 1024)
      )} MiB`,
      413,
      { Connection: "close" }
    );
    return;
  }
  const rawName = req.headers["x-filename"];
  let originalName =
    typeof rawName === "string" && rawName ? rawName : "export.json";
  try {
    originalName = decodeURIComponent(originalName);
  } catch {
    // Keep the raw header value.
  }
  const target = await prepareImport(originalName);
  const stream = createWriteStream(target.partPath, { flags: "wx" });
  let streamError: Error | null = null;
  const streamDone = finished(stream).catch((err) => {
    streamError = err instanceof Error ? err : new Error(String(err));
  });
  let size = 0;
  let tooLarge = false;
  try {
    if (!req.readableEnded) {
      await new Promise<void>((resolveRead, rejectRead) => {
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          req.off("data", onData);
          req.off("end", onEnd);
          req.off("error", onError);
          req.off("aborted", onAborted);
          if (err) rejectRead(err);
          else resolveRead();
        };
        const onData = (chunk: Buffer | string) => {
          if (streamError) {
            req.pause();
            done(streamError);
            return;
          }
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MAX_EXPORT_BYTES) {
            tooLarge = true;
            req.pause();
            done();
            return;
          }
          if (!stream.write(buffer)) {
            req.pause();
            void Promise.race([
              once(stream, "drain").catch(() => undefined),
              streamDone,
            ]).then(() => {
              if (settled) return;
              if (streamError) {
                done(streamError);
              } else {
                req.resume();
              }
            });
          }
        };
        const onEnd = () => done();
        const onError = (err: Error) => done(err);
        const onAborted = () => done(new Error("upload aborted"));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
      });
    }
    if (tooLarge) {
      stream.destroy();
      await streamDone;
      await discardImport(target);
      if (!res.headersSent && !res.destroyed) {
        apiError(
          res,
          `the export is larger than ${Math.round(
            MAX_EXPORT_BYTES / (1024 * 1024)
          )} MiB`,
          413,
          { Connection: "close" }
        );
      }
      return;
    }
    if (streamError) throw streamError;
    stream.end();
    await streamDone;
    if (streamError) throw streamError;
    if (!size) throw new Error("the uploaded file is empty");
    if (!(await looksLikeJsonObject(target.partPath))) {
      throw new Error("the uploaded file is not a JSON object");
    }
    await rename(target.partPath, target.filePath);
    const summary = await finalizeImport(target);
    if (!summary) throw new Error("could not register the uploaded export");
    await ensureIndexed(summary.id);
    sendJson(res, { export: getExport(summary.id) }, 202);
  } catch (err) {
    stream.destroy();
    await streamDone;
    await discardImport(target);
    if (!res.headersSent && !res.destroyed) {
      apiError(
        res,
        err instanceof Error ? err.message : String(err),
        tooLarge ? 413 : 400,
        tooLarge ? { Connection: "close" } : undefined
      );
    }
  }
}

async function tokenStatusPayload(): Promise<Json> {
  return {
    configured: Boolean(serverToken()),
    source: tokenSource(),
    is_bot: serverTokenIsBot(),
    storage: await initTokenStorage(),
  };
}

async function handleTokenStatus(res: ServerResponse): Promise<void> {
  sendJson(res, await tokenStatusPayload());
}

async function handleSetToken(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (environmentToken()) {
    apiError(
      res,
      "a token is already configured by DISCORD_TOKEN on the server",
      409
    );
    return;
  }
  const body = (await readJson(req)) as BrowserBody;
  const isBot = Boolean(body.is_bot ?? false);
  const token = normalizeToken(text(body.token), isBot);
  const remember = Boolean(body.remember ?? false);
  if (!token) {
    apiError(res, "a Discord token is required", 400);
    return;
  }
  let user: DiscordUser;
  try {
    user = await createClient(token, { rate: 1.5, isBot }).me();
  } catch (err) {
    if (err instanceof DiscordError && err.status === 401) {
      apiError(
        res,
        "Discord rejected this token. Check that it is current and that the bot/user switch is correct.",
        401
      );
      return;
    }
    if (err instanceof DiscordError) {
      apiError(res, `Discord error ${err.status}: ${err.body.slice(0, 300)}`, 502);
      return;
    }
    apiError(res, err instanceof Error ? err.message : String(err), 500);
    return;
  }
  const remembered = remember
    ? await writeStoredToken({ token, isBot })
    : false;
  storedToken = { token, isBot };
  sendJson(res, {
    ...(await tokenStatusPayload()),
    remembered,
    user: {
      id: text(user.id),
      username: user.username ?? "",
      global_name: user.global_name ?? null,
      bot: Boolean(user.bot),
      avatar: user.avatar ?? null,
    },
  });
}

async function handleClearToken(res: ServerResponse): Promise<void> {
  if (environmentToken()) {
    apiError(
      res,
      "the token is configured by DISCORD_TOKEN and cannot be cleared here",
      409
    );
    return;
  }
  storedToken = null;
  await clearStoredToken();
  sendJson(res, await tokenStatusPayload());
}

interface CachedAttachmentDir {
  realRoot: string;
  manifestMtimeMs: number | null;
  manifest: Awaited<ReturnType<typeof readAttachmentManifest>>;
}

const ATTACHMENT_CACHE_MAX = 32;
const ATTACHMENT_DIR_CACHE = new Map<string, CachedAttachmentDir>();

async function getAttachmentDirInfo(
  attachmentsDir: string
): Promise<CachedAttachmentDir | null> {
  const cached = ATTACHMENT_DIR_CACHE.get(attachmentsDir);
  let realRoot: string;
  if (cached) {
    realRoot = cached.realRoot;
  } else {
    try {
      realRoot = await realpath(attachmentsDir);
    } catch {
      return null;
    }
  }
  const manifestPath = join(realRoot, "manifest.json");
  let manifestMtimeMs: number | null = null;
  try {
    manifestMtimeMs = (await stat(manifestPath)).mtimeMs;
  } catch {
    manifestMtimeMs = null;
  }
  if (cached && cached.manifestMtimeMs === manifestMtimeMs) {
    ATTACHMENT_DIR_CACHE.delete(attachmentsDir);
    ATTACHMENT_DIR_CACHE.set(attachmentsDir, cached);
    return cached;
  }
  const manifest =
    manifestMtimeMs !== null
      ? await readAttachmentManifest(realRoot)
      : null;
  const entry: CachedAttachmentDir = {
    realRoot,
    manifestMtimeMs,
    manifest,
  };
  if (ATTACHMENT_DIR_CACHE.size >= ATTACHMENT_CACHE_MAX) {
    const oldest = ATTACHMENT_DIR_CACHE.keys().next().value;
    if (oldest !== undefined) ATTACHMENT_DIR_CACHE.delete(oldest);
  }
  ATTACHMENT_DIR_CACHE.set(attachmentsDir, entry);
  return entry;
}

const CHANNEL_RESOLVE_ATTEMPTED = new Set<string>();
const CHANNEL_RESOLVE_IN_FLIGHT = new Map<string, Promise<void>>();

async function maybeResolveChannelNames(
  id: string,
  summary: ReturnType<typeof getExport>
): Promise<void> {
  if (!summary || summary.status !== "ready") return;
  const inFlight = CHANNEL_RESOLVE_IN_FLIGHT.get(id);
  if (inFlight) {
    await inFlight;
    return;
  }
  if (CHANNEL_RESOLVE_ATTEMPTED.has(id)) return;
  const token = serverToken();
  if (!token) return;
  const missing = getUnresolvedChannelIds(id);
  if (!missing.length) {
    CHANNEL_RESOLVE_ATTEMPTED.add(id);
    return;
  }
  CHANNEL_RESOLVE_ATTEMPTED.add(id);
  const task = (async () => {
    try {
      const client = createClient(token, { isBot: serverTokenIsBot() });
      const resolved = new Map<string, string>();
      const guildId =
        typeof summary.metadata?.guild === "object" && summary.metadata.guild
          ? String((summary.metadata.guild as { id?: unknown }).id ?? "")
          : "";
      if (guildId) {
        const guildChannels = await client
          .guildChannels(guildId)
          .catch(() => []);
        for (const ch of guildChannels) {
          if (ch.id && ch.name) resolved.set(String(ch.id), ch.name);
        }
      }
      for (const cid of missing.filter((c) => !resolved.has(c)).slice(0, 25)) {
        const ch = await client.channel(cid).catch(() => null);
        if (ch?.name) resolved.set(cid, ch.name);
      }
      if (resolved.size) {
        applyChannelNames(id, resolved);
      }
    } catch {
      // Non-fatal: keep raw IDs if Discord API is unreachable.
    } finally {
      CHANNEL_RESOLVE_IN_FLIGHT.delete(id);
    }
  })();
  CHANNEL_RESOLVE_IN_FLIGHT.set(id, task);
  await task;
}

function safeSharedAvatar(url: string | null): string | null {
  if (!url) return null;
  return url.startsWith("https://cdn.discordapp.com/") ? url : null;
}

function sanitizeAvatarsDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAvatarsDeep(item));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      if (key === "avatar_url") {
        copy[key] = typeof val === "string" ? safeSharedAvatar(val) : null;
      } else {
        copy[key] = sanitizeAvatarsDeep(val);
      }
    }
    return copy;
  }
  return value;
}

function sanitizeCheckpointForShare(
  data: CheckpointData,
  options: { redactHighlights?: boolean; redactWordsAndDomains?: boolean }
): CheckpointData {
  const cloned: CheckpointData = {
    ...data,
    stats: { ...data.stats },
  };
  if (cloned.focus_author) {
    cloned.focus_author = {
      ...cloned.focus_author,
      avatar_url: safeSharedAvatar(cloned.focus_author.avatar_url),
    };
  }
  cloned.top_authors_rich = cloned.top_authors_rich.map((a) => ({
    ...a,
    avatar_url: safeSharedAvatar(a.avatar_url),
  }));
  if (cloned.top_sidekick) {
    cloned.top_sidekick = {
      ...cloned.top_sidekick,
      primary: {
        ...cloned.top_sidekick.primary,
        avatar_url: safeSharedAvatar(cloned.top_sidekick.primary.avatar_url),
      },
      partner: {
        ...cloned.top_sidekick.partner,
        avatar_url: safeSharedAvatar(cloned.top_sidekick.partner.avatar_url),
      },
    };
  }
  if (cloned.relation_graph) {
    cloned.relation_graph = {
      ...cloned.relation_graph,
      nodes: cloned.relation_graph.nodes.map((n) => ({
        ...n,
        avatar_url: safeSharedAvatar(n.avatar_url),
      })),
    };
  }
  const ext = data as unknown as Record<string, unknown>;
  const out = cloned as unknown as Record<string, unknown>;
  if (ext.superlatives !== undefined) {
    out.superlatives = sanitizeAvatarsDeep(ext.superlatives);
  }
  if (ext.dynamics !== undefined) {
    out.dynamics = sanitizeAvatarsDeep(ext.dynamics);
  }
  if (ext.social_extras !== undefined) {
    out.social_extras = sanitizeAvatarsDeep(ext.social_extras);
  }
  if (ext.narrative_arcs !== undefined) {
    out.narrative_arcs = sanitizeAvatarsDeep(ext.narrative_arcs);
  }
  if (ext.records_board !== undefined) {
    out.records_board = sanitizeAvatarsDeep(ext.records_board);
  }
  if (ext.language !== undefined) {
    out.language = sanitizeAvatarsDeep(ext.language);
  }
  if (ext.rituals !== undefined) {
    out.rituals = sanitizeAvatarsDeep(ext.rituals);
  }
  if (ext.memory_gems !== undefined) {
    out.memory_gems = sanitizeAvatarsDeep(ext.memory_gems);
  }
  if (ext.focus_deep_dive !== undefined) {
    out.focus_deep_dive = sanitizeAvatarsDeep(ext.focus_deep_dive);
  }
  if (options.redactHighlights) {
    cloned.highlights = { longest: null, first: null, last: null };
    cloned.stats.longest_message = null;
    cloned.stats.first_message = null;
    cloned.stats.last_message = null;
    if (ext.content_gems && typeof ext.content_gems === "object") {
      const gems = ext.content_gems as Record<string, unknown>;
      out.content_gems = {
        ...gems,
        most_reacted: Array.isArray(gems.most_reacted) ? [] : null,
      };
    }
    if (ext.extras && typeof ext.extras === "object") {
      const extras = ext.extras as Record<string, unknown>;
      out.extras = {
        ...extras,
        milestones: Array.isArray(extras.milestones) ? [] : null,
      };
    }
    if (out.memory_gems !== undefined) {
      out.memory_gems = [];
    }
    const arcsSource = out.narrative_arcs ?? ext.narrative_arcs;
    if (arcsSource && typeof arcsSource === "object") {
      const arcs = arcsSource as Record<string, unknown>;
      out.narrative_arcs = {
        ...arcs,
        returning_legends: Array.isArray(arcs.returning_legends)
          ? arcs.returning_legends.map((entry) =>
              entry && typeof entry === "object"
                ? { ...(entry as Record<string, unknown>), comeback_message: null }
                : entry
            )
          : arcs.returning_legends,
      };
    }
    const langSource = out.language ?? ext.language;
    if (langSource && typeof langSource === "object") {
      out.language = {
        ...(langSource as Record<string, unknown>),
        copypastas: [],
      };
    }
    const focusSource = out.focus_deep_dive ?? ext.focus_deep_dive;
    if (focusSource && typeof focusSource === "object") {
      const focus = focusSource as Record<string, unknown>;
      const personalRecords =
        focus.personal_records && typeof focus.personal_records === "object"
          ? {
              ...(focus.personal_records as Record<string, unknown>),
              most_reacted: null,
              longest_message: null,
            }
          : focus.personal_records;
      out.focus_deep_dive = {
        ...focus,
        personal_records: personalRecords,
      };
    }
  }
  if (options.redactWordsAndDomains) {
    cloned.stats.top_words = [];
    cloned.stats.top_domains = [];
    const gemsSource = out.content_gems ?? ext.content_gems;
    if (gemsSource && typeof gemsSource === "object") {
      out.content_gems = {
        ...(gemsSource as Record<string, unknown>),
        distinctive_words: [],
      };
    }
    const langSource = out.language ?? ext.language;
    if (langSource && typeof langSource === "object") {
      out.language = {
        ...(langSource as Record<string, unknown>),
        inside_jokes: [],
        copypastas: [],
      };
    }
    const focusSource = out.focus_deep_dive ?? ext.focus_deep_dive;
    if (focusSource && typeof focusSource === "object") {
      out.focus_deep_dive = {
        ...(focusSource as Record<string, unknown>),
        vocabulary_fingerprint: [],
      };
    }
  }
  return cloned;
}

const SCRIPT_JSON_ESCAPE: Record<string, string> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => SCRIPT_JSON_ESCAPE[ch]
  );
}

async function handleExports(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const pathname = url.pathname;
  const method = req.method ?? "GET";
  if (pathname === "/api/exports") {
    if (method !== "GET") {
      apiError(res, "method not allowed", 405);
      return true;
    }
    await refreshExports();
    sendJson(res, { exports: listExports() });
    return true;
  }
  if (pathname === "/api/exports/import") {
    if (method !== "POST") {
      apiError(res, "method not allowed", 405);
      return true;
    }
    await handleImport(req, res);
    return true;
  }
  if (!pathname.startsWith("/api/exports/")) return false;

  const parts = jobParts(pathname);
  const id = parts[2] ? decodeSegment(parts[2]) : null;
  if (!id) {
    apiError(res, "export not found", 404);
    return true;
  }

  if (method === "DELETE") {
    if (parts.length !== 3) {
      apiError(res, "not found", 404);
      return true;
    }
    await refreshExports();
    const summary = getExport(id);
    if (!summary) {
      apiError(res, "export not found", 404);
      return true;
    }
    if (summary.status === "indexing") {
      apiError(res, "the export is still indexing", 409);
      return true;
    }
    if (getExportKind(id) === "job") {
      await hideJobExport(id);
      sendJson(res, { ok: true, hidden: true });
      return true;
    }
    await removeImport(id);
    sendJson(res, { ok: true });
    return true;
  }

  if (method === "POST" && parts.length === 4 && parts[3] === "reindex") {
    await refreshExports();
    if (!getExport(id)) {
      apiError(res, "export not found", 404);
      return true;
    }
    const summary = await reindexExport(id);
    sendJson(res, { export: summary ?? getExport(id) }, 202);
    return true;
  }

  const isExportHtml =
    method === "POST" &&
    parts.length === 5 &&
    parts[3] === "checkpoint" &&
    parts[4] === "export-html";
  if (method !== "GET" && !isExportHtml) {
    apiError(res, "method not allowed", 405);
    return true;
  }

  let summary = getExport(id);
  if (!summary || parts.length === 3) {
    summary = await refreshExport(id);
  }
  if (!summary) {
    apiError(res, "export not found", 404);
    return true;
  }

  if (parts.length === 3) {
    if (summary.status === "unindexed") {
      summary = await ensureIndexed(id);
    }
    const current = getExport(id);
    sendJson(res, {
      export: current,
      facets:
        current?.status === "ready" ? queryFacets(id) : null,
    });
    return true;
  }

  if (parts.length === 4 && parts[3] === "download") {
    const sourcePath = getExportSourcePath(id);
    if (!sourcePath) {
      apiError(res, "export file not found", 404);
      return true;
    }
    let info;
    try {
      info = await stat(sourcePath);
    } catch {
      apiError(res, "export file not found", 404);
      return true;
    }
    streamFile(res, sourcePath, info.size, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${exportDownloadName(
        summary.name
      )}"`,
    });
    return true;
  }

  if (parts.length === 5 && parts[3] === "attachments") {
    const directory = getExportDirectory(id);
    const attachmentId = decodeSegment(parts[4]);
    if (!directory || !attachmentId || !/^\d{1,25}$/.test(attachmentId)) {
      apiError(res, "attachment not found", 404);
      return true;
    }
    const attachmentsDir = join(directory, "attachments");
    const dirInfo = await getAttachmentDirInfo(attachmentsDir);
    if (!dirInfo) {
      apiError(res, "attachment not downloaded", 404);
      return true;
    }
    const { realRoot: root, manifest } = dirInfo;
    let file = manifest?.files[attachmentId]?.file ?? null;
    if (!file || file !== basename(file) || file.includes("\0")) {
      try {
        const names = await readdir(root);
        file =
          names.find(
            (name) =>
              name.startsWith(`${attachmentId}.`) && !name.endsWith(".part")
          ) ?? null;
      } catch {
        file = null;
      }
    }
    if (!file || file.includes("\0")) {
      apiError(res, "attachment not downloaded", 404);
      return true;
    }
    let target: string;
    let info;
    try {
      target = await realpath(resolve(root, file));
      if (target !== root && !target.startsWith(root + sep)) {
        apiError(res, "forbidden", 403);
        return true;
      }
      info = await stat(target);
      if (!info.isFile()) {
        apiError(res, "attachment not downloaded", 404);
        return true;
      }
    } catch {
      apiError(res, "attachment not downloaded", 404);
      return true;
    }
    const etag = weakEtag(info.size, info.mtimeMs);
    if (matchesIfNoneMatch(req, etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, max-age=31536000, immutable",
      });
      res.end();
      return true;
    }
    const rawContentType =
      manifest?.files[attachmentId]?.content_type ??
      CONTENT_TYPES[extname(target).toLowerCase()] ??
      "application/octet-stream";
    const contentType = safeHeaderToken(rawContentType, "application/octet-stream");
    const safeFilename = safeHeaderToken(
      file.replace(/[^A-Za-z0-9._-]+/g, "_"),
      attachmentId
    );
    const isSafeInlineImage =
      contentType.startsWith("image/") &&
      !contentType.toLowerCase().includes("svg");
    streamFile(res, target, info.size, {
      "Content-Type": contentType,
      "Content-Disposition": `${
        isSafeInlineImage ? "inline" : "attachment"
      }; filename="${safeFilename}"`,
      ETag: etag,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=31536000, immutable",
    });
    return true;
  }

  if (summary.status === "unindexed") {
    summary = await ensureIndexed(id);
  }
  const current = getExport(id);
  if (!current || current.status !== "ready") {
    sendJson(
      res,
      {
        error:
          current?.status === "failed"
            ? current.error ?? "indexing failed"
            : "the export is still indexing",
        export: current,
      },
      409
    );
    return true;
  }

  const filters = exportFilters(url.searchParams);
  if (parts.length === 4 && parts[3] === "messages") {
    const offset = Math.max(
      0,
      Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0
    );
    const limit = Math.min(
      200,
      Math.max(
        1,
        Number.parseInt(url.searchParams.get("limit") ?? "100", 10) || 100
      )
    );
    const order =
      (url.searchParams.get("order") ?? "desc").toLowerCase() === "asc"
        ? "asc"
        : "desc";
    const page = queryMessages(id, filters, offset, limit, order);
    if (!page) {
      apiError(res, "export index is not ready", 409);
      return true;
    }
    sendJson(res, { ...page, export: current });
    return true;
  }

  if (parts.length === 5 && parts[3] === "messages") {
    const messageId = decodeSegment(parts[4]);
    if (!messageId) {
      apiError(res, "message not found", 404);
      return true;
    }
    const message = queryMessage(id, messageId);
    if (!message) {
      apiError(res, "message not found", 404);
      return true;
    }
    sendJson(res, { message, export: current });
    return true;
  }

  if (parts.length === 4 && parts[3] === "stats") {
    await maybeResolveChannelNames(id, current);
    const stats = queryStats(id, filters);
    if (!stats) {
      apiError(res, "export index is not ready", 409);
      return true;
    }
    sendJson(res, { stats, export: current });
    return true;
  }

  if (
    req.method === "POST" &&
    parts.length === 5 &&
    parts[3] === "checkpoint" &&
    parts[4] === "export-html"
  ) {
    if (!sameOrigin(req)) {
      apiError(res, "cross-origin write rejected", 403);
      return true;
    }
    const body = (await readJson(req)) as Record<string, unknown>;
    const includeAllYears = body.includeAllYears !== false;
    const topAuthorsLimit = asInt(body.topAuthorsLimit, 12, 0, 25);
    const redactHighlights = Boolean(body.redactHighlights);
    const redactWordsAndDomains = Boolean(body.redactWordsAndDomains);

    await maybeResolveChannelNames(id, current);
    const base = queryCheckpoint(id, {});
    if (!base) {
      apiError(res, "export index is not ready", 409);
      return true;
    }

    const templatePath = join(DIST_SHARE_DIR, "share.html");
    let templateHtml: string;
    try {
      templateHtml = await readFile(templatePath, "utf8");
    } catch {
      apiError(
        res,
        "share.html template not built; run npm run web:build",
        500
      );
      return true;
    }

    const yearsToBuild: Array<number | null> = includeAllYears
      ? [null, ...base.available_years]
      : [base.year];
    const facets = queryFacets(id);
    const authors = (facets?.authors ?? []).slice(0, topAuthorsLimit);
    const sanitizeOpts = { redactHighlights, redactWordsAndDomains };

    const views: Record<string, CheckpointData> = {};
    for (const yr of yearsToBuild) {
      const whole =
        yr === base.year
          ? base
          : queryCheckpoint(id, { year: yr ?? undefined });
      if (whole) {
        views[`${yr ?? "all"}:*`] = sanitizeCheckpointForShare(
          whole,
          sanitizeOpts
        );
      }
      await new Promise<void>((r) => setImmediate(r));
      for (const a of authors) {
        const focused = queryCheckpoint(id, {
          year: yr ?? undefined,
          author: a.id,
        });
        if (focused && focused.stats.total > 0) {
          views[`${yr ?? "all"}:${a.id}`] = sanitizeCheckpointForShare(
            focused,
            sanitizeOpts
          );
        }
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    const modeRaw =
      typeof current.metadata?.mode === "string"
        ? current.metadata.mode
        : "server";
    const mode =
      modeRaw === "author" || modeRaw === "channel" || modeRaw === "server"
        ? modeRaw
        : "server";

    const bundle = {
      schema_version: 1,
      meta: {
        title: current.name,
        mode,
        exported_at: new Date().toISOString(),
      },
      default_year: base.year,
      available_years: base.available_years,
      authors: authors.map((a) => ({
        id: a.id,
        name: a.name,
        count: a.count,
      })),
      views,
    };

    const safeJson = escapeJsonForScript(bundle);
    const html = templateHtml.replace("__CHECKPOINT_BUNDLE_JSON__", () => safeJson);
    const slug = current.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40);

    const contentType = "text/html; charset=utf-8";
    const { body: outBody, encoding } = await compressBufferAsync(
      Buffer.from(html, "utf8"),
      req,
      contentType
    );
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition": `attachment; filename="checkpoint-${slug || "archive"}.html"`,
      "Content-Length": String(outBody.length),
      "Cache-Control": "no-store",
    };
    if (encoding) {
      headers["Content-Encoding"] = encoding;
      headers.Vary = "Accept-Encoding";
    }
    res.writeHead(200, headers);
    res.end(outBody);
    return true;
  }

  if (parts.length === 4 && parts[3] === "checkpoint") {
    await maybeResolveChannelNames(id, current);
    const rawYear = (url.searchParams.get("year") ?? "").trim();
    let year: number | undefined;
    if (rawYear) {
      if (!/^\d{4}$/.test(rawYear)) {
        apiError(res, "year must be a 4-digit year", 400);
        return true;
      }
      year = Number.parseInt(rawYear, 10);
    }
    const author = (url.searchParams.get("author") ?? "").trim() || undefined;
    const checkpoint = queryCheckpoint(id, { year, author });
    if (!checkpoint) {
      apiError(res, "export index is not ready", 409);
      return true;
    }
    sendJson(res, { checkpoint, export: current });
    return true;
  }

  apiError(res, "not found", 404);
  return true;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  enforceLoopbackHost = true
): Promise<void> {
  REQUEST_BY_RESPONSE.set(res, req);
  if (enforceLoopbackHost && !isLoopbackHostHeader(req.headers.host)) {
    apiError(res, "invalid host header", 403);
    return;
  }
  let url: URL;
  let pathname: string;
  try {
    url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "127.0.0.1"}`
    );
    pathname = url.pathname;
  } catch {
    apiError(res, "bad request", 400);
    return;
  }
  const method = req.method ?? "GET";
  try {
    if (
      (method === "POST" || method === "DELETE" || pathname.startsWith("/api/")) &&
      !sameOrigin(req)
    ) {
      apiError(res, "cross-origin request refused", 403);
      return;
    }
    if (pathname === "/api/fs") {
      if (method !== "GET") {
        apiError(res, "method not allowed", 405);
        return;
      }
      sendJson(res, {
        listing: await listDirectories(url.searchParams.get("path") ?? ""),
      });
      return;
    }
    if (pathname === "/api/update") {
      if (method !== "GET") {
        apiError(res, "method not allowed", 405);
        return;
      }
      const force = url.searchParams.get("refresh") === "1";
      sendJson(res, {
        update: await checkForUpdates(force),
        version: VERSION,
      });
      return;
    }
    if (pathname === "/api/settings/background") {
      if (method !== "GET") {
        apiError(res, "method not allowed", 405);
        return;
      }
      const background = await getBackgroundInfo();
      if (!background) {
        apiError(res, "no background image", 404);
        return;
      }
      const etag = weakEtag(background.size, background.mtimeMs);
      if (matchesIfNoneMatch(req, etag)) {
        res.writeHead(304, {
          ETag: etag,
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
        res.end();
        return;
      }
      streamFile(res, background.path, background.size, {
        "Content-Type": background.contentType,
        ETag: etag,
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return;
    }
    if (pathname === "/api/settings") {
      if (method === "GET") {
        sendJson(res, { settings: currentSettings() });
        return;
      }
      if (method === "POST") {
        const declared = Number.parseInt(
          text(req.headers["content-length"]),
          10
        );
        if (Number.isFinite(declared) && declared > MAX_SETTINGS_BODY) {
          apiError(res, "the background image is too large", 413, {
            Connection: "close",
          });
          return;
        }
        const body = await readJson(req, MAX_SETTINGS_BODY);
        try {
          sendJson(res, { settings: await saveSettings(body) });
        } catch (err) {
          apiError(
            res,
            err instanceof Error ? err.message : String(err),
            400
          );
        }
        return;
      }
      apiError(res, "method not allowed", 405);
      return;
    }
    if (pathname === "/api/token") {
      if (method === "GET") {
        await handleTokenStatus(res);
        return;
      }
      if (method === "POST") {
        await handleSetToken(req, res);
        return;
      }
      if (method === "DELETE") {
        await handleClearToken(res);
        return;
      }
      apiError(res, "method not allowed", 405);
      return;
    }
    if (await handleExports(req, res, url)) return;
    if (method === "GET") {
      if (pathname === "/api/logs") {
        await sendLogDump(req, res);
        return;
      }
      if (pathname === "/api/status") {
        sendJson(res, {
          ok: true,
          version: VERSION,
          server_token: Boolean(serverToken()),
          server_token_is_bot: serverTokenIsBot(),
          token_source: tokenSource(),
          token_storage: await initTokenStorage(),
          jobs: listJobs(),
        });
        return;
      }
      if (pathname === "/api/jobs") {
        sendJson(res, { jobs: listJobs() });
        return;
      }
      if (pathname.startsWith("/api/jobs/")) {
        const parts = jobParts(pathname);
        const job = parts.length >= 3 ? getJob(parts[2]) : null;
        if (!job) {
          apiError(res, "job not found", 404);
          return;
        }
        if (parts.length === 4 && parts[3] === "download") {
          await downloadJob(res, job);
          return;
        }
        sendJson(res, { job: job.asDict(true) });
        return;
      }
      if (pathname.startsWith("/api/")) {
        apiError(res, "not found", 404);
        return;
      }
      await serveStatic(req, res, pathname);
      return;
    }

    if (method === "POST") {
      if (pathname === "/api/me") {
        await handleMe(req, res);
        return;
      }
      if (pathname === "/api/info") {
        await handleInfo(req, res);
        return;
      }
      if (pathname === "/api/browse") {
        await handleBrowse(req, res);
        return;
      }
      if (pathname === "/api/jobs") {
        await handleStartJob(req, res);
        return;
      }
      if (pathname.startsWith("/api/jobs/")) {
        const parts = jobParts(pathname);
        const job = parts.length >= 3 ? getJob(parts[2]) : null;
        if (!job) {
          apiError(res, "job not found", 404);
          return;
        }
        if (parts.length === 4 && parts[3] === "stop") {
          if (!job.stop()) {
            apiError(res, "job is not running", 409);
            return;
          }
          sendJson(res, { job: job.asDict(false) });
          return;
        }
        if (parts.length === 4 && parts[3] === "resume") {
          const body = (await readJson(req)) as BrowserBody;
          const isBot = Boolean(body.is_bot ?? false);
          const token = normalizeToken(text(body.token), isBot);
          if (!(token || job.token || serverToken())) {
            apiError(res, "a Discord token is required to resume this job", 400);
            return;
          }
          if (!job.resume({ token, isBot })) {
            apiError(res, "job is still running", 409);
            return;
          }
          sendJson(res, { job: job.asDict(false) });
          return;
        }
      }
      apiError(res, "not found", 404);
      return;
    }

    res.writeHead(405, {
      "Content-Type": "application/json; charset=utf-8",
      Allow: "GET, POST",
    });
    res.end(JSON.stringify({ error: "method not allowed" }));
  } catch (err) {
    if (err instanceof HttpRequestError) {
      if (!res.headersSent && !res.destroyed) {
        apiError(
          res,
          err.message,
          err.status,
          err.status === 413 || err.status === 408
            ? { Connection: "close" }
            : undefined
        );
      }
      return;
    }
    console.error(err);
    try {
      if (!res.headersSent && !res.destroyed) {
        apiError(res, err instanceof Error ? err.message : String(err), 500);
      }
    } catch {
      res.destroy();
    }
  }
}

const HELP = `discord-messages-exporter web console

Usage:
  discord-messages-exporter-web [--host <address>] [--port <number>]

Options:
  --host <address>  address to bind (default 127.0.0.1)
  --port <number>   port to listen on (default 8788)
  --version         print the version
  --help            show this help

Environment:
  DISCORD_BOT_TOKEN       recommended bot token (automatically treated as is_bot=true)
  DISCORD_TOKEN           token used when a job does not supply one
  DISCORD_TOKEN_IS_BOT    set to 1 when DISCORD_TOKEN is a bot token (or DISCORD_TOKEN_TYPE=bot)
  DISCORD_IS_BOT          alias for DISCORD_TOKEN_IS_BOT (also DISCORD_BOT=1)`;

export function createApp(options: { bindHost?: string } = {}): Server {
  const enforceLoopbackHost = LOOPBACK_HOSTS.has(
    (options.bindHost ?? "127.0.0.1").toLowerCase()
  );
  const server = createServer((req, res) => {
    void handle(req, res, enforceLoopbackHost);
  });
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 60_000;
  server.requestTimeout = 0;
  server.on("clientError", (_err, socket) => {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    }
  });
  return server;
}

export async function main(
  argv: string[] = process.argv.slice(2)
): Promise<number> {
  installLogCapture();
  let values: {
    host?: string;
    port?: string;
    version?: boolean;
    help?: boolean;
  };
  try {
    values = parseArgs({
      args: argv,
      options: {
        host: { type: "string" },
        port: { type: "string" },
        version: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 2;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const host = values.host ?? "127.0.0.1";
  const port = values.port ? Number.parseInt(values.port, 10) : 8788;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("--port must be an integer between 0 and 65535");
    return 2;
  }

  await loadSettings();
  await mkdir(RUNS_DIR, { recursive: true });
  await initTokenStorage();
  if (!environmentToken()) {
    storedToken = await readStoredToken();
  }
  await refreshExports();
  const server = createApp({ bindHost: host });

  try {
    await new Promise<void>((resolveValue, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolveValue();
      });
    });
  } catch (err) {
    console.error(
      `could not listen on ${host}:${port}: ${
        err instanceof Error ? err.message : err
      }`
    );
    return 1;
  }

  const source = tokenSource();
  const tokenLabel =
    source === "env"
      ? "DISCORD_TOKEN set"
      : source === "stored"
        ? "saved in the OS keychain"
        : "not set (the console will prompt)";
  console.log(
    `discord-messages-exporter web console on http://${host}:${port}\n` +
      `  token: ${tokenLabel}${serverToken() && serverTokenIsBot() ? " (bot)" : ""}\n` +
      `  runs:  ${RUNS_DIR}`
  );

  await new Promise<void>((resolveValue) => {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log("\nstopping");
      for (const job of JOBS.values()) job.stop();
      closeExportCaches();
      server.close(() => resolveValue());
      server.closeAllConnections();
      // Jobs keep their done markers, so a forced exit only loses the page
      // currently in flight. Without this, an active fetch can hold the
      // process open after Ctrl-C.
      setTimeout(() => process.exit(0), 1500).unref();
    };
    // The desktop shell starts this server as a child. If the shell dies
    // without running its exit cleanup, the reparented process exits cleanly.
    const parentPid = Number(
      process.env.DISCORD_MESSAGES_EXPORTER_PARENT_PID ?? ""
    );
    if (Number.isInteger(parentPid) && parentPid > 0) {
      const watcher = setInterval(() => {
        if (process.ppid !== parentPid) shutdown();
      }, 2000);
      watcher.unref();
    }
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

function isDirectInvocation(): boolean {
  if (process.env.DISCORD_MESSAGES_EXPORTER_MAIN === "1") return true;
  if (!process.argv[1]) return false;
  try {
    // A Node SEA binary has no import.meta.url; argv[1] is the executable.
    if (realpathSync(process.argv[1]) === realpathSync(process.execPath)) {
      return true;
    }
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
