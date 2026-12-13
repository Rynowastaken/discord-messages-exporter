/**
 * HTTP client for the bits of the Discord REST API this tool needs.
 *
 * Two behaviours here are not obvious and cost real time to discover:
 *
 * - Discord returns no rate-limit headers on the channel-history route, so the
 *   request rate is paced client-side. Pacing is shared by all workers because
 *   the limit is per route, not per worker.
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

const MAX_RATE_LIMIT_RETRIES = 40;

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

/** Evenly spacing requests, shared across all workers, with AIMD 429 backoff. */
export class RateLimiter {
  private readonly baseInterval: number;
  private readonly maxInterval: number;
  private interval: number;
  private next = 0;
  private started = false;
  private lastPenaltyAt = -Infinity;
  private successStreak = 0;

  constructor(rate: number) {
    if (rate <= 0) throw new Error("rate must be > 0");
    this.baseInterval = 1000 / rate;
    this.interval = this.baseInterval;
    this.maxInterval = Math.max(
      this.baseInterval,
      1000 / Math.max(0.5, rate * 0.25)
    );
  }

  get currentRate(): number {
    return 1000 / this.interval;
  }

  pauseUntil(untilMs: number): void {
    if (!this.started || untilMs > this.next) {
      this.started = true;
      this.next = untilMs;
    }
  }

  onRateLimit(retryAfterMs = 1000): void {
    const now = performance.now();
    if (now - this.lastPenaltyAt >= 1000) {
      this.lastPenaltyAt = now;
      this.successStreak = 0;
      this.interval = Math.min(this.maxInterval, this.interval * 1.35);
    }
    this.pauseUntil(now + Math.min(Math.max(retryAfterMs, 250), 5000));
  }

  onSuccess(): void {
    this.successStreak += 1;
    if (this.successStreak >= 25 && this.interval > this.baseInterval) {
      this.successStreak = 0;
      this.interval = Math.max(this.baseInterval, this.interval * 0.9);
    }
  }

  async wait(signal?: AbortSignal): Promise<void> {
    const now = performance.now();
    if (!this.started) {
      this.started = true;
      this.next = now;
    }
    if (this.next < now) this.next = now;
    const target = this.next;
    this.next += this.interval;
    const delay = target - performance.now();
    if (delay > 0) await sleep(delay, signal);
  }
}

