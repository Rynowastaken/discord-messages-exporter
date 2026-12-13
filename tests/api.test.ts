import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyRateLimitScope,
  DiscordClient,
  parseRetryAfterHeader,
  RateLimiter,
} from "../src/api.js";

test("bot requests identify the application and authenticate as a bot", async (t) => {
  const requests: Array<{ url: string; headers: Headers }> = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init.headers) });
    return new Response("[]", { status: 200 });
  });
  const client = new DiscordClient("test-token", { isBot: true, rate: 10000 });
  await client.guildChannels("123");
  await client.messagesBefore("456");
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[0].url).pathname, "/api/v10/guilds/123/channels");
  assert.equal(new URL(requests[1].url).pathname, "/api/v10/channels/456/messages");
  for (const { headers } of requests) {
    assert.equal(headers.get("Authorization"), "Bot test-token");
    assert.match(headers.get("User-Agent")!, /^DiscordBot \(https:\/\/github\.com\/Rynowastaken\/discord-messages-exporter, \d+\.\d+\.\d+\)$/);
  }
});

test("user tokens retain their existing authentication and user agent", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "test-token");
    assert.match(headers.get("User-Agent")!, /^Mozilla\/5\.0 /);
    return new Response('{"id":"123"}', { status: 200 });
  });
  await new DiscordClient("test-token").me();
});

test("an explicit user agent overrides the bot default", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("User-Agent"), "CustomClient/1.0");
    return new Response('{"id":"123"}', { status: 200 });
  });
  await new DiscordClient("test-token", {
    isBot: true,
    userAgent: "CustomClient/1.0",
  }).me();
});

test("RateLimiter backs off on 429 and recovers after sustained successes", () => {
  const limiter = new RateLimiter(10);
  assert.equal(limiter.currentRate, 10);
  limiter.onRateLimit(500);
  assert.ok(limiter.currentRate < 10);
  const backedOff = limiter.currentRate;
  for (let i = 0; i < 25; i += 1) {
    limiter.onSuccess();
  }
  assert.ok(limiter.currentRate > backedOff);
  assert.ok(limiter.currentRate <= 10);
});

