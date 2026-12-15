/**
 * Range-parallel crawl with resume support.
 *
 * Splitting the snowflake id space into contiguous ranges lets several workers
 * pull different parts of a channel at once. Ids are monotonic, so the ranges
 * tile time exactly. Completion markers under ``done/`` make a re-run resume
 * rather than restart.
 */
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_RATE,
  DEFAULT_WORKERS,
  DiscordClient,
  DiscordError,
  type DiscordMessage,
  type RateLimitDiagnostics,
} from "./api.js";
import {
  AssemblyError,
  assemble,
  assembleLines,
  type AssemblyResult,
} from "./assemble.js";
import { slimMessage, type SlimMessage } from "./schema.js";
import {
  splitRanges,
  StopSignal,
  toSnowflake,
} from "./util.js";
import type { ExportMode } from "./types.js";

const PAGE_FLUSH_BATCH_SIZE = 1000;
const DEFAULT_STALL_THRESHOLD_MS = 30_000;
const STALL_WARN_INTERVAL_MS = 15_000;

export type ProgressCallback = (stats: CrawlStats) => void;

export interface CrawlerStallInfo {
  channelId: string;
  stalledMs: number;
  pages: number;
  rangesDone: number;
  rangesTotal: number;
  diagnostics: RateLimitDiagnostics | null;
}

export type StallCallback = (info: CrawlerStallInfo) => void;

export interface CrawlerOptions {
  progress?: ProgressCallback;
  progressInterval?: number;
  stopSignal?: StopSignal;
  stallThresholdMs?: number;
  onStall?: StallCallback;
}

export interface CrawlConfig {
  channelId: string;
  authorId: string | null;
  loId: bigint;
  hiId: bigint;
  workdir: string;
  outPath: string;
  guildId?: string | null;
  channelName?: string | null;
  guildName?: string | null;
  ranges?: number;
  workers?: number;
  rate?: number;
  includeAttachments?: boolean;
  downloadAttachments?: boolean;
  keepIds?: boolean;
  lineOutput?: boolean;
  mode?: ExportMode;
}

export class CrawlStats {
  rangesTotal = 0;
  rangesDone = 0;
  pages = 0;
  messagesScanned = 0;
  messagesMatched = 0;
  rateLimited = 0;
  elapsed = 0;
  pagesSeeded = 0;
  errors: string[] = [];

  get pagesPerSecond(): number {
    const fresh = this.pages - this.pagesSeeded;
    return this.elapsed ? fresh / this.elapsed : 0;
  }
}

export interface CrawlReport {
  stats: CrawlStats;
  assembly?: AssemblyResult | null;
  empty: boolean;
}

interface WorkItem {
  index: number;
  lo: bigint;
  hi: bigint;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const pad = (value: number): string => String(value).padStart(4, "0");

interface CrawlManifest {
  version: 1;
  channelId: string;
  authorId: string | null;
  loId: string;
  hiId: string;
  ranges: number;
  mode: string;
  lineOutput: boolean;
  includeAttachments: boolean;
}

export class Crawler {
  readonly config: CrawlConfig;
  readonly client: DiscordClient;
  private readonly progress?: ProgressCallback;
  private readonly progressInterval: number;
  private readonly stallThresholdMs?: number;
  private readonly onStall?: StallCallback;
  readonly stopSignal: StopSignal;
  private readonly fatalController = new AbortController();
  private readonly runSignal: AbortSignal;
  private readonly pagesDir: string;
  private readonly doneDir: string;
  private readonly errorsPath: string;
  private ranges: Array<[bigint, bigint]>;
  private readonly completedRanges = new Set<number>();
  private readonly stats = new CrawlStats();
  private fatal = false;

