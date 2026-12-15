/**
 * HTTP client for the bits of the Discord REST API this tool needs.
 *
 * Two behaviours here are not obvious and cost real time to discover:
 *
 * - Discord may omit rate-limit headers on some channel-history responses, so
 *   request pacing is shared across all workers via a conservative AIMD
 *   limiter and an adaptive concurrency controller, while header-backed routes
 *   proactively learn per-route bucket limits and window durations from
 *   ``X-RateLimit-*`` headers to stay under limits before hitting 429.
 * - ``before`` and ``after`` cannot be combined. When both are present Discord
 *   honours ``after``, ignores ``before``, and keeps serving the same first
 *   page, which silently duplicates thousands of records. Every walk here
 *   therefore uses exactly one cursor.
 */
import { VERSION } from "./version.js";
import { sleep } from "./util.js";

export const API_BASE = "https://discord.com/api/v10";
export const BOT_USER_AGENT = `DiscordBot (https://github.com/Rynowastaken/discord-messages-exporter, ${VERSION})`;
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const DEFAULT_RATE = 3;
export const DEFAULT_WORKERS = 4;

const MAX_SEARCH_INDEX_RETRIES = 40;
const MAX_BUCKET_WAIT_MS = 5_000;
const MAX_HEADER_RESET_MS = 60_000;
const MIN_WINDOW_MS = 20;
const BUCKET_RESET_PAD_MS = 25;
const BUCKET_TARGET_UTILIZATION = 0.94;
const BUCKET_PACING_JITTER_FRAC = 0.06;
const BUCKET_RESERVE_THRESHOLD = 10;
const TIGHT_BUCKET_RATE_THRESHOLD = 1.5;

export interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
  discriminator?: string;
  bot?: boolean;
  avatar?: string | null;
}

export interface DiscordAttachment {
  id?: string;
  filename?: string;
  size?: number;
  content_type?: string | null;
  width?: number | null;
  height?: number | null;
  url?: string;
  proxy_url?: string;
}

export interface DiscordMessage {
  id: string;
  channel_id?: string;
  timestamp?: string;
  edited_timestamp?: string | null;
  type?: number;
  pinned?: boolean;
  content?: string;
  author?: DiscordUser;
  mentions?: DiscordUser[];
  attachments?: DiscordAttachment[];
  embeds?: unknown[];
  sticker_items?: unknown[];
  reactions?: Array<{
    emoji?: { name?: string | null; id?: string | null; animated?: boolean };
    count?: number;
  }>;
  message_reference?: unknown;
  message_snapshots?: unknown[];
  referenced_message?: {
    id?: string;
    author?: DiscordUser;
    content?: string;
  } | null;
  thread?: { id?: string; name?: string } | null;
  flags?: number;
}

export interface DiscordChannel {
  id: string;
  name?: string;
  guild_id?: string | null;
  type?: number;
  position?: number;
}

export interface DiscordGuild {
  id: string;
  name?: string;
  icon?: string | null;
}

export interface GuildSummary {
  id: string;
  name: string;
  icon?: string | null;
}

export interface DiscordMember {
  user?: DiscordUser;
  nick?: string | null;
}

export interface SearchResponse {
  total_results?: number | null;
  messages?: DiscordMessage[][];
}

export class DiscordError extends Error {
  readonly status: number;
  readonly body: string;
  readonly path: string;