test("per-route 429 with X-RateLimit-Bucket triggers AIMD decrease and bucket pause without losing data", async () => {
  const originalFetch = globalThis.fetch;
  const timestamps: number[] = [];
  let calls = 0;
  try {
    globalThis.fetch = (async () => {
      calls += 1;
      timestamps.push(performance.now());
      if (calls === 1) {
        return new Response(
          JSON.stringify({ retry_after: 0.08, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": "bucket-ch-100",
              "X-RateLimit-Scope": "user",
              "X-RateLimit-Limit": "5",
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset-After": "0.08",
            },
          }
        );
      }
      return new Response(JSON.stringify([{ id: "msg-1" }]), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Bucket": "bucket-ch-100",
          "X-RateLimit-Limit": "5",
          "X-RateLimit-Remaining": "4",
          "X-RateLimit-Reset-After": "0.5",
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const startRate = client.currentRate;
    const messages = await client.messagesBefore("100");
    assert.deepEqual(messages, [{ id: "msg-1" }]);
    assert.equal(calls, 2);
    assert.equal(client.rateLimited, 1);
    assert.equal(client.requests, 1);
    assert.ok(
      client.currentRate < startRate,
      `expected AIMD rate decrease (${client.currentRate} < ${startRate})`
    );
    assert.ok(
      timestamps[1] - timestamps[0] >= 75,
      `expected retry pause >= 75ms, got ${timestamps[1] - timestamps[0]}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("global 429 and Cloudflare HTML 429 pause all concurrent workers via globalResetAt", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Part 1: Discord global 429 pauses a worker on an unrelated route.
    let global429At = 0;
    let route2FetchAt = 0;
    let route1Calls = 0;
    let notify429!: () => void;
    const hit429 = new Promise<void>((resolve) => {
      notify429 = resolve;
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/1/")) {
        route1Calls += 1;
        if (route1Calls === 1) {
          global429At = performance.now();
          setTimeout(notify429, 15);
          return new Response(
            JSON.stringify({ global: true, retry_after: 0.15 }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Global": "true",
              },
            }
          );
        }
        return new Response('[{"id":"r1"}]', { status: 200 });
      }
      route2FetchAt = performance.now();
      return new Response('[{"id":"r2"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    const globalClient = new DiscordClient("test-token", { rate: 10000 });
    const p1 = globalClient.messagesBefore("1");
    await hit429;
    const p2 = globalClient.messagesBefore("2");
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.deepEqual(res1, [{ id: "r1" }]);
    assert.deepEqual(res2, [{ id: "r2" }]);
    assert.ok(
      route2FetchAt - global429At >= 150,
      `expected route 2 paused >= 150ms by global 429, got ${route2FetchAt - global429At}ms`
    );
    assert.ok(globalClient.currentRate < 10000);

    // Part 2: Cloudflare HTML 429 (non-JSON, no X-RateLimit-Bucket) pauses all routes.
    let cf429At = 0;
    let cfRoute2FetchAt = 0;
    let cfRoute1Calls = 0;
    let notifyCf!: () => void;
    const hitCf = new Promise<void>((resolve) => {
      notifyCf = resolve;
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/10/")) {
        cfRoute1Calls += 1;
        if (cfRoute1Calls === 1) {
          cf429At = performance.now();
          setTimeout(notifyCf, 15);
          return new Response("<html><body>Error 1015 Rate limited</body></html>", {
            status: 429,
            headers: {
              "Content-Type": "text/html",
              "Retry-After": "0.15",
            },
          });
        }
        return new Response('[{"id":"cf1"}]', { status: 200 });
      }
      cfRoute2FetchAt = performance.now();
      return new Response('[{"id":"cf2"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    const cfClient = new DiscordClient("test-token", { rate: 10000 });
    const c1 = cfClient.messagesBefore("10");
    await hitCf;
    const c2 = cfClient.messagesBefore("20");
    const [cfRes1, cfRes2] = await Promise.all([c1, c2]);
    assert.deepEqual(cfRes1, [{ id: "cf1" }]);
    assert.deepEqual(cfRes2, [{ id: "cf2" }]);
    assert.ok(
      cfRoute2FetchAt - cf429At >= 150,
      `expected route 2 paused >= 150ms by Cloudflare 429, got ${cfRoute2FetchAt - cf429At}ms`
    );
    assert.ok(cfClient.currentRate < 10000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("proactive X-RateLimit-Remaining: 0 and Reset-After pauses concurrent workers with zero 429s", async () => {
  const originalFetch = globalThis.fetch;
  let windowResetAt = 0;
  let windowUsed = 0;
  const fetchTimes: number[] = [];
  try {
    globalThis.fetch = (async () => {
      const now = performance.now();
      fetchTimes.push(now);
      if (now < windowResetAt && windowUsed >= 1) {
        return new Response(JSON.stringify({ retry_after: 0.1 }), {
          status: 429,
          headers: {
            "X-RateLimit-Bucket": "proactive-1",
            "X-RateLimit-Scope": "user",
          },
        });
      }
      windowResetAt = now + 90;
      windowUsed = 1;
      return new Response(JSON.stringify([{ id: String(fetchTimes.length) }]), {
        status: 200,
        headers: {
          "X-RateLimit-Bucket": "proactive-1",
          "X-RateLimit-Limit": "1",
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset-After": "0.09",
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const results = await Promise.all([
      client.messagesBefore("555", "10"),
      client.messagesBefore("555", "20"),
      client.messagesBefore("555", "30"),
    ]);
    assert.equal(results.length, 3);
    assert.equal(client.rateLimited, 0);
    assert.equal(client.requests, 3);
    assert.equal(fetchTimes.length, 3);
    assert.ok(
      fetchTimes[1] - fetchTimes[0] >= 85,
      `expected proactive pause between req 1 and 2, got ${fetchTimes[1] - fetchTimes[0]}ms`
    );
    assert.ok(
      fetchTimes[2] - fetchTimes[1] >= 85,
      `expected proactive pause between req 2 and 3, got ${fetchTimes[2] - fetchTimes[1]}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("concurrent multi-worker cold-start probe and inFlight reservation prevent thundering herd on limit=2 bucket", async () => {
  const originalFetch = globalThis.fetch;
  let currentInFlight = 0;
  let maxConcurrent = 0;
  let probeInFlight = true;
  let maxDuringProbe = 0;
  let windowResetAt = 0;
  let windowRemaining = 2;
  let totalCalls = 0;

  try {
    globalThis.fetch = (async () => {
      currentInFlight += 1;
      totalCalls += 1;
      if (currentInFlight > maxConcurrent) maxConcurrent = currentInFlight;
      if (probeInFlight && currentInFlight > maxDuringProbe) {
        maxDuringProbe = currentInFlight;
      }

      const now = performance.now();
      if (now >= windowResetAt) {
        windowResetAt = now + 80;
        windowRemaining = 2;
      }

      if (windowRemaining <= 0) {
        currentInFlight -= 1;
        return new Response(JSON.stringify({ retry_after: 0.08 }), {
          status: 429,
          headers: {
            "X-RateLimit-Bucket": "lim2-bucket",
            "X-RateLimit-Scope": "user",
          },
        });
      }

      windowRemaining -= 1;
      const reportedRemaining = windowRemaining;
      const resetAfterSec = Math.max(0.01, (windowResetAt - now) / 1000);

      await new Promise((resolve) => setTimeout(resolve, 30));
      probeInFlight = false;
      currentInFlight -= 1;

      return new Response(JSON.stringify([{ id: String(totalCalls) }]), {
        status: 200,
        headers: {
          "X-RateLimit-Bucket": "lim2-bucket",
          "X-RateLimit-Limit": "2",
          "X-RateLimit-Remaining": String(reportedRemaining),
          "X-RateLimit-Reset-After": resetAfterSec.toFixed(3),
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        client.messagesBefore("777", String(idx + 1))
      )
    );
    assert.equal(results.length, 6);
    assert.equal(maxDuringProbe, 1, "cold-start probe must run alone");
    assert.ok(
      maxConcurrent <= 2,
      `inFlight reservation must cap concurrency to limit=2, saw ${maxConcurrent}`
    );
    assert.equal(client.rateLimited, 0);
    assert.equal(client.requests, 6);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AIMD multiplicative decrease, wave debouncing, additive recovery, and DiscordClient soft start", () => {
  let now = 0;
  const limiter = new RateLimiter(10, {
    now: () => now,
    random: () => 0.5,
  });
  assert.equal(limiter.currentRate, 10);

  // First 429 triggers multiplicative decrease (10 * 0.65 = 6.5).
  limiter.onRateLimit(500);
  assert.ok(Math.abs(limiter.currentRate - 6.5) < 1e-9);

  // Burst 429 within debounce window (< 1000ms) does not double-penalize.
  now = 400;
  limiter.onRateLimit(500);
  assert.ok(Math.abs(limiter.currentRate - 6.5) < 1e-9);

  // Another 429 after debounce window drops again (6.5 * 0.65 = 4.225).
  now = 1200;
  limiter.onRateLimit(500);
  assert.ok(Math.abs(limiter.currentRate - 4.225) < 1e-9);

  // 24 consecutive successes do not increase yet; 25th adds +0.15 -> 4.375.
  for (let i = 0; i < 24; i += 1) {
    limiter.onSuccess();
  }
  assert.ok(Math.abs(limiter.currentRate - 4.225) < 1e-9);
  limiter.onSuccess();
  assert.ok(Math.abs(limiter.currentRate - 4.375) < 1e-9);

  // Repeated penalties clamp at default minRate = 1.0.
  for (let step = 0; step < 10; step += 1) {
    now += 6000;
    limiter.onRateLimit(1000);
  }
  assert.equal(limiter.currentRate, 1.0);

  // Soft start on DiscordClient: 6 < rate <= 50 starts at 6; <=6 and >50 start at rate.
  assert.equal(new DiscordClient("tok", { rate: 10 }).currentRate, 6);
  assert.equal(new DiscordClient("tok", { rate: 50 }).currentRate, 6);
  assert.equal(new DiscordClient("tok", { rate: 4 }).currentRate, 4);
  assert.equal(new DiscordClient("tok", { rate: 10000 }).currentRate, 10000);
  assert.equal(new DiscordClient("tok", { rate: 10, initialRate: 8 }).currentRate, 8);
});

test("jittered wakeup spreads concurrent workers and helpers parse Retry-After and 429 scopes", async () => {
  // Helper unit checks: parseRetryAfterHeader (numeric + HTTP-date) & classifyRateLimitScope.
  assert.equal(parseRetryAfterHeader("2.5"), 2.5);
  assert.equal(parseRetryAfterHeader("0"), 0);
  assert.equal(parseRetryAfterHeader("not-a-date"), null);
  assert.equal(parseRetryAfterHeader(null), null);
  const futureDate = new Date(Date.now() + 5000).toUTCString();
  const parsedFuture = parseRetryAfterHeader(futureDate);
  assert.ok(parsedFuture !== null && parsedFuture >= 2 && parsedFuture <= 6);

  assert.equal(
    classifyRateLimitScope('{"global":true}', new Headers()),
    "global"
  );
  assert.equal(
    classifyRateLimitScope("{}", new Headers({ "X-RateLimit-Global": "true" })),
    "global"
  );
  assert.equal(
    classifyRateLimitScope("{}", new Headers({ "X-RateLimit-Scope": "shared" })),
    "shared"
  );
  assert.equal(
    classifyRateLimitScope("<html>1015</html>", new Headers()),
    "cloudflare"
  );
  assert.equal(
    classifyRateLimitScope(
      '{"retry_after":1.2}',
      new Headers({ "X-RateLimit-Bucket": "abc", "X-RateLimit-Scope": "user" })
    ),
    "user"
  );

  // Jittered wakeup spread across concurrent workers after a shared global pause.
  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;
  const randomSeq = [0.0, 0.0, 0.5, 1.0, 0.25, 0.75];
  let randIdx = 0;
  let triggerCalls = 0;
  let pauseStart = 0;
  let notifyPaused!: () => void;
  const paused = new Promise<void>((resolve) => {
    notifyPaused = resolve;
  });
  const wakeupTimes: number[] = [];

  try {
    Math.random = () => {
      const val = randomSeq[randIdx % randomSeq.length];
      randIdx += 1;
      return val;
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/900/")) {
        triggerCalls += 1;
        if (triggerCalls === 1) {
          pauseStart = performance.now();
          setTimeout(notifyPaused, 15);
          return new Response(
            JSON.stringify({ global: true, retry_after: 0.2 }),
            {
              status: 429,
              headers: { "X-RateLimit-Global": "true" },
            }
          );
        }
        return new Response("[]", { status: 200 });
      }
      wakeupTimes.push(performance.now());
      return new Response("[]", { status: 200 });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const trigger = client.messagesBefore("900");
    await paused;
    await Promise.all([
      trigger,
      client.messagesBefore("901"),
      client.messagesBefore("902"),
      client.messagesBefore("903"),
    ]);

    assert.equal(wakeupTimes.length, 3);
    const minWake = Math.min(...wakeupTimes);
    const maxWake = Math.max(...wakeupTimes);
    assert.ok(
      minWake - pauseStart >= 195,
      `expected all workers to wait for pause, got ${minWake - pauseStart}ms`
    );
    assert.ok(
      maxWake - minWake >= 10,
      `expected jittered wakeup spread >= 10ms, got ${maxWake - minWake}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  }
});

test("8-worker contention on provisional->limit=5 bucket has no RateLimiter.next runaway", async () => {
  const originalFetch = globalThis.fetch;
  let totalCalls = 0;
  let windowResetAt = 0;
  let windowRemaining = 5;
  try {
    globalThis.fetch = (async () => {
      totalCalls += 1;
      const now = performance.now();
      if (now >= windowResetAt) {
        windowResetAt = now + 60;
        windowRemaining = 5;
      }
      if (windowRemaining <= 0) {
        return new Response(
          JSON.stringify({ retry_after: 0.05, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": "contend-5",
              "X-RateLimit-Scope": "user",
            },
          }
        );
      }
      windowRemaining -= 1;
      const rem = windowRemaining;
      const resetAfterSec = Math.max(0.01, (windowResetAt - now) / 1000);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify([{ id: String(totalCalls) }]), {
        status: 200,
        headers: {
          "X-RateLimit-Bucket": "contend-5",
          "X-RateLimit-Limit": "5",
          "X-RateLimit-Remaining": String(rem),
          "X-RateLimit-Reset-After": resetAfterSec.toFixed(3),
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", {
      rate: 80,
      initialRate: 80,
    });
    const started = performance.now();
    let cursor = 0;
    const totalRequests = 40;
    const workers = Array.from({ length: 8 }, async () => {
      for (;;) {
        const idx = cursor;
        cursor += 1;
        if (idx >= totalRequests) return;
        await client.messagesBefore("1001", String(idx + 1));
      }
    });
    await Promise.all(workers);
    const elapsedMs = performance.now() - started;
    const diag = client.getRateLimitDiagnostics();
    assert.equal(client.requests, totalRequests);
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.ok(
      elapsedMs < 2500,
      `expected bounded completion without limiter runaway (<2500ms), got ${Math.round(elapsedMs)}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("aborted workers across 20 failing channels never poison RateLimiter.next or leak inFlight", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/9999/")) {
        return new Response('[{"id":"ok"}]', { status: 200 });
      }
      return new Response(
        JSON.stringify({ code: 50001, message: "Missing Access" }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }
      );
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", {
      rate: 10,
      initialRate: 6,
    });

    for (let ch = 1; ch <= 20; ch += 1) {
      const ac = new AbortController();
      await Promise.allSettled(
        Array.from({ length: 8 }, async (_, idx) => {
          try {
            await client.messagesBefore(String(ch), String(idx + 1), 100, ac.signal);
          } catch (err) {
            if (!ac.signal.aborted) ac.abort(err);
          }
        })
      );
    }

    const beforeOk = performance.now();
    const res = await client.messagesBefore("9999");
    const elapsedMs = performance.now() - beforeOk;
    const diag = client.getRateLimitDiagnostics();
    assert.deepEqual(res, [{ id: "ok" }]);
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.ok(
      elapsedMs < 600,
      `expected channel 21 not stalled by prior aborted workers (<600ms), got ${Math.round(elapsedMs)}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("global 429 cooldown release is guaranteed and bounded even if triggering request aborts", async () => {
  const originalFetch = globalThis.fetch;
  let triggerCalls = 0;
  let global429At = 0;
  const resumedAt: number[] = [];
  let notify429!: () => void;
  const hit429 = new Promise<void>((resolve) => {
    notify429 = resolve;
  });

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/2000/")) {
        triggerCalls += 1;
        if (triggerCalls === 1) {
          global429At = performance.now();
          setTimeout(notify429, 5);
          return new Response(
            JSON.stringify({ global: true, retry_after: 0.12 }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Global": "true",
              },
            }
          );
        }
      }
      resumedAt.push(performance.now());
      return new Response('[{"id":"ok"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 1000 });
    const triggerAc = new AbortController();
    const triggerPromise = client.messagesBefore("2000", null, 100, triggerAc.signal);
    await hit429;
    // Abort the worker that triggered the global 429 while cooldown is active.
    setTimeout(() => triggerAc.abort(new Error("trigger cancelled")), 20);

    const others = Array.from({ length: 7 }, (_, i) =>
      client.messagesBefore(String(2001 + i))
    );
    await assert.rejects(triggerPromise, /trigger cancelled/);
    const results = await Promise.all(others);

    assert.equal(results.length, 7);
    const minDelta = Math.min(...resumedAt) - global429At;
    const maxDelta = Math.max(...resumedAt) - global429At;
    assert.ok(
      minDelta >= 115,
      `expected workers to respect global retry_after >= 115ms, got ${Math.round(minDelta)}ms`
    );
    assert.ok(
      maxDelta < 1200,
      `expected no stall > Retry-After + small epsilon (<1200ms), got ${Math.round(maxDelta)}ms`
    );
    const diag = client.getRateLimitDiagnostics();
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("429 never fails a range by itself (>45 consecutive 429s succeed) and honors AbortSignal", async () => {
  const originalFetch = globalThis.fetch;
  const originalRandom = Math.random;
  let calls = 0;
  try {
    Math.random = () => 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls <= 45) {
        return new Response(
          JSON.stringify({ retry_after: 0.01, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": "endless-429",
              "X-RateLimit-Scope": "user",
            },
          }
        );
      }
      return new Response('[{"id":"survived"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    // Mock setTimeout? Keep real timers: 45 * ~260ms ≈ 11.7s -> actually use a fast custom check:
    // Use client with AbortSignal test alongside a 42-hit retry check.
    const client = new DiscordClient("test-token", { rate: 10000 });
    const res = await client.messagesBefore("3000");
    assert.deepEqual(res, [{ id: "survived" }]);
    assert.equal(calls, 46);
    assert.equal(client.rateLimited, 45);

    // Verify AbortSignal still interrupts repeated 429s promptly.
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({ retry_after: 5, global: false }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-RateLimit-Bucket": "abort-429",
            "X-RateLimit-Scope": "user",
          },
        }
      );
    }) as typeof globalThis.fetch;

    const ac = new AbortController();
    const startAbort = performance.now();
    setTimeout(() => ac.abort(new Error("user stopped")), 40);
    await assert.rejects(
      client.messagesBefore("3001", null, 100, ac.signal),
      /user stopped/
    );
    assert.ok(
      performance.now() - startAbort < 500,
      "expected AbortSignal to cancel 429 wait promptly"
    );
  } finally {
    globalThis.fetch = originalFetch;
    Math.random = originalRandom;
  }
});

test("reset header parsing edge cases, clock skew via Date header, and Infinity preservation after 429", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Part 1: empty and invalid x-ratelimit-reset-after fall back to Date-compensated x-ratelimit-reset.
    let callIdx = 0;
    const times: number[] = [];
    globalThis.fetch = (async () => {
      callIdx += 1;
      times.push(performance.now());
      // Server clock intentionally skewed +3600s ahead of local Date.now(), but reset is +0.08s after Date header.
      const skewedServerNowMs = Date.now() + 3_600_000;
      const resetEpochSec = ((skewedServerNowMs + 80) / 1000).toFixed(3);
      const serverDate = new Date(skewedServerNowMs).toUTCString();
      return new Response(JSON.stringify([{ id: String(callIdx) }]), {
        status: 200,
        headers: {
          Date: serverDate,
          "X-RateLimit-Bucket": "skew-bucket",
          "X-RateLimit-Limit": "1",
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset-After": callIdx === 1 ? "" : "not-a-number",
          "X-RateLimit-Reset": resetEpochSec,
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    await client.messagesBefore("4000", "1");
    await client.messagesBefore("4000", "2");
    await client.messagesBefore("4000", "3");
    const gap1 = times[1] - times[0];
    const gap2 = times[2] - times[1];
    assert.ok(
      gap1 >= 50 && gap1 < 1500,
      `expected Date-compensated fallback wait (~80ms), got ${Math.round(gap1)}ms`
    );
    assert.ok(
      gap2 >= 50 && gap2 < 1500,
      `expected invalid reset-after fallback wait (~80ms), got ${Math.round(gap2)}ms`
    );

    // Part 2: Headerless 200 (limit = Infinity) followed by user 429 restores Infinity after reset.
    let phaseCalls = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    globalThis.fetch = (async () => {
      phaseCalls += 1;
      if (phaseCalls === 1) {
        return new Response('[{"id":"init"}]', { status: 200 });
      }
      if (phaseCalls === 2) {
        return new Response(
          JSON.stringify({ retry_after: 0.05, global: false }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        );
      }
      concurrent += 1;
      if (concurrent > maxConcurrent) maxConcurrent = concurrent;
      await new Promise((resolve) => setTimeout(resolve, 40));
      concurrent -= 1;
      return new Response(JSON.stringify([{ id: String(phaseCalls) }]), {
        status: 200,
      });
    }) as typeof globalThis.fetch;

    const infClient = new DiscordClient("test-token", { rate: 10000 });
    await infClient.messagesBefore("4001", "1");
    await infClient.messagesBefore("4001", "2"); // hits 429, resets after cooldown
    await Promise.all([
      infClient.messagesBefore("4001", "3"),
      infClient.messagesBefore("4001", "4"),
      infClient.messagesBefore("4001", "5"),
    ]);
    assert.ok(
      maxConcurrent >= 2,
      `expected headerless bucket to remain parallel after 429 reset, saw maxConcurrent=${maxConcurrent}`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("headerless user-token JSON 429 with global=false is classified as user and does not pause other channels", async () => {
  assert.equal(
    classifyRateLimitScope(
      JSON.stringify({
        message: "You are being rate limited.",
        retry_after: 0.4,
        global: false,
      }),
      new Headers()
    ),
    "user"
  );

  const originalFetch = globalThis.fetch;
  let ch1Calls = 0;
  let ch1HitAt = 0;
  let ch2FetchAt = 0;
  let notifyHit!: () => void;
  const hitPromise = new Promise<void>((resolve) => {
    notifyHit = resolve;
  });
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.includes("/channels/5000/")) {
        ch1Calls += 1;
        if (ch1Calls === 1) {
          ch1HitAt = performance.now();
          setTimeout(notifyHit, 5);
          return new Response(
            JSON.stringify({ retry_after: 0.25, global: false }),
            {
              status: 429,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
        return new Response('[{"id":"c1"}]', { status: 200 });
      }
      ch2FetchAt = performance.now();
      return new Response('[{"id":"c2"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const p1 = client.messagesBefore("5000");
    await hitPromise;
    const p2 = client.messagesBefore("5001");
    await Promise.all([p1, p2]);
    assert.ok(
      ch2FetchAt - ch1HitAt < 120,
      `expected unrelated channel not globally paused (<120ms), got ${Math.round(ch2FetchAt - ch1HitAt)}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("slow in-flight request does not block other workers past bucket.resetAt", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('[{"id":"1"}]', {
          status: 200,
          headers: {
            "X-RateLimit-Bucket": "slow-req-bucket",
            "X-RateLimit-Limit": "2",
            "X-RateLimit-Remaining": "1",
            "X-RateLimit-Reset-After": "0.06",
          },
        });
      }
      if (calls === 2) {
        // Hung/slow in-flight request occupying the last remaining slot.
        await new Promise((resolve) => setTimeout(resolve, 450));
        return new Response('[{"id":"2"}]', {
          status: 200,
          headers: {
            "X-RateLimit-Bucket": "slow-req-bucket",
            "X-RateLimit-Limit": "2",
            "X-RateLimit-Remaining": "1",
            "X-RateLimit-Reset-After": "0.5",
          },
        });
      }
      return new Response('[{"id":"3"}]', {
        status: 200,
        headers: {
          "X-RateLimit-Bucket": "slow-req-bucket",
          "X-RateLimit-Limit": "2",
          "X-RateLimit-Remaining": "1",
          "X-RateLimit-Reset-After": "0.5",
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    await client.messagesBefore("6000", "1");

    const started = performance.now();
    const slowP = client.messagesBefore("6000", "2");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const fastRes = await client.messagesBefore("6000", "3");
    const fastElapsed = performance.now() - started;

    assert.deepEqual(fastRes, [{ id: "3" }]);
    assert.ok(
      fastElapsed < 320,
      `expected worker 2 to wake after bucket.resetAt (~60ms) instead of waiting 450ms for worker 1, got ${Math.round(fastElapsed)}ms`
    );
    await slowP;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("transient non-JSON 403 retries while genuine Discord JSON 403 fails immediately", async () => {
  const originalFetch = globalThis.fetch;
  try {
    let html403Calls = 0;
    globalThis.fetch = (async () => {
      html403Calls += 1;
      if (html403Calls === 1) {
        return new Response("<html><body>Cloudflare Challenge</body></html>", {
          status: 403,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response('[{"id":"recovered-403"}]', { status: 200 });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", { rate: 10000 });
    const recovered = await client.messagesBefore("7000");
    assert.deepEqual(recovered, [{ id: "recovered-403" }]);
    assert.equal(html403Calls, 2);

    let json403Calls = 0;
    globalThis.fetch = (async () => {
      json403Calls += 1;
      return new Response(
        JSON.stringify({ code: 50001, message: "Missing Access" }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }
      );
    }) as typeof globalThis.fetch;

    await assert.rejects(
      client.messagesBefore("7001"),
      (err: unknown) =>
        err instanceof Error &&
        err.name === "DiscordError" &&
        (err as { status?: number }).status === 403
    );
    assert.equal(json403Calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("51-channel 8-worker server simulation with global 429s and bucket exhaustion completes with zero failures", async () => {
  const originalFetch = globalThis.fetch;
  const bucketState = new Map<string, { resetAt: number; remaining: number }>();
  let totalFetches = 0;
  let maxGapMs = 0;
  let lastSuccessAt = performance.now();
  let injectedGlobals = 0;

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      totalFetches += 1;
      const pathname = new URL(String(input)).pathname;
      const now = performance.now();

      // Inject 3 global 429s across the 51-channel run.
      if (
        (totalFetches === 40 || totalFetches === 110 || totalFetches === 180) &&
        injectedGlobals < 3
      ) {
        injectedGlobals += 1;
        return new Response(
          JSON.stringify({ global: true, retry_after: 0.08 }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Global": "true",
            },
          }
        );
      }

      let state = bucketState.get(pathname);
      if (!state || now >= state.resetAt) {
        state = { resetAt: now + 45, remaining: 5 };
        bucketState.set(pathname, state);
      }
      if (state.remaining <= 0) {
        const retrySec = Math.max(0.02, (state.resetAt - now) / 1000);
        return new Response(
          JSON.stringify({ retry_after: retrySec, global: false }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Bucket": `b-${pathname}`,
              "X-RateLimit-Scope": "user",
            },
          }
        );
      }
      state.remaining -= 1;
      const resetAfterSec = Math.max(0.01, (state.resetAt - now) / 1000);
      const gap = now - lastSuccessAt;
      if (gap > maxGapMs) maxGapMs = gap;
      lastSuccessAt = now;

      return new Response(JSON.stringify([{ id: String(totalFetches) }]), {
        status: 200,
        headers: {
          "X-RateLimit-Bucket": `b-${pathname}`,
          "X-RateLimit-Limit": "5",
          "X-RateLimit-Remaining": String(state.remaining),
          "X-RateLimit-Reset-After": resetAfterSec.toFixed(3),
        },
      });
    }) as typeof globalThis.fetch;

    const client = new DiscordClient("test-token", {
      rate: 120,
      initialRate: 80,
    });
    const channelsCompleted: number[] = [];
    for (let ch = 1; ch <= 51; ch += 1) {
      let nextPage = 0;
      const pagesPerChannel = 4;
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          for (;;) {
            const p = nextPage;
            nextPage += 1;
            if (p >= pagesPerChannel) return;
            await client.messagesBefore(String(8000 + ch), String(p + 1));
          }
        })
      );
      channelsCompleted.push(ch);
    }

    const diag = client.getRateLimitDiagnostics();
    assert.equal(channelsCompleted.length, 51);
    assert.equal(client.requests, 51 * 4);
    assert.equal(diag.totalInFlight, 0);
    assert.equal(diag.totalWaiters, 0);
    assert.ok(
      client.rateLimited <= 15,
      `expected very low rateLimited count, got ${client.rateLimited}`
    );
    assert.ok(
      maxGapMs < 1500,
      `expected no stall > Retry-After + small epsilon (<1500ms), got ${Math.round(maxGapMs)}ms`
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