  constructor(
    config: CrawlConfig,
    client: DiscordClient,
    options: CrawlerOptions = {}
  ) {
    this.config = config;
    this.client = client;
    this.progress = options.progress;
    this.progressInterval = options.progressInterval ?? 10;
    this.stallThresholdMs = options.stallThresholdMs;
    this.onStall = options.onStall;
    this.stopSignal = options.stopSignal ?? new StopSignal();
    this.runSignal = AbortSignal.any([
      this.stopSignal.signal,
      this.fatalController.signal,
    ]);
    this.pagesDir = join(config.workdir, "pages");
    this.doneDir = join(config.workdir, "done");
    this.errorsPath = join(config.workdir, "errors.log");
    this.ranges = splitRanges(
      config.loId,
      config.hiId,
      config.ranges ?? 140
    );
    this.stats.rangesTotal = this.ranges.length;
  }

  private async prepareWorkdir(): Promise<void> {
    await mkdir(this.config.workdir, { recursive: true });
    const manifestPath = join(this.config.workdir, "crawl.json");
    const manifest: CrawlManifest = {
      version: 1,
      channelId: this.config.channelId,
      authorId: this.config.authorId,
      loId: String(this.config.loId),
      hiId: String(this.config.hiId),
      ranges: this.config.ranges ?? 140,
      mode: this.config.mode ?? "author",
      lineOutput: this.config.lineOutput === true,
      includeAttachments: this.config.includeAttachments !== false,
    };
    if (await exists(manifestPath)) {
      let previous: Partial<CrawlManifest>;
      try {
        previous = JSON.parse(
          await readFile(manifestPath, "utf8")
        ) as Partial<CrawlManifest>;
      } catch {
        throw new AssemblyError(
          `${manifestPath} is unreadable; use a different work directory ` +
            "or delete it to start over"
        );
      }
      const same =
        previous.version === 1 &&
        previous.channelId === manifest.channelId &&
        (previous.authorId ?? null) === manifest.authorId &&
        previous.loId === manifest.loId &&
        previous.ranges === manifest.ranges &&
        previous.mode === manifest.mode &&
        previous.lineOutput === manifest.lineOutput &&
        (previous.includeAttachments ?? true) === manifest.includeAttachments;
      if (!same) {
        throw new AssemblyError(
          `work directory ${this.config.workdir} belongs to a different ` +
            "export (channel, author, start, range count, or mode changed); " +
            "use a different work directory or delete it to start over"
        );
      }
      // Preserve the original hiId partition on resume so range boundaries do not shift.
      if (previous.hiId && previous.hiId !== manifest.hiId) {
        let prevLo: bigint;
        let prevHi: bigint;
        try {
          prevLo = BigInt(previous.loId!);
          prevHi = BigInt(previous.hiId);
        } catch {
          throw new AssemblyError(
            `${manifestPath} has an invalid range boundary; use a different work directory ` +
              "or delete it to start over"
          );
        }
        this.ranges = splitRanges(prevLo, prevHi, manifest.ranges);
        this.stats.rangesTotal = this.ranges.length;
      }
      return;
    }
    const tmpPath = `${manifestPath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(manifest, null, 2), "utf8");
    await rename(tmpPath, manifestPath);
  }

  private donePath(index: number): string {
    return join(this.doneDir, `${pad(index)}.done`);
  }

  private async cleanIncompletePages(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.pagesDir);
    } catch {
      return;
    }
    const toRemove: string[] = [];
    for (const name of entries) {
      if (name.endsWith(".tmp")) {
        toRemove.push(name);
        continue;
      }
      const match = /^r(\d+)_.*\.json$/.exec(name);
      if (match && !this.completedRanges.has(Number(match[1]))) {
        toRemove.push(name);
      }
    }
    if (toRemove.length > 0) {
      await Promise.all(
        toRemove.map((name) => rm(join(this.pagesDir, name), { force: true }))
      );
    }
  }

  private async flushPage(
    index: number,
    seq: number,
    hits: SlimMessage[]
  ): Promise<void> {
    const path = join(this.pagesDir, `r${pad(index)}_${pad(seq)}.json`);
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(hits), "utf8");
    await rename(tmp, path);
  }

  private async runRange(index: number, lo: bigint, hi: bigint): Promise<void> {
    if (this.completedRanges.has(index)) return;

    let before: bigint | null = hi;
    let pagesFetched = 0;
    let pagesWritten = 0;
    let matched = 0;
    let scanned = 0;
    const includeAttachments = this.config.includeAttachments !== false;
    let pendingHits: SlimMessage[] = [];
    for (;;) {
      if (this.stopSignal.isSet() || this.fatal) return;
      const batch: DiscordMessage[] = await this.client.messagesBefore(
        this.config.channelId,
        before,
        100,
        this.runSignal
      );
      if (!batch.length) break;

      let keptCount = 0;
      let batchMatched = 0;
      let oldest = 0n;
      for (let i = 0; i < batch.length; i += 1) {
        const message = batch[i];
        const id = toSnowflake(message.id);
        oldest = id;
        if (id < lo) continue;
        keptCount += 1;
        if (
          this.config.authorId === null ||
          message.author?.id === this.config.authorId
        ) {
          pendingHits.push(slimMessage(message, { includeAttachments }));
          batchMatched += 1;
        }
      }

      pagesFetched += 1;
      matched += batchMatched;
      scanned += keptCount;

      if (pendingHits.length >= PAGE_FLUSH_BATCH_SIZE) {
        pagesWritten += 1;
        await this.flushPage(index, pagesWritten, pendingHits);
        pendingHits = [];
      }

      this.stats.pages += 1;
      this.stats.messagesScanned += keptCount;
      this.stats.messagesMatched += batchMatched;

      if (oldest <= lo || batch.length < 100) break;
      before = oldest;
    }

    if (this.stopSignal.isSet() || this.fatal) return;
    if (pendingHits.length > 0) {
      pagesWritten += 1;
      await this.flushPage(index, pagesWritten, pendingHits);
      pendingHits = [];
    }

    const doneFile = this.donePath(index);
    const doneTmp = `${doneFile}.tmp`;
    await writeFile(
      doneTmp,
      JSON.stringify({
        index,
        lo: String(lo),
        hi: String(hi),
        pages: pagesFetched,
        scanned,
        matched,
      }),
      "utf8"
    );
    await rename(doneTmp, doneFile);
    this.completedRanges.add(index);
    this.stats.rangesDone = this.completedRanges.size;
  }

  private async recordError(
    index: number,
    lo: bigint,
    hi: bigint,
    err: unknown
  ): Promise<void> {
    const message = `range ${index} (${lo}-${hi}) failed: ${
      err instanceof Error ? err.message : String(err)
    }`;
    this.stats.errors.push(message);
    await appendFile(this.errorsPath, message + "\n", "utf8");
  }

  private async worker(
    _queue: WorkItem[],
    next: () => WorkItem | undefined
  ): Promise<void> {
    while (!this.stopSignal.isSet() && !this.fatal) {
      const item = next();
      if (!item) return;
      try {
        await this.runRange(item.index, item.lo, item.hi);
      } catch (err) {
        if (this.stopSignal.isSet() || this.fatal) return;
        if (err instanceof DiscordError && [401, 403, 404].includes(err.status)) {
          this.fatal = true;
          this.fatalController.abort(err);
          await this.recordError(item.index, item.lo, item.hi, err);
          return;
        }
        await this.recordError(item.index, item.lo, item.hi, err);
      }
    }
  }

  private async seedFromMarkers(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.doneDir);
    } catch {
      return;
    }
    const tmpFiles: string[] = [];
    const doneEntries: Array<{ index: number; path: string }> = [];
    for (const name of entries) {
      if (name.endsWith(".tmp")) {
        tmpFiles.push(name);
        continue;
      }
      const match = /^(\d+)\.done$/.exec(name);
      if (!match) continue;
      const index = Number(match[1]);
      if (index >= 0 && index < this.ranges.length) {
        doneEntries.push({ index, path: join(this.doneDir, name) });
      }
    }
    if (tmpFiles.length > 0) {
      await Promise.all(
        tmpFiles.map((name) => rm(join(this.doneDir, name), { force: true }))
      );
    }
    let seededPages = 0;
    await Promise.all(
      doneEntries.map(async ({ index, path }) => {
        try {
          const marker = JSON.parse(await readFile(path, "utf8")) as {
            pages?: number;
            scanned?: number;
            matched?: number;
          };
          const pages = Number(marker.pages ?? 0);
          seededPages += pages;
          this.stats.pages += pages;
          this.stats.messagesScanned += Number(marker.scanned ?? 0);
          this.stats.messagesMatched += Number(marker.matched ?? 0);
          this.completedRanges.add(index);
        } catch {
          // Remove corrupt marker so the range is actually retried.
          await rm(path, { force: true });
        }
      })
    );
    this.stats.pagesSeeded = seededPages;
    this.stats.rangesDone = this.completedRanges.size;
  }

  private tick(started: number): void {
    this.stats.elapsed = (performance.now() - started) / 1000;
    this.stats.rangesDone = this.completedRanges.size;
    this.stats.rateLimited = this.client.rateLimited;
    this.progress?.(this.stats);
  }

  async run(): Promise<CrawlReport> {
    await this.prepareWorkdir();
    await mkdir(this.pagesDir, { recursive: true });
    await mkdir(this.doneDir, { recursive: true });
    await this.seedFromMarkers();
    await this.cleanIncompletePages();

    const queue: WorkItem[] = [];
    for (let index = 0; index < this.ranges.length; index += 1) {
      const [lo, hi] = this.ranges[index];
      if (!this.completedRanges.has(index)) queue.push({ index, lo, hi });
    }
    let queueCursor = 0;
    const nextItem = (): WorkItem | undefined => queue[queueCursor++];

    const started = performance.now();
    let finished = false;
    const progressTask = (async () => {
      let lastTick = performance.now();
      let lastProgressAt = lastTick;
      let lastPages = this.stats.pages;
      let lastRangesDone = this.completedRanges.size;
      let lastWarnAt = 0;
      const pollMs = Math.max(
        10,
        Math.min(
          100,
          this.stallThresholdMs !== undefined
            ? Math.floor(this.stallThresholdMs / 4)
            : 100
        )
      );

      while (!finished) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        if (finished) break;
        const now = performance.now();
        if (now - lastTick >= this.progressInterval * 1000) {
          lastTick = now;
          this.tick(started);
        }

        const currentRangesDone = this.completedRanges.size;
        if (
          this.stats.pages !== lastPages ||
          currentRangesDone !== lastRangesDone
        ) {
          lastPages = this.stats.pages;
          lastRangesDone = currentRangesDone;
          lastProgressAt = now;
          continue;
        }

        const diag =
          typeof this.client.getRateLimitDiagnostics === "function"
            ? this.client.getRateLimitDiagnostics()
            : null;
        const threshold =
          this.stallThresholdMs !== undefined
            ? this.stallThresholdMs
            : Math.max(
                DEFAULT_STALL_THRESHOLD_MS,
                (diag ? Math.max(diag.globalWaitMs, diag.limiterWaitMs) : 0) +
                  10_000
              );
        const warnInterval =
          this.stallThresholdMs !== undefined
            ? Math.min(STALL_WARN_INTERVAL_MS, Math.max(20, this.stallThresholdMs))
            : STALL_WARN_INTERVAL_MS;
        const stalledMs = now - lastProgressAt;
        if (stalledMs >= threshold && now - lastWarnAt >= warnInterval) {
          lastWarnAt = now;
          if (typeof this.client.nudgeWaiters === "function") {
            this.client.nudgeWaiters();
          }
          const info: CrawlerStallInfo = {
            channelId: this.config.channelId,
            stalledMs,
            pages: this.stats.pages,
            rangesDone: currentRangesDone,
            rangesTotal: this.stats.rangesTotal,
            diagnostics: diag,
          };
          if (this.onStall) {
            this.onStall(info);
          } else {
            const diagText = diag
              ? `rate=${diag.currentRate.toFixed(2)} globalWaitMs=${Math.round(diag.globalWaitMs)} limiterWaitMs=${Math.round(diag.limiterWaitMs)} inFlight=${diag.totalInFlight} waiters=${diag.totalWaiters}${diag.concurrencyLimit !== undefined ? ` conc=${diag.concurrencyInFlight ?? 0}/${diag.concurrencyLimit}` : ""}`
              : "no-diagnostics";
            console.warn(
              `[crawler] progress stall detected on channel ${info.channelId} (${Math.round(stalledMs)}ms): pages=${info.pages} ranges=${info.rangesDone}/${info.rangesTotal} ${diagText}`
            );
          }
        }
      }
    })();

    const workerCount = Math.min(
      Math.max(1, this.config.workers ?? DEFAULT_WORKERS),
      Math.max(1, queue.length)
    );
    const workers = Array.from(
      { length: workerCount },
      () => this.worker(queue, nextItem)
    );
    let workerFailure: unknown = null;
    try {
      await Promise.all(workers);
    } catch (err) {
      workerFailure = err;
    } finally {
      finished = true;
      await progressTask;
    }
    if (workerFailure) throw workerFailure;
    this.tick(started);

    const report: CrawlReport = { stats: this.stats, empty: false };
    const complete =
      !this.stopSignal.isSet() &&
      this.stats.errors.length === 0 &&
      this.stats.rangesDone === this.stats.rangesTotal;
    if (complete) {
      if (this.stats.messagesMatched === 0) {
        report.empty = true;
      } else {
        try {
          report.assembly = await this.assembleOutput();
        } catch (err) {
          if (!this.config.lineOutput) throw err;
          this.stats.errors.push(
            `assembly failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
    return report;
  }