  constructor(status: number, body: string, path: string) {
    super(`HTTP ${status} on ${path}: ${body.slice(0, 300)}`);
    this.name = "DiscordError";
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

export interface RateLimiterOptions {
  initialRate?: number;
  minRate?: number;
  decreaseFactor?: number;
  additiveIncrease?: number;
  recoveryStreak?: number;
  jitterFraction?: number;
  now?: () => number;
  random?: () => number;
}

export type RateLimitScope = "global" | "shared" | "cloudflare" | "user";

export type ConcurrencyPressureReason =
  | "global_429"
  | "cloudflare_429"
  | "transient_403"
  | "bucket_429"
  | "tight_bucket";

export interface AdaptiveConcurrencyOptions {
  maxConcurrency: number;
  initialConcurrency?: number;
  minConcurrency?: number;
  decreaseFactor?: number;
  recoveryStreak?: number;
  pressureDebounceMs?: number;
  now?: () => number;
}

export interface ConcurrencyPermit {
  release(): void;
}

export interface RateLimitDiagnostics {
  currentRate: number;
  globalWaitMs: number;
  limiterWaitMs: number;
  totalInFlight: number;
  totalWaiters: number;
  requests: number;
  rateLimited: number;
  concurrencyLimit?: number;
  concurrencyMax?: number;
  concurrencyInFlight?: number;
  concurrencyWaiters?: number;
  learnedBuckets?: number;
}

/**
 * Evenly spacing requests, shared across all workers, with true AIMD 429 backoff.
 *
 * Uses a cancellable FIFO pacing gate so only the head waiter sleeps for and
 * advances `next`. Aborted or cancelled waiters never burn future pacing slots.
 */
export class RateLimiter {
  private readonly maxRate: number;
  private readonly minRate: number;
  private readonly decreaseFactor: number;
  private readonly additiveIncrease: number;
  private readonly recoveryStreak: number;
  private readonly jitterFraction: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private effectiveRate: number;
  private next = 0;
  private started = false;
  private lastPenaltyAt = -Infinity;
  private successStreak = 0;
  private headActive = false;
  private readonly queue: Array<() => void> = [];

  constructor(rate: number, options: RateLimiterOptions = {}) {
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("rate must be > 0");
    }
    this.maxRate = rate;

    const rawMinRate = options.minRate ?? Math.min(rate, 1.0);
    if (!Number.isFinite(rawMinRate) || rawMinRate <= 0) {
      throw new Error("minRate must be > 0");
    }
    this.minRate = Math.min(rate, rawMinRate);

    const rawInitialRate = options.initialRate ?? rate;
    if (!Number.isFinite(rawInitialRate) || rawInitialRate <= 0) {
      throw new Error("initialRate must be > 0");
    }
    this.effectiveRate = Math.min(
      this.maxRate,
      Math.max(this.minRate, rawInitialRate)
    );

    const decreaseFactor = options.decreaseFactor ?? 0.65;
    if (
      !Number.isFinite(decreaseFactor) ||
      decreaseFactor <= 0 ||
      decreaseFactor >= 1
    ) {
      throw new Error("decreaseFactor must be in (0, 1)");
    }
    this.decreaseFactor = decreaseFactor;

    const additiveIncrease = options.additiveIncrease ?? 0.15;
    if (!Number.isFinite(additiveIncrease) || additiveIncrease < 0) {
      throw new Error("additiveIncrease must be >= 0");
    }
    this.additiveIncrease = additiveIncrease;

    const recoveryStreak = options.recoveryStreak ?? 25;
    if (!Number.isFinite(recoveryStreak) || recoveryStreak < 1) {
      throw new Error("recoveryStreak must be >= 1");
    }
    this.recoveryStreak = Math.trunc(recoveryStreak);

    const jitterFraction = options.jitterFraction ?? 0.08;
    if (!Number.isFinite(jitterFraction) || jitterFraction < 0) {
      throw new Error("jitterFraction must be >= 0");
    }
    this.jitterFraction = Math.min(0.5, jitterFraction);

    this.now = options.now ?? (() => performance.now());
    this.random = options.random ?? Math.random;
  }

  get currentRate(): number {
    return this.effectiveRate;
  }

  get pausedRemainingMs(): number {
    if (!this.started) return 0;
    return Math.max(0, this.next - this.now());
  }

  pauseUntil(untilMs: number): void {
    if (!Number.isFinite(untilMs)) return;
    if (!this.started || untilMs > this.next) {
      this.started = true;
      this.next = untilMs;
    }
  }

  onRateLimit(
    retryAfterMs = 1000,
    options: { pauseGlobal?: boolean; factor?: number } = {}
  ): void {
    const now = this.now();
    const clampedRetry =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 1000;
    const debounceWindow = Math.max(1000, Math.min(clampedRetry, 5000));
    const factor =
      options.factor !== undefined &&
      Number.isFinite(options.factor) &&
      options.factor > 0 &&
      options.factor < 1
        ? options.factor
        : this.decreaseFactor;
    this.successStreak = 0;
    if (now - this.lastPenaltyAt >= debounceWindow) {
      this.lastPenaltyAt = now;
      this.effectiveRate = Math.max(
        this.minRate,
        this.effectiveRate * factor
      );
    }
    if (options.pauseGlobal !== false) {
      this.pauseUntil(now + clampedRetry);
    }
  }

  onSuccess(): void {
    if (this.effectiveRate >= this.maxRate) {
      this.successStreak = 0;
      return;
    }
    this.successStreak += 1;
    if (this.successStreak >= this.recoveryStreak) {
      this.successStreak = 0;
      this.effectiveRate = Math.min(
        this.maxRate,
        this.effectiveRate + this.additiveIncrease
      );
    }
  }

  private acquireTurn(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("aborted")
      );
    }
    if (!this.headActive) {
      this.headActive = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(onWake);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error("aborted")
        );
      };
      this.queue.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaseTurn(): void {
    const nextWake = this.queue.shift();
    if (nextWake) {
      nextWake();
    } else {
      this.headActive = false;
    }
  }

  async wait(signal?: AbortSignal): Promise<void> {
    await this.acquireTurn(signal);
    try {
      for (;;) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error("aborted");
        }
        const now = this.now();
        if (!this.started) {
          this.started = true;
          this.next = now;
        }
        const target = this.next > now ? this.next : now;
        const delay = target - now;
        if (delay > 0) {
          await sleep(delay, signal);
          continue;
        }
        const baseInterval = 1000 / this.effectiveRate;
        const jitterScale =
          this.jitterFraction > 0
            ? 1 + (this.random() * 2 - 1) * this.jitterFraction
            : 1;
        const maxDriftCompensation = Math.min(50, baseInterval * 0.25);
        const anchor = Math.max(this.next, now - maxDriftCompensation);
        this.next = Math.max(this.next, anchor + baseInterval * jitterScale);
        return;
      }
    } finally {
      this.releaseTurn();
    }
  }
}

/**
 * Adaptive in-flight concurrency gate shared across all workers.
 *
 * Drops concurrency rapidly under rate-limit / WAF pressure and recovers
 * conservatively (+1 permit only after a sustained streak of clean responses).
 * Permits are idempotent and waiters are cancellable via AbortSignal.
 */
export class AdaptiveConcurrencyController {
  private readonly maxLimit: number;
  private readonly minLimit: number;
  private readonly decreaseFactor: number;
  private readonly recoveryStreak: number;
  private readonly pressureDebounceMs: number;
  private readonly now: () => number;

  private limit: number;
  private inFlight = 0;
  private successStreak = 0;
  private lastPressureAt = -Infinity;
  private readonly waiters: Array<() => void> = [];

