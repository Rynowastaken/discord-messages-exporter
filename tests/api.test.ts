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
