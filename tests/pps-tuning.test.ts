import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_RATE,
  DEFAULT_WORKERS,
  DiscordClient,
  DiscordError,
  type DiscordMessage,
} from "../src/api.js";

function createBucketedMockFetch(opts: {
  latencyMs: number;
  bucketLimit?: number;
  bucketWindowMs?: number;
  onHit429?: () => void;
}) {
  const buckets = new Map<string, { resetAt: number; remaining: number }>();
  let calls = 0;
  let active = 0;
  let peakActive = 0;

  const mockFetch = (async (input: string | URL | Request) => {
    calls += 1;
    active += 1;
    if (active > peakActive) peakActive = active;
    try {
      const pathname = new URL(String(input)).pathname;
      if (opts.latencyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, opts.latencyMs));
      }
      if (!opts.bucketLimit || !opts.bucketWindowMs) {
        return new Response(JSON.stringify([{ id: String(calls) }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const now = performance.now();
      let state = buckets.get(pathname);
      if (!state || now >= state.resetAt) {
        state = {
          resetAt: now + opts.bucketWindowMs,
          remaining: opts.bucketLimit,
        };
        buckets.set(pathname, state);
      }
      if (state.remaining <= 0) {
        opts.onHit429?.();
        const retrySec = Math.max(0.02, (state.resetAt - now) / 1000);
        return new Response(
          JSON.stringify({ retry_after: retrySec, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": `mock-${pathname}`,
              "X-RateLimit-Scope": "user",
              "X-RateLimit-Limit": String(opts.bucketLimit),
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset-After": retrySec.toFixed(3),
            },
          }
        );
      }
      state.remaining -= 1;
      const resetAfterSec = Math.max(0.01, (state.resetAt - now) / 1000);
      return new Response(JSON.stringify([{ id: String(calls) }]), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Bucket": `mock-${pathname}`,
          "X-RateLimit-Limit": String(opts.bucketLimit),
          "X-RateLimit-Remaining": String(state.remaining),
          "X-RateLimit-Reset-After": resetAfterSec.toFixed(3),
        },
      });
    } finally {
      active -= 1;
    }
  }) as typeof globalThis.fetch;

  return {
    mockFetch,
    getPeakActive: () => peakActive,
    getCalls: () => calls,
  };
}