interface BucketState {
  remaining: number;
  resetAt: number;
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

export interface DiscordClientOptions {
  rate?: number;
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
  private readonly maxRateLimitRetries = MAX_RATE_LIMIT_RETRIES;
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
    this.limiter = new RateLimiter(options.rate ?? 6);
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `${this.prefix}${this.#token}`,
      "User-Agent": this.userAgent,
      Accept: "*/*",
    };
  }

  private async waitForRateLimits(
    routeKey: string,
    signal?: AbortSignal
  ): Promise<void> {
    let paced = false;
    for (;;) {
      const now = performance.now();
      let waitMs = this.globalResetAt - now;
      const bucketKey = this.routeToBucket.get(routeKey);
      const state = bucketKey ? this.buckets.get(bucketKey) : undefined;
      if (state && state.remaining <= 0 && state.resetAt > now) {
        waitMs = Math.max(waitMs, state.resetAt - now);
      }
      if (waitMs > 0) {
        await sleep(waitMs, signal);
        continue;
      }
      if (!paced) {
        await this.limiter.wait(signal);
        paced = true;
        continue;
      }
      if (state && state.remaining > 0) {
        state.remaining -= 1;
      }
      break;
    }
  }

  private updateBucketHeaders(routeKey: string, headers: Headers): void {
    const bucketId = headers.get("x-ratelimit-bucket");
    const remainingRaw = headers.get("x-ratelimit-remaining");
    const resetAfterRaw = headers.get("x-ratelimit-reset-after");
    if (!bucketId || remainingRaw === null || resetAfterRaw === null) return;
    const remaining = Number(remainingRaw);
    const resetAfterSec = Number(resetAfterRaw);
    if (!Number.isFinite(remaining) || !Number.isFinite(resetAfterSec)) return;
    const now = performance.now();
    const resetAt = now + resetAfterSec * 1000 + 50;
    const bucketKey = `${routeKey}:${bucketId}`;
    this.routeToBucket.set(routeKey, bucketKey);
    const existing = this.buckets.get(bucketKey);
    if (existing && existing.remaining <= 0 && existing.resetAt > now) {
      if (remaining <= 0 && resetAt > existing.resetAt) {
        this.buckets.set(bucketKey, { remaining: 0, resetAt });
      }
      return;
    }
    this.buckets.set(bucketKey, { remaining, resetAt });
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
    let rateLimitAttempt = 0;
    for (;;) {
      if (externalSignal?.aborted) {
        throw externalSignal.reason instanceof Error
          ? externalSignal.reason
          : new Error("aborted");
      }
      await this.waitForRateLimits(routeKey, externalSignal);
      try {
        const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
        const signal = externalSignal
          ? AbortSignal.any([externalSignal, timeoutSignal])
          : timeoutSignal;
        const response = await fetch(url, {
          headers: this.headers(),
          signal,
        });
        this.updateBucketHeaders(routeKey, response.headers);
        if (response.status === 202) {
          // Discord returns 202 while building a channel/guild search index.
          lastError = "HTTP 202";
          const body = await response.text();
          rateLimitAttempt += 1;
          if (rateLimitAttempt >= this.maxRateLimitRetries) {
            throw new DiscordError(
              0,
              `gave up after ${rateLimitAttempt} rate-limit attempts: ${lastError}`,
              url.toString()
            );
          }
          const delayMs =
            this.retryAfter(body, response.headers, rateLimitAttempt - 1) * 1000;
          await sleep(delayMs, externalSignal);
          continue;
        }
        if (response.ok) {
          this.requests += 1;
          this.limiter.onSuccess();
          return (await response.json()) as T;
        }
        const body = await response.text();
        if (response.status === 429) {
          this.rateLimited += 1;
          lastError = "HTTP 429";
          rateLimitAttempt += 1;
          const delayMs =
            this.retryAfter(body, response.headers, rateLimitAttempt - 1) * 1000;
          const until = performance.now() + delayMs;
          const headerBucket = response.headers.get("x-ratelimit-bucket");
          const isGlobal =
            response.headers.get("x-ratelimit-global") === "true" ||
            this.isGlobalRateLimit(body);
          if (isGlobal || !headerBucket) {
            this.limiter.onRateLimit(delayMs);
          }
          if (isGlobal) {
            this.globalResetAt = Math.max(this.globalResetAt, until);
            this.limiter.pauseUntil(until);
          } else {
            const bucketKey = headerBucket
              ? `${routeKey}:${headerBucket}`
              : (this.routeToBucket.get(routeKey) ?? routeKey);
            this.routeToBucket.set(routeKey, bucketKey);
            const existing = this.buckets.get(bucketKey);
            this.buckets.set(bucketKey, {
              remaining: 0,
              resetAt: Math.max(existing?.resetAt ?? 0, until),
            });
          }
          if (rateLimitAttempt >= this.maxRateLimitRetries) {
            throw new DiscordError(
              0,
              `gave up after ${rateLimitAttempt} rate-limit attempts: ${lastError}`,
              url.toString()
            );
          }
          await sleep(delayMs, externalSignal);
          continue;
        }
        if ([500, 502, 503, 504].includes(response.status)) {
          lastError = `HTTP ${response.status}`;
          errorAttempt += 1;
          if (errorAttempt >= this.maxRetries) break;
          await sleep(
            backoffWithJitter(errorAttempt - 1, 1000, 30_000),
            externalSignal
          );
          continue;
        }
        throw new DiscordError(response.status, body, url.toString());
      } catch (err) {
        if (err instanceof DiscordError) throw err;
        if (externalSignal?.aborted) throw err;
        lastError = err instanceof Error ? err.message : String(err);
        errorAttempt += 1;
        if (errorAttempt >= this.maxRetries) break;
        await sleep(
          backoffWithJitter(errorAttempt - 1, 750, 20_000),
          externalSignal
        );
      }
    }
    throw new DiscordError(
      0,
      `gave up after ${this.maxRetries} attempts: ${lastError ?? "unknown error"}`,
      url.toString()
    );
  }

  private isGlobalRateLimit(body: string): boolean {
    try {
      const parsed = JSON.parse(body) as { global?: boolean };
      return parsed.global === true;
    } catch {
      return false;
    }
  }

  private retryAfter(body: string, headers: Headers, attempt: number): number {
    const jitter = Math.random() * 0.25;
    try {
      const parsed = JSON.parse(body) as { retry_after?: number };
      if (typeof parsed.retry_after === "number" && Number.isFinite(parsed.retry_after)) {
        return Math.max(0.1, parsed.retry_after) + 0.15 + jitter;
      }
    } catch {
      // Fall through to header inspection.
    }
    const headerVal =
      headers.get("x-ratelimit-reset-after") ?? headers.get("retry-after");
    if (headerVal !== null) {
      const parsedHeader = Number(headerVal);
      if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
        return parsedHeader + 0.15 + jitter;
      }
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