  constructor(options: AdaptiveConcurrencyOptions) {
    if (!Number.isFinite(options.maxConcurrency) || options.maxConcurrency < 1) {
      throw new Error("maxConcurrency must be >= 1");
    }
    this.maxLimit = Math.trunc(options.maxConcurrency);

    const rawMin = options.minConcurrency ?? 1;
    if (!Number.isFinite(rawMin) || rawMin < 1) {
      throw new Error("minConcurrency must be >= 1");
    }
    this.minLimit = Math.min(this.maxLimit, Math.trunc(rawMin));

    const rawInitial = options.initialConcurrency ?? this.maxLimit;
    if (!Number.isFinite(rawInitial) || rawInitial < 1) {
      throw new Error("initialConcurrency must be >= 1");
    }
    this.limit = Math.min(
      this.maxLimit,
      Math.max(this.minLimit, Math.trunc(rawInitial))
    );

    const decreaseFactor = options.decreaseFactor ?? 0.5;
    if (
      !Number.isFinite(decreaseFactor) ||
      decreaseFactor <= 0 ||
      decreaseFactor >= 1
    ) {
      throw new Error("decreaseFactor must be in (0, 1)");
    }
    this.decreaseFactor = decreaseFactor;

    const recoveryStreak = options.recoveryStreak ?? 30;
    if (!Number.isFinite(recoveryStreak) || recoveryStreak < 1) {
      throw new Error("recoveryStreak must be >= 1");
    }
    this.recoveryStreak = Math.trunc(recoveryStreak);

    const pressureDebounceMs = options.pressureDebounceMs ?? 1_500;
    if (!Number.isFinite(pressureDebounceMs) || pressureDebounceMs < 0) {
      throw new Error("pressureDebounceMs must be >= 0");
    }
    this.pressureDebounceMs = pressureDebounceMs;

    this.now = options.now ?? (() => performance.now());
  }

  get currentLimit(): number {
    return this.limit;
  }

  get maxConcurrency(): number {
    return this.maxLimit;
  }

  get activeCount(): number {
    return this.inFlight;
  }

  get waiterCount(): number {
    return this.waiters.length;
  }

  private createPermit(): ConcurrencyPermit {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.drainWaiters();
      },
    };
  }

  private drainWaiters(): void {
    while (this.inFlight < this.limit && this.waiters.length > 0) {
      const wake = this.waiters.shift()!;
      wake();
    }
  }

  acquire(signal?: AbortSignal): Promise<ConcurrencyPermit> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("aborted")
      );
    }
    if (this.inFlight < this.limit && this.waiters.length === 0) {
      this.inFlight += 1;
      return Promise.resolve(this.createPermit());
    }
    return new Promise<ConcurrencyPermit>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener("abort", onAbort);
        this.inFlight += 1;
        resolve(this.createPermit());
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(onWake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error("aborted")
        );
      };
      this.waiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  onPressure(reason: ConcurrencyPressureReason): void {
    const now = this.now();
    this.successStreak = 0;

    if (
      reason === "global_429" ||
      reason === "cloudflare_429" ||
      reason === "transient_403"
    ) {
      this.lastPressureAt = now;
      this.limit = this.minLimit;
      return;
    }

    if (now - this.lastPressureAt < this.pressureDebounceMs) {
      return;
    }
    this.lastPressureAt = now;

    if (reason === "bucket_429") {
      this.limit = Math.max(
        this.minLimit,
        Math.floor(this.limit * this.decreaseFactor)
      );
    } else if (reason === "tight_bucket" && this.limit > 2) {
      this.limit = Math.max(this.minLimit, this.limit - 1);
    }
  }

  onSuccess(): void {
    if (this.limit >= this.maxLimit) {
      this.successStreak = 0;
      return;
    }
    this.successStreak += 1;
    if (this.successStreak >= this.recoveryStreak) {
      this.successStreak = 0;
      this.limit = Math.min(this.maxLimit, this.limit + 1);
      this.drainWaiters();
    }
  }

  nudge(): void {
    this.drainWaiters();
  }
}

interface BucketState {
  key: string;
  limit: number;
  remaining: number;
  resetAt: number;
  windowMs: number | null;
  windowSamples: number;
  nextAllowedAt: number;
  inFlight: number;
  provisional: boolean;
  headerless: boolean;
  waiters: Array<() => void>;
}

function updateWindowEstimate(
  bucket: BucketState,
  limit: number,
  remaining: number,
  resetAfterMs: number
): void {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(resetAfterMs)) {
    return;
  }
  const clamped = Math.max(
    MIN_WINDOW_MS,
    Math.min(MAX_HEADER_RESET_MS, resetAfterMs)
  );
  const isFreshWindow =
    remaining === limit - 1 || (limit === 1 && remaining === 0);
  if (isFreshWindow) {
    if (bucket.windowMs === null) {
      bucket.windowMs = clamped;
    } else {
      bucket.windowMs = Math.max(
        clamped * 0.9,
        bucket.windowMs * 0.7 + clamped * 0.3
      );
    }
    bucket.windowSamples += 1;
  } else if (bucket.windowMs === null) {
    const consumed = Math.max(1, limit - remaining);
    const extrapolated =
      consumed < limit
        ? Math.min(clamped * 2, clamped * (limit / (limit - consumed)))
        : clamped;
    bucket.windowMs = Math.max(
      MIN_WINDOW_MS,
      Math.min(MAX_HEADER_RESET_MS, extrapolated)
    );
  } else if (clamped > bucket.windowMs) {
    bucket.windowMs = clamped;
  }
}

function routeBucketKey(path: string): string {
  // Discord rate-limit buckets are keyed by route + major parameter (channel/guild).
  return path.replace(
    /(\/(?:messages|members|users|webhooks|reactions)\/)(\d+)/g,
    "$1:id"
  );
}

function backoffWithJitter(
  attempt: number,
  baseMs = 1000,
  capMs = 30_000
): number {
  const exp = Math.min(baseMs * 2 ** attempt, capMs);
  return exp * (0.5 + Math.random() * 0.5);
}