test("Round 5 PPS tuning: header-backed rate=3, workers=4 reaches 2.1–3.1 pps with 0 unintentional 429s", async () => {
  const originalFetch = globalThis.fetch;
  let unintentional429s = 0;
  try {
    const { mockFetch } = createBucketedMockFetch({
      latencyMs: 90,
      bucketLimit: 5,
      bucketWindowMs: 1000,
      onHit429: () => {
        unintentional429s += 1;
      },
    });
    globalThis.fetch = mockFetch;

    const client = new DiscordClient("test-token", {
      rate: DEFAULT_RATE,
      maxConcurrency: DEFAULT_WORKERS,
    });
    const totalPages = 40;
    let cursor = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: DEFAULT_WORKERS }, async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= totalPages) return;
          await client.messagesBefore("10001", String(idx + 1));
        }
      })
    );
    const elapsedSec = (performance.now() - started) / 1000;
    const pps = totalPages / elapsedSec;
    const diag = client.getRateLimitDiagnostics();

    assert.equal(client.requests, totalPages);
    assert.equal(client.rateLimited, 0);
    assert.equal(unintentional429s, 0);
    assert.ok(
      pps >= 2.1 && pps <= 3.1,
      `expected header-backed pps in [2.1, 3.1], got ${pps.toFixed(2)} pps (${elapsedSec.toFixed(2)}s)`
    );
    assert.equal(client.currentRate, DEFAULT_RATE);
    assert.equal(client.currentConcurrency, DEFAULT_WORKERS);
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.equal(diag.concurrencyInFlight, 0);
    assert.equal(diag.concurrencyWaiters, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Round 5 PPS tuning: headerless rate=3, workers=4 reaches 2.1–3.1 pps and ramps concurrency past 2", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const { mockFetch, getPeakActive } = createBucketedMockFetch({
      latencyMs: 120,
    });
    globalThis.fetch = mockFetch;

    const client = new DiscordClient("test-token", {
      rate: DEFAULT_RATE,
      maxConcurrency: DEFAULT_WORKERS,
    });
    assert.equal(client.currentConcurrency, 2, "cold start begins at concurrency=2");

    const totalPages = 40;
    let cursor = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: DEFAULT_WORKERS }, async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= totalPages) return;
          await client.messagesBefore("10002", String(idx + 1));
        }
      })
    );
    const elapsedSec = (performance.now() - started) / 1000;
    const pps = totalPages / elapsedSec;
    const diag = client.getRateLimitDiagnostics();

    assert.equal(client.requests, totalPages);
    assert.equal(client.rateLimited, 0);
    assert.ok(
      pps >= 2.1 && pps <= 3.1,
      `expected headerless pps in [2.1, 3.1], got ${pps.toFixed(2)} pps (${elapsedSec.toFixed(2)}s)`
    );
    assert.equal(client.currentRate, DEFAULT_RATE);
    assert.equal(client.currentConcurrency, DEFAULT_WORKERS);
    assert.ok(getPeakActive() <= DEFAULT_WORKERS);
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.concurrencyInFlight, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Round 5 PPS tuning: tight bucket (limit=5/5s) stays under bucket cap with 0 429s and minimal pacing waste", async () => {
  const originalFetch = globalThis.fetch;
  let unintentional429s = 0;
  try {
    const { mockFetch } = createBucketedMockFetch({
      latencyMs: 60,
      bucketLimit: 5,
      bucketWindowMs: 5000,
      onHit429: () => {
        unintentional429s += 1;
      },
    });
    globalThis.fetch = mockFetch;

    const client = new DiscordClient("test-token", {
      rate: DEFAULT_RATE,
      maxConcurrency: DEFAULT_WORKERS,
    });
    const totalPages = 8;
    let cursor = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: DEFAULT_WORKERS }, async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= totalPages) return;
          await client.messagesBefore("10003", String(idx + 1));
        }
      })
    );
    const elapsedSec = (performance.now() - started) / 1000;
    const pps = totalPages / elapsedSec;
    const diag = client.getRateLimitDiagnostics();

    assert.equal(client.requests, totalPages);
    assert.equal(unintentional429s, 0);
    assert.equal(client.rateLimited, 0);
    assert.ok(
      pps >= 0.8 && pps <= 1.25,
      `expected tight 5/5s bucket utilization near ~1.0 pps, got ${pps.toFixed(2)} pps`
    );
    assert.ok(
      client.currentConcurrency <= 2,
      `expected tight_bucket to keep concurrency <= 2, got ${client.currentConcurrency}`
    );
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.concurrencyInFlight, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("429 scopes (per-route, global, shared, Cloudflare HTML) recover cleanly without stalls or data loss", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const events: Array<{ scope: string; attempt: number; at: number }> = [];
    const seen = new Map<string, number>();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      const count = (seen.get(pathname) ?? 0) + 1;
      seen.set(pathname, count);
      const now = performance.now();

      if (count === 1) {
        if (pathname.includes("/channels/2001/")) {
          events.push({ scope: "user", attempt: 1, at: now });
          return new Response(
            JSON.stringify({ retry_after: 0.08, global: false }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Bucket": "b-user-2001",
                "X-RateLimit-Scope": "user",
                "X-RateLimit-Limit": "5",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset-After": "0.08",
              },
            }
          );
        }
        if (pathname.includes("/channels/2002/")) {
          events.push({ scope: "global", attempt: 1, at: now });
          return new Response(
            JSON.stringify({ retry_after: 0.1, global: true }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Global": "true",
              },
            }
          );
        }
        if (pathname.includes("/channels/2003/")) {
          events.push({ scope: "shared", attempt: 1, at: now });
          return new Response("{}", {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Scope": "shared",
              "Retry-After": "0.1",
            },
          });
        }
        if (pathname.includes("/channels/2004/")) {
          events.push({ scope: "cloudflare", attempt: 1, at: now });
          const httpDate = new Date(Date.now() + 1100).toUTCString();
          return new Response("<html><body>Error 1015</body></html>", {
            status: 429,
            headers: {
              "Content-Type": "text/html",
              "Retry-After": httpDate,
            },
          });
        }
      }

      events.push({ scope: pathname, attempt: count, at: now });
      return new Response(JSON.stringify([{ id: `${pathname}-${count}` }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", {
      rate: 200,
      initialRate: 200,
      maxConcurrency: 4,
      initialConcurrency: 4,
    });

    // Run each scope sequentially so we verify exact recovery timing without cross-interference.
    for (const [chId, maxBoundMs] of [
      ["2001", 900],
      ["2002", 900],
      ["2003", 900],
      ["2004", 2400],
    ] as const) {
      const t0 = performance.now();
      const res = await client.messagesBefore(chId);
      const elapsed = performance.now() - t0;
      assert.equal(res.length, 1);
      assert.ok(
        elapsed < maxBoundMs,
        `channel ${chId} stalled past Retry-After + epsilon (${Math.round(elapsed)}ms >= ${maxBoundMs}ms)`
      );
    }

    assert.equal(client.rateLimited, 4);
    assert.equal(client.requests, 4);
    assert.ok(client.currentRate < 200, "AIMD should back off after 429s");
    const rateAfterBackoff = client.currentRate;

    // Sustained clean successes recover both rate and concurrency.
    for (let i = 0; i < 12; i += 1) {
      await client.messagesBefore("2099", String(i + 1));
    }
    assert.ok(
      client.currentRate > rateAfterBackoff,
      `expected rate recovery (${client.currentRate} > ${rateAfterBackoff})`
    );
    assert.ok(
      client.currentConcurrency >= 2,
      `expected concurrency recovery (>=2), got ${client.currentConcurrency}`
    );

    const diag = client.getRateLimitDiagnostics();
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.equal(diag.concurrencyInFlight, 0);
    assert.equal(diag.concurrencyWaiters, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retry/backoff on 5xx, network errors, 202 search index, and transient non-JSON 403 vs immediate fail on JSON 401/403/404", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. 5xx retries and succeeds.
    let calls5xx = 0;
    globalThis.fetch = (async () => {
      calls5xx += 1;
      if (calls5xx === 1) return new Response("Bad Gateway", { status: 502 });
      if (calls5xx === 2) return new Response("Service Unavailable", { status: 503 });
      return new Response(JSON.stringify([{ id: "ok-5xx" }]), { status: 200 });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const res5xx = await client.messagesBefore("3001");
    assert.deepEqual(res5xx, [{ id: "ok-5xx" }]);
    assert.equal(calls5xx, 3);

    // 2. Network error retries and succeeds.
    let callsNet = 0;
    globalThis.fetch = (async () => {
      callsNet += 1;
      if (callsNet === 1) throw new TypeError("fetch failed: ECONNRESET");
      return new Response(JSON.stringify([{ id: "ok-net" }]), { status: 200 });
    }) as typeof globalThis.fetch;

    const resNet = await client.messagesBefore("3002");
    assert.deepEqual(resNet, [{ id: "ok-net" }]);
    assert.equal(callsNet, 2);

    // 3. HTTP 202 search index building retries until 200.
    let calls202 = 0;
    globalThis.fetch = (async () => {
      calls202 += 1;
      if (calls202 <= 2) {
        return new Response(
          JSON.stringify({ message: "Index not yet available", retry_after: 0.02 }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ total_results: 1, messages: [[{ id: "indexed-1" }]] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const searchRes = await client.search("999", { channelId: "3003" });
    assert.equal(searchRes.total_results, 1);
    assert.equal(searchRes.messages?.[0]?.[0]?.id, "indexed-1");
    assert.equal(calls202, 3);

    // 4. Transient non-JSON 403 retries and succeeds.
    let callsHtml403 = 0;
    globalThis.fetch = (async () => {
      callsHtml403 += 1;
      if (callsHtml403 === 1) {
        return new Response("<html><body>WAF challenge</body></html>", {
          status: 403,
          headers: { "Content-Type": "text/html", "Retry-After": "0.05" },
        });
      }
      return new Response(JSON.stringify([{ id: "ok-html403" }]), { status: 200 });
    }) as typeof globalThis.fetch;

    const resHtml403 = await client.messagesBefore("3004");
    assert.deepEqual(resHtml403, [{ id: "ok-html403" }]);
    assert.equal(callsHtml403, 2);

    // 5. JSON 401, 403, 404 fail immediately on first attempt without mutating limiter/concurrency.
    for (const [status, code, message] of [
      [401, 0, "401: Unauthorized"],
      [403, 50001, "Missing Access"],
      [404, 10003, "Unknown Channel"],
    ] as const) {
      let attempts = 0;
      const rateBefore = client.currentRate;
      const concBefore = client.currentConcurrency;
      globalThis.fetch = (async () => {
        attempts += 1;
        return new Response(JSON.stringify({ code, message }), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      await assert.rejects(
        client.messagesBefore(`31${status}`),
        (err: unknown) => err instanceof DiscordError && err.status === status
      );
      assert.equal(attempts, 1, `expected immediate fail on JSON HTTP ${status}`);
      assert.equal(client.currentRate, rateBefore);
      assert.equal(client.currentConcurrency, concBefore);
    }

    const diag = client.getRateLimitDiagnostics();
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.concurrencyInFlight, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pagination cursor walk (messagesBefore) under 4-worker contention produces zero duplicate or dropped messages", async () => {
  const originalFetch = globalThis.fetch;
  // Build 120 synthetic messages with monotonic snowflake IDs 1001..1120 (newest first per page of 10).
  const allMessages: DiscordMessage[] = Array.from({ length: 120 }, (_, i) => ({
    id: String(1001 + i),
    content: `msg-${1001 + i}`,
  }));
  const seenUrls: string[] = [];
  let calls = 0;
  let injected429 = false;
  let windowResetAt = 0;
  let windowRemaining = 5;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls += 1;
      const url = new URL(String(input));
      seenUrls.push(url.toString());

      // Never combine `before` and `after`.
      assert.equal(url.searchParams.get("after"), null);

      if (!injected429 && calls === 7) {
        injected429 = true;
        return new Response(
          JSON.stringify({ retry_after: 0.04, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": "paginate-b",
              "X-RateLimit-Scope": "user",
              "X-RateLimit-Limit": "5",
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset-After": "0.04",
            },
          }
        );
      }

      const now = performance.now();
      if (now >= windowResetAt) {
        windowResetAt = now + 80;
        windowRemaining = 5;
      }
      if (windowRemaining <= 0) {
        const retrySec = Math.max(0.02, (windowResetAt - now) / 1000);
        return new Response(
          JSON.stringify({ retry_after: retrySec, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": "paginate-b",
              "X-RateLimit-Scope": "user",
            },
          }
        );
      }
      windowRemaining -= 1;
      const resetAfterSec = Math.max(0.01, (windowResetAt - now) / 1000);

      const beforeParam = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const beforeId = beforeParam ? BigInt(beforeParam) : 999999n;
      const page = allMessages
        .filter((m) => BigInt(m.id) < beforeId)
        .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
        .slice(0, limit);

      return new Response(JSON.stringify(page), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Bucket": "paginate-b",
          "X-RateLimit-Limit": "5",
          "X-RateLimit-Remaining": String(windowRemaining),
          "X-RateLimit-Reset-After": resetAfterSec.toFixed(3),
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", {
      rate: 200,
      initialRate: 200,
      maxConcurrency: 4,
      initialConcurrency: 4,
    });

    // Partition [1001, 1120] into 4 disjoint snowflake ranges walked concurrently by 4 workers,
    // mirroring Crawler's range-parallel messagesBefore cursor walk.
    const ranges: Array<[bigint, bigint]> = [
      [1001n, 1031n],
      [1031n, 1061n],
      [1061n, 1091n],
      [1091n, 1121n],
    ];

    const collected: DiscordMessage[] = [];
    await Promise.all(
      ranges.map(async ([lo, hi]) => {
        let cursor: bigint = hi;
        for (;;) {
          const page = await client.messagesBefore("40001", cursor, 10);
          if (page.length === 0) break;
          let hitFloor = false;
          for (const msg of page) {
            const id = BigInt(msg.id);
            if (id < lo) {
              hitFloor = true;
              break;
            }
            collected.push(msg);
          }
          const oldest = BigInt(page[page.length - 1].id);
          if (hitFloor || oldest <= lo || page.length < 10) break;
          cursor = oldest;
        }
      })
    );

    const ids = collected.map((m) => Number(m.id)).sort((a, b) => a - b);
    const uniqueIds = new Set(ids);
    assert.equal(ids.length, 120, `expected 120 messages, got ${ids.length}`);
    assert.equal(uniqueIds.size, 120, "expected zero duplicate messages");
    assert.equal(ids[0], 1001);
    assert.equal(ids[ids.length - 1], 1120);
    assert.equal(client.rateLimited, 1);

    const diag = client.getRateLimitDiagnostics();
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.equal(diag.concurrencyInFlight, 0);
    assert.equal(diag.concurrencyWaiters, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
