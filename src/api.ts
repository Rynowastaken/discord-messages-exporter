/**
 * HTTP client for the bits of the Discord REST API this tool needs.
 *
 * Two behaviours here are not obvious and cost real time to discover:
 *
 * - Discord may omit rate-limit headers on some channel-history responses, so
 *   request pacing is shared across all workers via an AIMD limiter while
 *   per-route buckets still coordinate header-backed windows and cold-start
 *   probes.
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

const MAX_SEARCH_INDEX_RETRIES = 40;
const MAX_BUCKET_WAIT_MS = 5_000;
const MAX_HEADER_RESET_MS = 60_000;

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

export interface RateLimitDiagnostics {
  currentRate: number;
  globalWaitMs: number;
  limiterWaitMs: number;
  totalInFlight: number;
  totalWaiters: number;
  requests: number;
  rateLimited: number;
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
    if (!Number.isFinite(decreaseFactor) || decreaseFactor <= 0 || decreaseFactor >= 1) {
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
    options: { pauseGlobal?: boolean } = {}
  ): void {
    const now = this.now();
    const clampedRetry =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 1000;
    const debounceWindow = Math.max(1000, Math.min(clampedRetry, 5000));
    this.successStreak = 0;
    if (now - this.lastPenaltyAt >= debounceWindow) {
      this.lastPenaltyAt = now;
      this.effectiveRate = Math.max(
        this.minRate,
        this.effectiveRate * this.decreaseFactor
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
        this.next = Math.max(this.next, now + baseInterval * jitterScale);
        return;
      }
    } finally {
      this.releaseTurn();
    }
  }
}

interface BucketState {
  key: string;
  limit: number;
  remaining: number;
  resetAt: number;
  inFlight: number;
  provisional: boolean;
  waiters: Array<() => void>;
}

function routeBucketKey(path: string): string {
  // Discord rate-limit buckets are keyed by route + major parameter (channel/guild).
  return path.replace(
    /(\/(?:messages|members|users|webhooks|reactions)\/)(\d+)/g,
    "$1:id"
  );
}

function backoffWithJitter(attempt: number, baseMs = 1000, capMs = 30_000): number {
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

    const ceilingRate = options.rate ?? 6;
    const initialRate =
      options.initialRate ??
      (ceilingRate > 6 && ceilingRate <= 50 ? 6 : ceilingRate);
    const minRate = Math.min(
      ceilingRate,
      Math.max(1.0, Math.min(3.5, ceilingRate * 0.35))
    );
    this.limiter = new RateLimiter(ceilingRate, {
      initialRate,
      minRate,
      decreaseFactor: 0.8,
      additiveIncrease: 0.25,
      recoveryStreak: 12,
    });
  }

  get currentRate(): number {
    return this.limiter.currentRate;
  }

  getRateLimitDiagnostics(): RateLimitDiagnostics {
    const now = performance.now();
    let totalInFlight = 0;
    let totalWaiters = 0;
    for (const bucket of this.buckets.values()) {
      totalInFlight += bucket.inFlight;
      totalWaiters += bucket.waiters.length;
    }
    return {
      currentRate: this.limiter.currentRate,
      globalWaitMs: Math.max(0, this.globalResetAt - now),
      limiterWaitMs: this.limiter.pausedRemainingMs,
      totalInFlight,
      totalWaiters,
      requests: this.requests,
      rateLimited: this.rateLimited,
    };
  }

  nudgeWaiters(): void {
    const now = performance.now();
    if (this.globalResetAt > now) return;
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
        inFlight: 0,
        provisional: true,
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

  private releaseBucketReservation(bucket: BucketState): void {
    bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    const wakeCount = Number.isFinite(bucket.remaining)
      ? Math.max(1, bucket.remaining - bucket.inFlight)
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
  ): Promise<BucketState> {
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

      let waitMs = this.globalResetAt - now;
      if (bucket.remaining <= 0 && bucket.resetAt > now) {
        waitMs = Math.max(waitMs, bucket.resetAt - now);
      }
      if (waitMs > 0) {
        await sleep(waitMs + this.wakeupJitter(waitMs), signal);
        continue;
      }

      const available = bucket.remaining - bucket.inFlight;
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

      // Reserve the bucket slot BEFORE waiting on the global limiter so
      // losing or aborted waiters never consume future pacing slots.
      bucket.inFlight += 1;
      try {
        await this.limiter.wait(signal);
      } catch (err) {
        this.releaseBucketReservation(bucket);
        throw err;
      }

      const afterPace = performance.now();
      if (
        this.globalResetAt > afterPace ||
        (bucket.remaining <= 0 && bucket.resetAt > afterPace)
      ) {
        this.releaseBucketReservation(bucket);
        continue;
      }

      return bucket;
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
    if (resetAfterMs !== null && responseOk) {
      resetAfterMs = Math.min(resetAfterMs, MAX_HEADER_RESET_MS);
    }

    if (remainingRaw === null || remainingRaw.trim() === "" || resetAfterMs === null) {
      if (responseOk) {
        const existingKey = this.routeToBucket.get(routeKey);
        const existing = existingKey ? this.buckets.get(existingKey) : undefined;
        if (
          existing &&
          (existing.provisional || !Number.isFinite(existing.limit))
        ) {
          existing.provisional = false;
          existing.limit = Infinity;
          existing.remaining = Infinity;
          existing.resetAt = 0;
          this.notifyBucket(existing);
        }
      }
      return;
    }

    const remaining = Number(remainingRaw.trim());
    if (!Number.isFinite(remaining) || remaining < 0) return;

    const parsedLimit =
      limitRaw !== null && limitRaw.trim() !== "" ? Number(limitRaw.trim()) : NaN;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;

    const now = performance.now();
    const resetAt = now + resetAfterMs + 50;
    const prevKey = this.routeToBucket.get(routeKey);
    const bucketKey = bucketId
      ? `${routeKey}:${bucketId}`
      : (prevKey ?? routeKey);
    this.routeToBucket.set(routeKey, bucketKey);

    const existing = this.buckets.get(bucketKey);
    if (!existing) {
      const bucket: BucketState = {
        key: bucketKey,
        limit: limit ?? Math.max(1, remaining + 1),
        remaining,
        resetAt,
        inFlight: 0,
        provisional: false,
        waiters: [],
      };
      this.buckets.set(bucketKey, bucket);
      if (prevKey && prevKey !== bucketKey) {
        const prevBucket = this.buckets.get(prevKey);
        if (prevBucket) this.notifyBucket(prevBucket);
      }
      return;
    }

    const wasProvisional = existing.provisional;
    existing.provisional = false;
    if (limit !== undefined) {
      existing.limit = limit;
    }

    if (wasProvisional || existing.resetAt <= now) {
      existing.remaining = remaining;
      existing.resetAt = resetAt;
    } else if (resetAt > existing.resetAt + 250 && remaining > 0) {
      // Newer rate-limit window started while response was in flight.
      existing.remaining = remaining;
      existing.resetAt = resetAt;
    } else {
      // Same window: keep remaining monotonic so out-of-order responses never inflate it.
      existing.remaining = Math.min(existing.remaining, remaining);
      existing.resetAt = Math.max(existing.resetAt, resetAt);
    }

    if (existing.remaining > existing.inFlight) {
      const wakeCount = Number.isFinite(existing.remaining)
        ? existing.remaining - existing.inFlight
        : undefined;
      this.notifyBucket(existing, wakeCount);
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
      const reservedBucket = await this.waitForRateLimits(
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
            this.retryAfter(body, response.headers, searchIndexAttempt - 1) * 1000;
        } else if (response.ok) {
          this.requests += 1;
          this.limiter.onSuccess();
          return (await response.json()) as T;
        } else {
          const body = await response.text();
          if (response.status === 429) {
            this.rateLimited += 1;
            lastError = "HTTP 429";
            rateLimitAttempt += 1;
            const delayMs =
              this.retryAfter(body, response.headers, rateLimitAttempt - 1) * 1000;
            const until = performance.now() + delayMs;
            const scope = classifyRateLimitScope(body, response.headers);
            if (
              scope === "global" ||
              scope === "shared" ||
              scope === "cloudflare"
            ) {
              this.globalResetAt = Math.max(this.globalResetAt, until);
              this.limiter.onRateLimit(delayMs, { pauseGlobal: true });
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
                existing.provisional = false;
              } else {
                this.buckets.set(bucketKey, {
                  key: bucketKey,
                  limit: 1,
                  remaining: 0,
                  resetAt: until,
                  inFlight: 0,
                  provisional: false,
                  waiters: [],
                });
              }
              this.limiter.onRateLimit(delayMs, { pauseGlobal: false });
            }
            // HTTP 429 never fails a range/channel by itself; waitForRateLimits()
            // on the next loop iteration performs the single authoritative cooldown wait.
          } else if (
            [500, 502, 503, 504].includes(response.status) ||
            (response.status === 403 && !isDiscordJsonError(body))
          ) {
            lastError =
              response.status === 403
                ? "HTTP 403 (non-JSON)"
                : `HTTP ${response.status}`;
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

  private retryAfter(body: string, headers: Headers, attempt: number): number {
    const jitter = Math.random() * 0.25;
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
    return Math.min(1 * 2 ** attempt, 30) * (0.5 + Math.random() * 0.5);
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
        before: before === null || before === undefined ? undefined : String(before),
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
    return this.get<DiscordMember[]>(
      `/guilds/${guildId}/members/search`,
      { query, limit }
    );
  }
}