  private metadata(): Record<string, unknown> {
    const includeAttachments = this.config.includeAttachments !== false;
    return {
      mode: this.config.mode ?? "author",
      channel: {
        id: this.config.channelId,
        name: this.config.channelName ?? null,
      },
      guild: {
        id: this.config.guildId ?? null,
        name: this.config.guildName ?? null,
      },
      target_user_id: this.config.authorId,
      ordering: "chronological (oldest first)",
      attachments_note: includeAttachments
        ? this.config.downloadAttachments
          ? "Attachment metadata is included and the binaries are copied into the export's attachments directory when the crawl finishes. url/proxy_url remain signed CDN links that expire."
          : "Attachment binaries were NOT downloaded. Only metadata is included; url/proxy_url are signed CDN links that expire."
        : "Attachment records were excluded from this export.",
      crawl: {
        ranges: this.config.ranges ?? 140,
        workers: this.config.workers ?? DEFAULT_WORKERS,
        pace_requests_per_second: this.config.rate ?? DEFAULT_RATE,
        pages: this.stats.pages,
        messages_scanned: this.stats.messagesScanned,
        messages_matched: this.stats.messagesMatched,
      },
    };
  }

  private async assembleOutput(): Promise<AssemblyResult> {
    if (this.config.lineOutput) {
      return assembleLines(
        this.config.workdir,
        this.config.outPath,
        this.config.authorId
      );
    }
    return assemble(
      this.config.workdir,
      this.config.outPath,
      this.metadata(),
      this.config.authorId,
      { keepIds: this.config.keepIds }
    );
  }
}

export interface AuthorInfo {
  totalResults: number | null;
  firstTimestamp: string | null;
  firstId: string | null;
  lastTimestamp: string | null;
  lastId: string | null;
}

/** Report where an author's messages sit, without crawling. */
export async function discoverAuthor(
  client: DiscordClient,
  guildId: string,
  channelId: string,
  authorId: string
): Promise<AuthorInfo> {
  const earliest = await client.search(guildId, {
    channelId,
    authorId,
    sortOrder: "asc",
    offset: 0,
  });
  const totalResults = earliest.total_results ?? null;
  const first = earliest.messages?.[0]?.[0];
  if (!totalResults) {
    return {
      totalResults,
      firstTimestamp: first?.timestamp ?? null,
      firstId: first?.id ?? null,
      lastTimestamp: null,
      lastId: null,
    };
  }
  const latest = await client.search(guildId, {
    channelId,
    authorId,
    sortOrder: "desc",
    offset: 0,
  });
  const last = latest.messages?.[0]?.[0];
  return {
    totalResults,
    firstTimestamp: first?.timestamp ?? null,
    firstId: first?.id ?? null,
    lastTimestamp: last?.timestamp ?? null,
    lastId: last?.id ?? null,
  };
}

export { AssemblyError };