function isDiscordJsonError(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as unknown;
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      ("code" in parsed || "message" in parsed)
    );
  } catch {
    return false;
  }
}

export function parseRetryAfterHeader(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, (parsedDate - Date.now()) / 1000);
  }
  return null;
}

export function classifyRateLimitScope(
  body: string,
  headers: Headers
): RateLimitScope {
  let parsed: { global?: unknown } | null = null;
  let isJson = false;
  try {
    const value = JSON.parse(body) as unknown;
    if (value !== null && typeof value === "object") {
      parsed = value as { global?: unknown };
      isJson = true;
    }
  } catch {
    isJson = false;
  }

  const scopeHeader = headers.get("x-ratelimit-scope")?.trim().toLowerCase();
  const globalHeader = headers.get("x-ratelimit-global")?.trim().toLowerCase();

  if (
    globalHeader === "true" ||
    scopeHeader === "global" ||
    parsed?.global === true
  ) {
    return "global";
  }
  if (scopeHeader === "shared") {
    return "shared";
  }
  if (
    isJson &&
    (parsed?.global === false ||
      Boolean(headers.get("x-ratelimit-bucket")) ||
      scopeHeader === "user")
  ) {
    return "user";
  }
  if (!isJson || !headers.get("x-ratelimit-bucket")) {
    return "cloudflare";
  }
  return "user";
}

export interface DiscordClientOptions {
  rate?: number;
  initialRate?: number;
  minRate?: number;
  decreaseFactor?: number;
  additiveIncrease?: number;
  recoveryStreak?: number;
  jitterFraction?: number;
  maxConcurrency?: number;
  initialConcurrency?: number;
  concurrencyRecoveryStreak?: number;
  timeout?: number;
  maxRetries?: number;
  isBot?: boolean;
  userAgent?: string;
}

export class DiscordClient {
  readonly #token: string;
  private readonly prefix: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxSearchIndexRetries = MAX_SEARCH_INDEX_RETRIES;
  private readonly userAgent: string;
  private readonly limiter: RateLimiter;
  private readonly concurrency: AdaptiveConcurrencyController;
  private readonly routeToBucket = new Map<string, string>();
  private readonly buckets = new Map<string, BucketState>();
  private globalResetAt = 0;
  requests = 0;
  rateLimited = 0;

  constructor(token: string, options: DiscordClientOptions = {}) {
    if (!token) throw new Error("a Discord token is required");
    this.#token = token;
    this.prefix = options.isBot ? "Bot " : "";
    this.timeoutMs = (options.timeout ?? 45) * 1000;
    this.maxRetries = options.maxRetries ?? 12;
    this.userAgent =
      options.userAgent ?? (options.isBot ? BOT_USER_AGENT : DEFAULT_USER_AGENT);

    const ceilingRate = options.rate ?? DEFAULT_RATE;
    const initialRate =
      options.initialRate ??
      (ceilingRate <= 50
        ? Math.min(
            ceilingRate,
            Math.min(5, Math.max(1.5, Number((ceilingRate * 0.7).toFixed(2))))
          )
        : ceilingRate);
    const minRate =
      options.minRate ?? Math.min(ceilingRate, 0.4);
    this.limiter = new RateLimiter(ceilingRate, {
      initialRate,
      minRate,
      decreaseFactor: options.decreaseFactor ?? 0.5,
      additiveIncrease: options.additiveIncrease ?? 0.25,
      recoveryStreak: options.recoveryStreak ?? 10,
      jitterFraction: options.jitterFraction ?? 0.1,
    });

    const maxConcurrency =
      options.maxConcurrency ?? (ceilingRate > 50 ? 8 : DEFAULT_WORKERS);
    const initialConcurrency =
      options.initialConcurrency ??
      Math.min(maxConcurrency, ceilingRate > 50 ? 4 : 2);
    this.concurrency = new AdaptiveConcurrencyController({
      maxConcurrency,
      initialConcurrency,
      minConcurrency: 1,
      decreaseFactor: 0.5,
      recoveryStreak: options.concurrencyRecoveryStreak ?? 10,
      pressureDebounceMs: 1_500,
    });
  }

  get currentRate(): number {
    return this.limiter.currentRate;
  }

  get currentConcurrency(): number {
    return this.concurrency.currentLimit;
  }

  getRateLimitDiagnostics(): RateLimitDiagnostics {
    const now = performance.now();
    let totalInFlight = 0;
    let totalWaiters = 0;
    let learnedBuckets = 0;
    for (const bucket of this.buckets.values()) {
      totalInFlight += bucket.inFlight;
      totalWaiters += bucket.waiters.length;
      if (!bucket.provisional && !bucket.headerless && bucket.windowMs !== null) {
        learnedBuckets += 1;
      }
    }
    return {
      currentRate: this.limiter.currentRate,
      globalWaitMs: Math.max(0, this.globalResetAt - now),
      limiterWaitMs: this.limiter.pausedRemainingMs,
      totalInFlight,
      totalWaiters,
      requests: this.requests,
      rateLimited: this.rateLimited,
      concurrencyLimit: this.concurrency.currentLimit,
      concurrencyMax: this.concurrency.maxConcurrency,
      concurrencyInFlight: this.concurrency.activeCount,
      concurrencyWaiters: this.concurrency.waiterCount,
      learnedBuckets,
    };
  }

