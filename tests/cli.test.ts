/**
 * Offline mocked tests for CLI bot-token mode, token normalization/validation,
 * user-token risk warnings, and actionable 401/403 error messages.
 *
 * Strictly offline: mocks globalThis.fetch with obvious placeholder tokens.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BOT_USER_AGENT, DEFAULT_USER_AGENT } from "../src/api.js";
import { main as cliMain } from "../src/cli.js";
import {
  BOT_PERMISSIONS,
  BOT_SETUP_CHECKLIST,
  BOT_SETUP_DOC_PATH,
  TokenValidationError,
  buildBotInviteUrl,
  normalizeToken,
  resolveTokenConfig,
} from "../src/token-policy.js";
import { snowflakeAt } from "../src/util.js";

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
}

async function withMockedCliEnv<T>(
  envPatch: Record<string, string | undefined>,
  fetchHandler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: (io: {
    stdout: () => string;
    stderr: () => string;
    calls: CapturedCall[];
  }) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const savedEnv: Record<string, string | undefined> = {};

  const trackedKeys = new Set([
    "DISCORD_BOT_TOKEN",
    "DISCORD_TOKEN",
    "DISCORD_TOKEN_TYPE",
    "DISCORD_BOT",
    "DISCORD_TOKEN_IS_BOT",
    ...Object.keys(envPatch),
  ]);
  for (const key of trackedKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(envPatch)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }

  let outBuf = "";
  let errBuf = "";
  const calls: CapturedCall[] = [];

  process.stdout.write = ((chunk: string | Uint8Array) => {
    outBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: string | Uint8Array) => {
    errBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;

  console.log = (...args: unknown[]) => {
    outBuf += `${args.map(String).join(" ")}\n`;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({ url, headers });
    return await fetchHandler(url, init);
  }) as typeof globalThis.fetch;

  try {
    return await fn({
      stdout: () => outBuf,
      stderr: () => errBuf,
      calls,
    });
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    console.log = originalLog;
    for (const key of trackedKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("token-policy normalization, resolution & checklist", () => {
  test("normalizeToken strips accidental leading Bot prefix and rejects empty/whitespace tokens", () => {
    assert.deepEqual(normalizeToken("  Bot mock-bot-token  "), {
      token: "mock-bot-token",
      hadBotPrefix: true,
    });
    assert.deepEqual(normalizeToken("bot   mock-bot-token-2"), {
      token: "mock-bot-token-2",
      hadBotPrefix: true,
    });
    assert.deepEqual(normalizeToken("mock-plain-token"), {
      token: "mock-plain-token",
      hadBotPrefix: false,
    });

    assert.throws(() => normalizeToken(""), TokenValidationError);
    assert.throws(() => normalizeToken("   \t\n  "), TokenValidationError);
    assert.throws(() => normalizeToken("Bot   "), TokenValidationError);

    const badSecret = "mock-secret-with space-value";
    assert.throws(
      () => normalizeToken(badSecret),
      (err: unknown) => {
        assert.ok(err instanceof TokenValidationError);
        assert.ok(!err.message.includes(badSecret));
        return true;
      }
    );
  });

  test("resolveTokenConfig supports DISCORD_BOT_TOKEN, DISCORD_TOKEN_TYPE, DISCORD_BOT, and backward-compatible DISCORD_TOKEN", () => {
    const botFromEnv = resolveTokenConfig({
      env: { DISCORD_BOT_TOKEN: "Bot mock-bot-env" },
    });
    assert.deepEqual(botFromEnv, {
      token: "mock-bot-env",
      isBot: true,
      mode: "bot",
      source: "env:DISCORD_BOT_TOKEN",
    });

    const botFromType = resolveTokenConfig({
      env: { DISCORD_TOKEN: "mock-bot-typed", DISCORD_TOKEN_TYPE: "bot" },
    });
    assert.equal(botFromType.isBot, true);
    assert.equal(botFromType.token, "mock-bot-typed");

    const botFromBool = resolveTokenConfig({
      env: { DISCORD_TOKEN: "mock-bot-flag", DISCORD_BOT: "true" },
    });
    assert.equal(botFromBool.isBot, true);

    const userLegacy = resolveTokenConfig({
      env: { DISCORD_TOKEN: "mock-user-legacy" },
    });
    assert.deepEqual(userLegacy, {
      token: "mock-user-legacy",
      isBot: false,
      mode: "user",
      source: "env:DISCORD_TOKEN",
    });

    assert.throws(
      () =>
        resolveTokenConfig({
          token: "mock-token",
          botFlag: true,
          userTokenFlag: true,
          env: {},
        }),
      TokenValidationError
    );

    assert.throws(
      () =>
        resolveTokenConfig({
          userTokenFlag: true,
          env: { DISCORD_BOT_TOKEN: "mock-bot-only" },
        }),
      TokenValidationError
    );
  });

  test("bot setup checklist constants and invite URL builder", () => {
    assert.equal(BOT_PERMISSIONS.VIEW_CHANNEL, 1024);
    assert.equal(BOT_PERMISSIONS.READ_MESSAGE_HISTORY, 65536);
    assert.equal(BOT_PERMISSIONS.REQUIRED_INTEGER, 66560);
    assert.equal(BOT_SETUP_CHECKLIST.permissionsInteger, 66560);
    assert.ok(
      BOT_SETUP_CHECKLIST.privilegedIntents.some(
        (intent) => intent.name === "MESSAGE CONTENT INTENT" && intent.required
      )
    );
    assert.equal(
      buildBotInviteUrl("123456789012345678"),
      "https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=66560&scope=bot"
    );
    assert.throws(() => buildBotInviteUrl("not-a-snowflake"), TokenValidationError);
  });
});

describe("CLI bot-token mode & user-token warnings", () => {
  test("DISCORD_BOT_TOKEN sends Bot auth + DiscordBot UA, emits no user warning, and exports without calling /messages/search", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dme-cli-bot-test-"));
    const workdir = join(dir, "work");
    const outPath = join(dir, "out.json");
    const channelId = String(snowflakeAt(new Date("2025-01-01T00:00:00Z")));
    const msg1Id = String(snowflakeAt(new Date("2025-01-02T12:00:00Z")));
    const msg2Id = String(snowflakeAt(new Date("2025-01-03T12:00:00Z")));

    try {
      await withMockedCliEnv(
        { DISCORD_BOT_TOKEN: "Bot mock-bot-token" },
        (url) => {
          if (url.includes("/messages/search")) {
            throw new Error("bot mode must never call /messages/search");
          }
          if (url.endsWith(`/channels/${channelId}`)) {
            return jsonResponse({
              id: channelId,
              name: "general",
              guild_id: "999000111",
            });
          }
          if (url.endsWith("/guilds/999000111")) {
            return jsonResponse({ id: "999000111", name: "Archive Guild" });
          }
          if (url.includes(`/channels/${channelId}/messages`)) {
            return jsonResponse([
              {
                id: msg2Id,
                channel_id: channelId,
                author: { id: "222", username: "bob" },
                timestamp: "2025-01-03T12:00:00.000Z",
                content: "other author",
                attachments: [],
              },
              {
                id: msg1Id,
                channel_id: channelId,
                author: { id: "111", username: "alice" },
                timestamp: "2025-01-02T12:00:00.000Z",
                content: "hello from bot export",
                attachments: [],
              },
            ]);
          }
          return jsonResponse({ message: "unexpected route" }, 404);
        },
        async ({ stderr, calls }) => {
          const code = await cliMain([
            "export",
            "--channel",
            channelId,
            "--author",
            "111",
            "--since",
            "2025-01-01",
            "--until",
            "2025-01-05",
            "--ranges",
            "1",
            "--workers",
            "1",
            "--rate",
            "100",
            "--work",
            workdir,
            "--out",
            outPath,
          ]);
          assert.equal(code, 0);
          assert.ok(calls.length >= 2);
          for (const call of calls) {
            assert.equal(call.headers["authorization"], "Bot mock-bot-token");
            assert.equal(call.headers["user-agent"], BOT_USER_AGENT);
            assert.ok(!call.url.includes("/messages/search"));
          }
          const errText = stderr();
          assert.ok(!errText.includes("self-botting"));
          assert.ok(!errText.includes("Terms of Service"));
          assert.ok(errText.includes("bot token"));

          const exported = JSON.parse(await readFile(outPath, "utf8")) as {
            messages: Array<{ id: string; content: string }>;
          };
          assert.equal(exported.messages.length, 1);
          assert.equal(exported.messages[0].id, msg1Id);
          assert.equal(exported.messages[0].content, "hello from bot export");
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("whole-channel export with --bot (no --author) exports all authors cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dme-cli-bot-channel-"));
    const workdir = join(dir, "work");
    const outPath = join(dir, "channel.json");
    const channelId = String(snowflakeAt(new Date("2025-01-01T00:00:00Z")));
    const msg1Id = String(snowflakeAt(new Date("2025-01-02T12:00:00Z")));
    const msg2Id = String(snowflakeAt(new Date("2025-01-03T12:00:00Z")));

    try {
      await withMockedCliEnv(
        {},
        (url) => {
          if (url.includes("/messages/search")) {
            throw new Error("bot mode must never call /messages/search");
          }
          if (url.endsWith(`/channels/${channelId}`)) {
            return jsonResponse({ id: channelId, name: "announcements", guild_id: "999" });
          }
          if (url.endsWith("/guilds/999")) {
            return jsonResponse({ id: "999", name: "Guild" });
          }
          if (url.includes(`/channels/${channelId}/messages`)) {
            return jsonResponse([
              {
                id: msg2Id,
                channel_id: channelId,
                author: { id: "222", username: "bob" },
                timestamp: "2025-01-03T12:00:00.000Z",
                content: "second",
                attachments: [],
              },
              {
                id: msg1Id,
                channel_id: channelId,
                author: { id: "111", username: "alice" },
                timestamp: "2025-01-02T12:00:00.000Z",
                content: "first",
                attachments: [],
              },
            ]);
          }
          return jsonResponse({}, 404);
        },
        async ({ stderr, calls }) => {
          const code = await cliMain([
            "export",
            "--bot",
            "--token",
            "mock-cli-bot-token",
            "--channel",
            channelId,
            "--since",
            "2025-01-01",
            "--until",
            "2025-01-05",
            "--ranges",
            "1",
            "--workers",
            "1",
            "--rate",
            "100",
            "--work",
            workdir,
            "--out",
            outPath,
          ]);
          assert.equal(code, 0);
          assert.equal(calls[0].headers["authorization"], "Bot mock-cli-bot-token");
          assert.ok(!stderr().includes("self-botting"));

          const exported = JSON.parse(await readFile(outPath, "utf8")) as {
            messages: Array<{ id: string }>;
          };
          assert.equal(exported.messages.length, 2);
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("info in bot mode explains /messages/search is user-only without calling Discord", async () => {
    await withMockedCliEnv(
      { DISCORD_BOT_TOKEN: "mock-bot-token" },
      () => {
        throw new Error("info --bot should not make any HTTP calls");
      },
      async ({ stderr, calls }) => {
        const code = await cliMain([
          "info",
          "--channel",
          "123456789",
          "--author",
          "987654321",
        ]);
        assert.equal(code, 2);
        assert.equal(calls.length, 0);
        const errText = stderr();
        assert.ok(errText.includes("/messages/search"));
        assert.ok(errText.includes("export --bot"));
        assert.ok(errText.includes(BOT_SETUP_DOC_PATH));
      }
    );
  });

  test("user-token mode emits prominent ToS/account-risk warning on stderr and still completes cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dme-cli-user-test-"));
    const workdir = join(dir, "work");
    const outPath = join(dir, "user.json");
    const channelId = String(snowflakeAt(new Date("2025-01-01T00:00:00Z")));
    const msgId = String(snowflakeAt(new Date("2025-01-02T12:00:00Z")));

    try {
      await withMockedCliEnv(
        { DISCORD_TOKEN: "mock-user-token" },
        (url) => {
          if (url.endsWith(`/channels/${channelId}`)) {
            return jsonResponse({ id: channelId, name: "general", guild_id: "888" });
          }
          if (url.endsWith("/guilds/888")) {
            return jsonResponse({ id: "888", name: "User Guild" });
          }
          if (url.includes("/messages/search")) {
            return jsonResponse({
              total_results: 1,
              messages: [[{ id: msgId, timestamp: "2025-01-02T12:00:00.000Z" }]],
            });
          }
          if (url.includes(`/channels/${channelId}/messages`)) {
            return jsonResponse([
              {
                id: msgId,
                channel_id: channelId,
                author: { id: "111", username: "alice" },
                timestamp: "2025-01-02T12:00:00.000Z",
                content: "user mode message",
                attachments: [],
              },
            ]);
          }
          return jsonResponse({}, 404);
        },
        async ({ stderr, calls }) => {
          const code = await cliMain([
            "export",
            "--channel",
            channelId,
            "--author",
            "111",
            "--since",
            "2025-01-01",
            "--until",
            "2025-01-05",
            "--ranges",
            "1",
            "--workers",
            "1",
            "--rate",
            "100",
            "--work",
            workdir,
            "--out",
            outPath,
          ]);
          assert.equal(code, 0);
          assert.equal(calls[0].headers["authorization"], "mock-user-token");
          assert.equal(calls[0].headers["user-agent"], DEFAULT_USER_AGENT);

          const errText = stderr();
          assert.ok(errText.includes("WARNING: User-token mode"));
          assert.ok(errText.includes("Terms of Service"));
          assert.ok(errText.includes("platform-manipulation"));
          assert.ok(errText.includes("DISCORD_BOT_TOKEN"));
          assert.ok(errText.includes(BOT_SETUP_DOC_PATH));
          assert.ok(!errText.includes("mock-user-token"));
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI 401 and 403 actionable error guidance (no token leakage)", () => {
  test("HTTP 401 in bot mode gives token rotation + resume guidance without leaking token", async () => {
    const secretToken = "mock-revoked-bot-token-do-not-leak";
    await withMockedCliEnv(
      { DISCORD_BOT_TOKEN: secretToken },
      () => jsonResponse({ message: "401: Unauthorized", code: 0 }, 401),
      async ({ stderr }) => {
        const code = await cliMain([
          "export",
          "--channel",
          "123456789",
          "--work",
          "./resume-dir",
        ]);
        assert.equal(code, 2);
        const errText = stderr();
        assert.ok(errText.includes("HTTP 401"));
        assert.ok(errText.includes("Reset Token"));
        assert.ok(errText.includes("--work ./resume-dir"));
        assert.ok(!errText.includes(secretToken));
      }
    );
  });

  test("HTTP 401 in user mode recommends switching to Bot Token and explains resume without leaking token", async () => {
    const secretToken = "mock-invalidated-user-token-do-not-leak";
    await withMockedCliEnv(
      { DISCORD_TOKEN: secretToken },
      () => jsonResponse({ message: "401: Unauthorized", code: 0 }, 401),
      async ({ stderr }) => {
        const code = await cliMain([
          "export",
          "--channel",
          "123456789",
          "--work",
          "./user-resume-dir",
        ]);
        assert.equal(code, 2);
        const errText = stderr();
        assert.ok(errText.includes("HTTP 401"));
        assert.ok(errText.includes("DISCORD_BOT_TOKEN"));
        assert.ok(errText.includes("./user-resume-dir"));
        assert.ok(!errText.includes(secretToken));
      }
    );
  });

  test("HTTP 403 in bot mode gives View Channel / Read Message History / Message Content Intent guidance", async () => {
    const secretToken = "mock-forbidden-bot-token-do-not-leak";
    await withMockedCliEnv(
      { DISCORD_BOT_TOKEN: secretToken },
      () => jsonResponse({ message: "Missing Access", code: 50001 }, 403),
      async ({ stderr }) => {
        const code = await cliMain([
          "export",
          "--channel",
          "123456789",
        ]);
        assert.equal(code, 2);
        const errText = stderr();
        assert.ok(errText.includes("HTTP 403"));
        assert.ok(errText.includes("66560"));
        assert.ok(errText.includes("View Channel"));
        assert.ok(errText.includes("Read Message History"));
        assert.ok(errText.includes("MESSAGE CONTENT INTENT"));
        assert.ok(errText.includes(BOT_SETUP_DOC_PATH));
        assert.ok(!errText.includes(secretToken));
      }
    );
  });

  test("HTTP 403 in user mode gives access guidance without leaking token", async () => {
    const secretToken = "mock-forbidden-user-token-do-not-leak";
    await withMockedCliEnv(
      { DISCORD_TOKEN: secretToken },
      () => jsonResponse({ message: "Missing Access", code: 50001 }, 403),
      async ({ stderr }) => {
        const code = await cliMain([
          "export",
          "--channel",
          "123456789",
        ]);
        assert.equal(code, 2);
        const errText = stderr();
        assert.ok(errText.includes("HTTP 403"));
        assert.ok(errText.includes("Bot Token"));
        assert.ok(errText.includes(BOT_SETUP_DOC_PATH));
        assert.ok(!errText.includes(secretToken));
      }
    );
  });
});