  nudgeWaiters(): void {
    const now = performance.now();
    if (this.globalResetAt > now) return;
    this.concurrency.nudge();
    for (const bucket of this.buckets.values()) {
      if (bucket.waiters.length === 0) continue;
      if (bucket.resetAt <= now || bucket.remaining > bucket.inFlight) {
        this.notifyBucket(bucket);
      }
    }
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `${this.prefix}${this.#token}`,
      "User-Agent": this.userAgent,
      Accept: "*/*",
    };
  }

  private getOrCreateBucket(routeKey: string): BucketState {
    const mappedKey = this.routeToBucket.get(routeKey) ?? routeKey;
    let bucket = this.buckets.get(mappedKey);
    if (!bucket) {
      bucket = {
        key: mappedKey,
        limit: 1,
        remaining: 1,
        resetAt: 0,
        windowMs: null,
        windowSamples: 0,
        nextAllowedAt: 0,
        inFlight: 0,
        provisional: true,
        headerless: false,
        waiters: [],
      };
      this.buckets.set(mappedKey, bucket);
      this.routeToBucket.set(routeKey, mappedKey);
    }
    return bucket;
  }

  private notifyBucket(bucket: BucketState, count?: number): void {
    if (bucket.waiters.length === 0) return;
    const toWake =
      count === undefined
        ? bucket.waiters.length
        : Math.max(1, Math.min(bucket.waiters.length, Math.trunc(count)));
    const waiters = bucket.waiters.splice(0, toWake);
    for (const wake of waiters) wake();
  }

  private effectiveBucketRemaining(bucket: BucketState): number {
    if (!Number.isFinite(bucket.remaining)) return Infinity;
    const reserve =
      Number.isFinite(bucket.limit) && bucket.limit >= BUCKET_RESERVE_THRESHOLD
        ? 1
        : 0;
    return Math.max(0, bucket.remaining - reserve);
  }

  private routeConcurrencyCap(bucket: BucketState): number {
    if (bucket.headerless) {
      return Math.max(1, this.concurrency.currentLimit);
    }
    return this.effectiveBucketRemaining(bucket);
  }

  private advanceBucketPacing(bucket: BucketState, now: number): void {
    if (
      bucket.headerless ||
      bucket.windowMs === null ||
      !Number.isFinite(bucket.limit) ||
      bucket.limit <= 1
    ) {
      return;
    }
    const effectiveRemaining = Math.max(1, this.effectiveBucketRemaining(bucket));
    const idealIntervalMs =
      bucket.windowMs / (bucket.limit * BUCKET_TARGET_UTILIZATION);
    const budgetIntervalMs =
      bucket.resetAt > now
        ? Math.max(0, bucket.resetAt - now) / effectiveRemaining
        : 0;
    const spacingMs = Math.min(
      bucket.windowMs,
      Math.max(idealIntervalMs, budgetIntervalMs * 0.9)
    );
    const jittered = spacingMs * (1 + Math.random() * BUCKET_PACING_JITTER_FRAC);
    bucket.nextAllowedAt = Math.max(bucket.nextAllowedAt, now + jittered);
  }

  private releaseBucketReservation(bucket: BucketState): void {
    bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    const cap = this.routeConcurrencyCap(bucket);
    const wakeCount = Number.isFinite(cap)
      ? Math.max(1, cap - bucket.inFlight)
      : undefined;
    this.notifyBucket(bucket, wakeCount);
  }

  private waitForBucketNotification(
    bucket: BucketState,
    maxWaitMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("aborted")
      );
    }
    const boundedWaitMs = Math.max(10, Math.min(MAX_BUCKET_WAIT_MS, maxWaitMs));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = bucket.waiters.indexOf(onWake);
        if (idx >= 0) bucket.waiters.splice(idx, 1);
      };
      const onWake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          signal?.reason instanceof Error ? signal.reason : new Error("aborted")
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, boundedWaitMs);
      bucket.waiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private wakeupJitter(waitMs: number): number {
    return Math.min(250, Math.max(5, waitMs * (0.05 + Math.random() * 0.1)));
  }

  private async waitForRateLimits(
    routeKey: string,
    signal?: AbortSignal
  ): Promise<{ bucket: BucketState; permit: ConcurrencyPermit }> {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("aborted");
      }
      const now = performance.now();
      const bucket = this.getOrCreateBucket(routeKey);

      if (
        (bucket.resetAt > 0 && bucket.resetAt <= now) ||
        (bucket.remaining <= 0 && bucket.resetAt <= now)
      ) {
        bucket.remaining = bucket.limit > 0 ? bucket.limit : 1;
        bucket.resetAt = 0;
      }

      const effectiveRemaining = this.effectiveBucketRemaining(bucket);

      // Hold zero permits and zero bucket reservations while sleeping on cooldowns
      // or proactive per-bucket spacing.
      let cooldownWaitMs = this.globalResetAt - now;
      if (effectiveRemaining <= 0 && bucket.resetAt > now) {
        cooldownWaitMs = Math.max(cooldownWaitMs, bucket.resetAt - now);
      }
      const pacingWaitMs =
        !bucket.headerless && bucket.nextAllowedAt > now
          ? bucket.nextAllowedAt - now
          : 0;
      const waitMs = Math.max(cooldownWaitMs, pacingWaitMs);
      if (waitMs > 0) {
        // Apply wakeup jitter on cooldown releases to prevent thundering herd;
        // proactive nextAllowedAt already includes BUCKET_PACING_JITTER_FRAC.
        const sleepMs =
          cooldownWaitMs > 0 ? waitMs + this.wakeupJitter(waitMs) : waitMs;
        await sleep(sleepMs, signal);
        continue;
      }

      const routeCap = this.routeConcurrencyCap(bucket);
      const available = routeCap - bucket.inFlight;
      if (available <= 0) {
        if (bucket.inFlight > 0) {
          const maxWait =
            bucket.resetAt > now
              ? bucket.resetAt - now + this.wakeupJitter(bucket.resetAt - now)
              : MAX_BUCKET_WAIT_MS;
          await this.waitForBucketNotification(bucket, maxWait, signal);
          continue;
        }
        if (bucket.resetAt > now) {
          const bucketWait = bucket.resetAt - now;
          await sleep(bucketWait + this.wakeupJitter(bucketWait), signal);
          continue;
        }
      }

      // Acquire global adaptive concurrency permit before reserving bucket slot.
      const permit = await this.concurrency.acquire(signal);

      const afterPermit = performance.now();
      const currentBucket = this.getOrCreateBucket(routeKey);
      if (
        (currentBucket.resetAt > 0 && currentBucket.resetAt <= afterPermit) ||
        (currentBucket.remaining <= 0 && currentBucket.resetAt <= afterPermit)
      ) {
        currentBucket.remaining =
          currentBucket.limit > 0 ? currentBucket.limit : 1;
        currentBucket.resetAt = 0;
      }

      const currentEffectiveRemaining =
        this.effectiveBucketRemaining(currentBucket);
      const currentRouteCap = this.routeConcurrencyCap(currentBucket);
      if (
        this.globalResetAt > afterPermit ||
        (currentEffectiveRemaining <= 0 &&
          currentBucket.resetAt > afterPermit) ||
        (!currentBucket.headerless &&
          currentBucket.nextAllowedAt > afterPermit) ||
        currentRouteCap - currentBucket.inFlight <= 0
      ) {
        permit.release();
        continue;
      }

      // Reserve the bucket slot BEFORE waiting on the global limiter so
      // losing or aborted waiters never consume future pacing slots.
      currentBucket.inFlight += 1;
      this.advanceBucketPacing(currentBucket, afterPermit);
      try {
        await this.limiter.wait(signal);
      } catch (err) {
        this.releaseBucketReservation(currentBucket);
        permit.release();
        throw err;
      }

      const afterPace = performance.now();
      if (
        this.globalResetAt > afterPace ||
        (currentBucket.remaining <= 0 && currentBucket.resetAt > afterPace)
      ) {
        this.releaseBucketReservation(currentBucket);
        permit.release();
        continue;
      }

      return { bucket: currentBucket, permit };
    }
  }

  private updateBucketHeaders(
    routeKey: string,
    headers: Headers,
    responseOk: boolean
  ): void {
    const bucketId = headers.get("x-ratelimit-bucket");
    const limitRaw = headers.get("x-ratelimit-limit");
    const remainingRaw = headers.get("x-ratelimit-remaining");
    const resetAfterRaw = headers.get("x-ratelimit-reset-after");
    const resetRaw = headers.get("x-ratelimit-reset");

    let resetAfterMs: number | null = null;
    if (resetAfterRaw !== null && resetAfterRaw.trim() !== "") {
      const resetAfterSec = Number(resetAfterRaw.trim());
      if (Number.isFinite(resetAfterSec) && resetAfterSec >= 0) {
        resetAfterMs = resetAfterSec * 1000;
      }
    }
    if (resetAfterMs === null && resetRaw !== null && resetRaw.trim() !== "") {
      const resetEpochSec = Number(resetRaw.trim());
      if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
        const dateHeader = headers.get("date");
        const parsedServerDate =
          dateHeader !== null ? Date.parse(dateHeader) : NaN;
        const serverNowMs = Number.isFinite(parsedServerDate)
          ? parsedServerDate
          : Date.now();
        resetAfterMs = Math.max(0, resetEpochSec * 1000 - serverNowMs);
      }
    }
    if (resetAfterMs === null && !responseOk) {
      const retrySec = parseRetryAfterHeader(headers.get("retry-after"));
      if (retrySec !== null) {
        resetAfterMs = retrySec * 1000;
      }
    }
    if (resetAfterMs !== null && responseOk) {
      resetAfterMs = Math.min(resetAfterMs, MAX_HEADER_RESET_MS);
    }

    if (
      remainingRaw === null ||
      remainingRaw.trim() === "" ||
      resetAfterMs === null
    ) {
      if (responseOk) {
        const existingKey = this.routeToBucket.get(routeKey);
        const existing = existingKey ? this.buckets.get(existingKey) : undefined;
        if (
          existing &&
          (existing.provisional || !Number.isFinite(existing.limit))
        ) {
          existing.provisional = false;
          existing.headerless = true;
          existing.limit = Infinity;
          existing.remaining = Infinity;
          existing.resetAt = 0;
          existing.windowMs = null;
          existing.nextAllowedAt = 0;
          this.notifyBucket(existing);
        }
      }
      return;
    }

    const remaining = Number(remainingRaw.trim());
    if (!Number.isFinite(remaining) || remaining < 0) return;

    const parsedLimit =
      limitRaw !== null && limitRaw.trim() !== ""
        ? Number(limitRaw.trim())
        : NaN;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;

    const now = performance.now();
    const resetAt = now + resetAfterMs + BUCKET_RESET_PAD_MS;
    const prevKey = this.routeToBucket.get(routeKey);
    const bucketKey = bucketId
      ? `${routeKey}:${bucketId}`
      : (prevKey ?? routeKey);
    this.routeToBucket.set(routeKey, bucketKey);

    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      const learnedLimit = limit ?? Math.max(1, remaining + 1);
      bucket = {
        key: bucketKey,
        limit: learnedLimit,
        remaining,
        resetAt,
        windowMs: null,
        windowSamples: 0,
        nextAllowedAt: 0,
        inFlight: 0,
        provisional: false,
        headerless: false,
        waiters: [],
      };
      updateWindowEstimate(bucket, learnedLimit, remaining, resetAfterMs);
      this.buckets.set(bucketKey, bucket);
      if (prevKey && prevKey !== bucketKey) {
        const prevBucket = this.buckets.get(prevKey);
        if (prevBucket) this.notifyBucket(prevBucket);
      }
      this.checkTightBucket(bucket);
      return;
    }

    const wasProvisional = bucket.provisional;
    bucket.provisional = false;
    bucket.headerless = false;
    if (limit !== undefined) {
      bucket.limit = limit;
    }

    updateWindowEstimate(bucket, bucket.limit, remaining, resetAfterMs);

    if (wasProvisional || bucket.resetAt <= now) {
      bucket.remaining = remaining;
      bucket.resetAt = resetAt;
    } else if (resetAt > bucket.resetAt + 250 && remaining > 0) {
      // Newer rate-limit window started while response was in flight.
      bucket.remaining = remaining;
      bucket.resetAt = resetAt;
    } else {
      // Same window: keep remaining monotonic so out-of-order responses never inflate it.
      bucket.remaining = Math.min(bucket.remaining, remaining);
      bucket.resetAt = Math.max(bucket.resetAt, resetAt);
    }

    this.checkTightBucket(bucket);

    const effRem = this.effectiveBucketRemaining(bucket);
    if (effRem > bucket.inFlight) {
      const wakeCount = Number.isFinite(effRem)
        ? effRem - bucket.inFlight
        : undefined;
      this.notifyBucket(bucket, wakeCount);
    }
  }

  private checkTightBucket(bucket: BucketState): void {
    if (
      bucket.headerless ||
      bucket.windowMs === null ||
      !Number.isFinite(bucket.limit) ||
      bucket.windowMs <= 0
    ) {
      return;
    }
    const nominalRate = (bucket.limit * 1000) / bucket.windowMs;
    if (nominalRate < TIGHT_BUCKET_RATE_THRESHOLD) {
      this.concurrency.onPressure("tight_bucket");
    }
  }

  async get<T>(
    path: string,
    params: Record<string, string | number | bigint | null | undefined> = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<T> {
    const url = new URL(API_BASE + path);
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    const routeKey = routeBucketKey(path);
    const externalSignal = options.signal;

    let lastError: string | null = null;
    let errorAttempt = 0;
    let searchIndexAttempt = 0;
    let rateLimitAttempt = 0;
    for (;;) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason instanceof Error
          ? externalSignal.reason
          : new Error("aborted");
      }
      const { bucket: reservedBucket, permit } = await this.waitForRateLimits(
        routeKey,
        externalSignal
      );
      let sleepAfterMs = 0;
      try {
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const signal = externalSignal
          ? AbortSignal.any([externalSignal, timeoutSignal])
          : timeoutSignal;
        const response = await fetch(url, {
          headers: this.headers(),
          signal,
        });
        this.updateBucketHeaders(routeKey, response.headers, response.ok);
        if (response.status === 202) {
          // Discord returns 202 while building a channel/guild search index.
          lastError = "HTTP 202";
          const body = await response.text();
          searchIndexAttempt += 1;
          if (searchIndexAttempt >= this.maxSearchIndexRetries) {
            throw new DiscordError(
              0,
              `gave up after ${searchIndexAttempt} rate-limit attempts: ${lastError}`,
              url.toString()
            );
          }
          sleepAfterMs =
            this.retryAfter(body, response.headers, searchIndexAttempt - 1) *
            1000;
        } else if (response.ok) {
          this.requests += 1;
          this.limiter.onSuccess();
          this.concurrency.onSuccess();
          return (await response.json()) as T;
        } else {
          const body = await response.text();
          if (response.status === 429) {
            this.rateLimited += 1;
            lastError = "HTTP 429";
            rateLimitAttempt += 1;
            const delayMs =
              this.retryAfter(
                body,
                response.headers,
                rateLimitAttempt - 1,
                2.0,
                60
              ) * 1000;
            const until = performance.now() + delayMs;
            const scope = classifyRateLimitScope(body, response.headers);
            if (
              scope === "global" ||
              scope === "shared" ||
              scope === "cloudflare"
            ) {
              this.globalResetAt = Math.max(this.globalResetAt, until);
              this.limiter.onRateLimit(delayMs, {
                pauseGlobal: true,
                factor: scope === "cloudflare" ? 0.4 : undefined,
              });
              this.concurrency.onPressure(
                scope === "cloudflare" ? "cloudflare_429" : "global_429"
              );
            } else {
              const headerBucket = response.headers.get("x-ratelimit-bucket");
              const bucketKey = headerBucket
                ? `${routeKey}:${headerBucket}`
                : (this.routeToBucket.get(routeKey) ?? routeKey);
              this.routeToBucket.set(routeKey, bucketKey);
              const existing = this.buckets.get(bucketKey);
              if (existing) {
                existing.remaining = 0;
                existing.resetAt = Math.max(existing.resetAt, until);
                existing.nextAllowedAt = Math.max(
                  existing.nextAllowedAt,
                  until
                );
                existing.provisional = false;
              } else {
                this.buckets.set(bucketKey, {
                  key: bucketKey,
                  limit: 1,
                  remaining: 0,
                  resetAt: until,
                  windowMs: null,
                  windowSamples: 0,
                  nextAllowedAt: until,
                  inFlight: 0,
                  provisional: false,
                  headerless: false,
                  waiters: [],
                });
              }
              this.limiter.onRateLimit(delayMs, { pauseGlobal: false });
              this.concurrency.onPressure("bucket_429");
            }
            // HTTP 429 never fails a range/channel by itself; waitForRateLimits()
            // on the next loop iteration performs the single authoritative cooldown wait.
          } else if (response.status === 403 && !isDiscordJsonError(body)) {
            lastError = "HTTP 403 (non-JSON)";
            errorAttempt += 1;
            if (errorAttempt >= this.maxRetries) break;
            const headerRetry = parseRetryAfterHeader(
              response.headers.get("retry-after")
            );
            const cooldownMs =
              headerRetry !== null
                ? (Math.max(0.1, headerRetry) + 0.15 + Math.random() * 0.2) *
                  1000
                : backoffWithJitter(errorAttempt - 1, 1_500, 60_000);
            const until = performance.now() + cooldownMs;
            this.globalResetAt = Math.max(this.globalResetAt, until);
            this.limiter.onRateLimit(cooldownMs, {
              pauseGlobal: true,
              factor: 0.4,
            });
            this.concurrency.onPressure("transient_403");
            // Next loop iteration waits via globalResetAt in waitForRateLimits().
          } else if ([500, 502, 503, 504].includes(response.status)) {
            lastError = `HTTP ${response.status}`;
            errorAttempt += 1;
            if (errorAttempt >= this.maxRetries) break;
            sleepAfterMs = backoffWithJitter(errorAttempt - 1, 1000, 30_000);
          } else {
            throw new DiscordError(response.status, body, url.toString());
          }
        }
      } catch (err) {
        if (err instanceof DiscordError) throw err;
        if (externalSignal?.aborted) throw err;
        lastError = err instanceof Error ? err.message : String(err);
        errorAttempt += 1;
        if (errorAttempt >= this.maxRetries) break;
        sleepAfterMs = backoffWithJitter(errorAttempt - 1, 750, 20_000);
      } finally {
        this.releaseBucketReservation(reservedBucket);
        permit.release();
      }
      if (sleepAfterMs > 0) {
        await sleep(sleepAfterMs, externalSignal);
      }
    }
    throw new DiscordError(
      0,
      `gave up after ${this.maxRetries} attempts: ${lastError ?? "unknown error"}`,
      url.toString()
    );
  }

  private retryAfter(
    body: string,
    headers: Headers,
    attempt: number,
    fallbackBaseSec = 1,
    fallbackCapSec = 30
  ): number {
    const jitter = Math.random() * 0.2;
    try {
      const parsed = JSON.parse(body) as { retry_after?: number };
      if (
        typeof parsed.retry_after === "number" &&
        Number.isFinite(parsed.retry_after)
      ) {
        return Math.max(0.1, parsed.retry_after) + 0.15 + jitter;
      }
    } catch {
      // Fall through to header inspection.
    }
    const resetAfter = parseRetryAfterHeader(
      headers.get("x-ratelimit-reset-after")
    );
    if (resetAfter !== null) {
      return Math.max(0.1, resetAfter) + 0.15 + jitter;
    }
    const retryHeader = parseRetryAfterHeader(headers.get("retry-after"));
    if (retryHeader !== null) {
      return Math.max(0.1, retryHeader) + 0.15 + jitter;
    }
    return (
      Math.min(fallbackBaseSec * 2 ** attempt, fallbackCapSec) *
      (0.5 + Math.random() * 0.5)
    );
  }

  me(): Promise<DiscordUser> {
    return this.get<DiscordUser>("/users/@me");
  }

  userGuilds(): Promise<GuildSummary[]> {
    return this.get<GuildSummary[]>("/users/@me/guilds");
  }

  channel(channelId: string | number): Promise<DiscordChannel> {
    return this.get<DiscordChannel>(`/channels/${channelId}`);
  }

  guild(guildId: string | number): Promise<DiscordGuild> {
    return this.get<DiscordGuild>(`/guilds/${guildId}`);
  }

  guildChannels(guildId: string | number): Promise<DiscordChannel[]> {
    return this.get<DiscordChannel[]>(`/guilds/${guildId}/channels`);
  }

  /** Newest-first page of channel history strictly older than ``before``. */
  messagesBefore(
    channelId: string | number,
    before?: bigint | string | number | null,
    limit = 100,
    signal?: AbortSignal
  ): Promise<DiscordMessage[]> {
    return this.get<DiscordMessage[]>(
      `/channels/${channelId}/messages`,
      {
        limit,
        before:
          before === null || before === undefined ? undefined : String(before),
      },
      { signal }
    );
  }

  search(
    guildId: string | number,
    options: {
      channelId?: string | number | null;
      authorId?: string | number | null;
      minId?: bigint | string | number | null;
      maxId?: bigint | string | number | null;
      offset?: number;
      sortOrder?: "asc" | "desc" | null;
    } = {}
  ): Promise<SearchResponse> {
    return this.get<SearchResponse>(`/guilds/${guildId}/messages/search`, {
      channel_id: options.channelId,
      author_id: options.authorId,
      min_id:
        options.minId === null || options.minId === undefined
          ? undefined
          : String(options.minId),
      max_id:
        options.maxId === null || options.maxId === undefined
          ? undefined
          : String(options.maxId),
      offset: options.offset,
      sort_order: options.sortOrder,
      sort_by: options.sortOrder ? "timestamp" : undefined,
    });
  }

  async *iterSearch(
    guildId: string | number,
    options: {
      channelId?: string | number | null;
      authorId?: string | number | null;
      minId?: bigint | string | number | null;
      maxId?: bigint | string | number | null;
    } = {}
  ): AsyncGenerator<DiscordMessage> {
    let offset = 0;
    while (offset <= 4900) {
      const page = await this.search(guildId, { ...options, offset });
      const groups = page.messages ?? [];
      if (!groups.length) return;
      for (const group of groups) {
        if (group?.[0]) yield group[0];
      }
      offset += groups.length;
      if (groups.length < 25) return;
    }
  }

  searchMembers(
    guildId: string | number,
    query: string,
    limit = 25
  ): Promise<DiscordMember[]> {
    return this.get<DiscordMember[]>(`/guilds/${guildId}/members/search`, {
      query,
      limit,
    });
  }
}
