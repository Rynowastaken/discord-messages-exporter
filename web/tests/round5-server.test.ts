import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { DiscordError, type DiscordClient } from "../../src/api.js";
import {
  Job,
  SERVER_MANIFEST_FILENAME,
  SERVER_MANIFEST_VERSION,
  createApp,
  loadServerManifest,
  normalizeToken,
  setClientFactory,
  type ServerManifest,
} from "../server.js";

interface JobInternals {
  run(): Promise<void>;
}

function internals(job: Job): JobInternals {
  return job as unknown as JobInternals;
}

async function waitFor(
  check: () => boolean,
  timeoutMs = 10000
): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for job");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function makeJob(
  payload: Record<string, unknown>
): Promise<{ job: Job; directory: string }> {
  const job = new Job(payload);
  const directory = await mkdtemp(join(tmpdir(), "dae-r5-job-"));
  (job as unknown as { jobDir: string }).jobDir = directory;
  (job as unknown as { workdir: string }).workdir = join(directory, "work");
  (job as unknown as { outPath: string }).outPath = join(
    directory,
    "messages.json"
  );
  return { job, directory };
}

async function httpJson(
  port: number,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown>; raw: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
            raw,
          });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Round 5: Bot-token mode & env vars", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "DISCORD_BOT_TOKEN",
    "DISCORD_TOKEN",
    "DISCORD_TOKEN_IS_BOT",
    "DISCORD_TOKEN_TYPE",
    "DISCORD_IS_BOT",
    "DISCORD_BOT",
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    setClientFactory(null);
  });

  after(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    setClientFactory(null);
  });

  test("normalizeToken strips accidental leading Bot prefix only for bot tokens", () => {
    assert.equal(normalizeToken("Bot abc.123.xyz", true), "abc.123.xyz");
    assert.equal(normalizeToken("  bot   abc.123.xyz  ", true), "abc.123.xyz");
    assert.equal(normalizeToken("Bot abc.123.xyz", false), "Bot abc.123.xyz");
    assert.equal(normalizeToken("plain-token", true), "plain-token");
  });

  test("DISCORD_BOT_TOKEN env var is detected with is_bot: true and never leaked", async () => {
    process.env.DISCORD_BOT_TOKEN = "Bot fake-bot-secret-token";
    let capturedToken = "";
    let capturedIsBot = false;
    setClientFactory((token, options) => {
      capturedToken = token;
      capturedIsBot = Boolean(options.isBot);
      return {
        rateLimited: 0,
        me: async () => ({
          id: "bot-1",
          username: "archiver-bot",
          global_name: null,
          bot: true,
        }),
        guild: async (id: string) => ({ id, name: "Bot Guild" }),
        guildChannels: async () => [
          { id: "101", name: "general", type: 0, position: 0 },
        ],
        channel: async (id: string) => ({
          id,
          name: "general",
          guild_id: "g1",
        }),
        search: async () => {
          throw new Error("search must not be called in bot mode");
        },
      } as unknown as DiscordClient;
    });

    const app = createApp();
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    const { port } = app.address() as AddressInfo;

    try {
      const tokenRes = await httpJson(port, "GET", "/api/token");
      assert.equal(tokenRes.status, 200);
      assert.equal(tokenRes.json.configured, true);
      assert.equal(tokenRes.json.source, "env");
      assert.equal(tokenRes.json.is_bot, true);
      assert.ok(!tokenRes.raw.includes("fake-bot-secret-token"));

      const statusRes = await httpJson(port, "GET", "/api/status");
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json.server_token, true);
      assert.equal(statusRes.json.server_token_is_bot, true);
      assert.ok(!statusRes.raw.includes("fake-bot-secret-token"));

      // /api/info in bot mode skips /messages/search and returns a clear note
      const infoRes = await httpJson(port, "POST", "/api/info", {
        mode: "author",
        channel: "101",
        author: "u1",
      });
      assert.equal(infoRes.status, 200);
      assert.equal(capturedToken, "fake-bot-secret-token");
      assert.equal(capturedIsBot, true);
      const infoObj = infoRes.json.info as Record<string, unknown>;
      assert.equal(infoObj.total_results, null);
      assert.match(String(infoObj.note ?? ""), /bot token/i);
    } finally {
      await new Promise<void>((resolve) => app.close(() => resolve()));
    }
  });

  test("DISCORD_TOKEN with DISCORD_TOKEN_TYPE=bot / DISCORD_IS_BOT=1 sets is_bot: true", async () => {
    process.env.DISCORD_TOKEN = "Bot env-bot-token";
    process.env.DISCORD_TOKEN_TYPE = "bot";

    const job = new Job({ mode: "channel", channel: "101" });
    assert.equal(job.config.is_bot, true);

    delete process.env.DISCORD_TOKEN_TYPE;
    process.env.DISCORD_IS_BOT = "1";
    const job2 = new Job({ mode: "channel", channel: "101" });
    assert.equal(job2.config.is_bot, true);

    delete process.env.DISCORD_IS_BOT;
    process.env.DISCORD_BOT = "1";
    const job3 = new Job({ mode: "channel", channel: "101" });
    assert.equal(job3.config.is_bot, true);
  });

  test("runAuthor in bot mode falls back to channel bounds without calling search", async () => {
    let searchCalled = false;
    setClientFactory(
      () =>
        ({
          rateLimited: 0,
          channel: async (id: string) => ({
            id,
            name: "general",
            guild_id: "g1",
          }),
          guild: async (id: string) => ({ id, name: "Guild" }),
          search: async () => {
            searchCalled = true;
            throw new DiscordError(403, "Bots cannot use this endpoint", "/search");
          },
          messagesBefore: async (
            channelId: string,
            before?: bigint | string | number | null
          ) => {
            const all = [
              {
                id: "5000",
                channel_id: channelId,
                timestamp: "2026-01-01T00:00:00.000Z",
                author: { id: "target-u", username: "alice" },
                content: "hello from alice",
                attachments: [],
              },
              {
                id: "5001",
                channel_id: channelId,
                timestamp: "2026-01-01T00:01:00.000Z",
                author: { id: "other-u", username: "bob" },
                content: "hello from bob",
                attachments: [],
              },
            ];
            return all
              .filter(
                (m) =>
                  before === null ||
                  before === undefined ||
                  BigInt(m.id) < BigInt(String(before))
              )
              .sort((a, b) => Number(b.id) - Number(a.id));
          },
        }) as unknown as DiscordClient
    );

    const { job, directory } = await makeJob({
      mode: "author",
      channel: "100",
      author: "target-u",
      token: "Bot bot-tok-123",
      is_bot: true,
      ranges: 1,
      workers: 1,
    });

    try {
      await internals(job).run();
      assert.equal(searchCalled, false);
      assert.equal(job.status, "done", job.error ?? "no error");
      const doc = JSON.parse(await readFile(job.outPath, "utf8")) as {
        messages: Array<{ id: string; author: { id: string } }>;
      };
      assert.equal(doc.messages.length, 1);
      assert.equal(doc.messages[0].id, "5000");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("Round 5: Server-mode token death, resume, 403 no_access, and manifest validation", () => {
  after(() => {
    setClientFactory(null);
  });

  test("401 token death stops immediately without hammering remaining channels, saves manifest, and resumes cleanly with a Bot Token", async () => {
    const channelCalls: Record<string, number> = {
      "101": 0,
      "102": 0,
      "103": 0,
      "104": 0,
    };
    const channelData: Record<string, number[]> = {
      "101": [1000, 1001],
      "102": [2000, 2001],
      "103": [3000, 3001],
      "104": [4000],
    };

    const usedTokens: Array<{ token: string; isBot: boolean }> = [];

    setClientFactory((token, options) => {
      const isBot = Boolean(options.isBot);
      usedTokens.push({ token, isBot });
      return {
        rateLimited: 0,
        guild: async (id: string) => ({ id, name: "Big Guild" }),
        guildChannels: async () => [
          { id: "101", name: "general", type: 0, position: 0 },
          { id: "102", name: "dev", type: 0, position: 1 },
          { id: "103", name: "design", type: 0, position: 2 },
          { id: "104", name: "ops", type: 0, position: 3 },
        ],
        messagesBefore: async (
          channelId: string,
          before?: bigint | string | number | null,
          limit = 100
        ) => {
          const cid = String(channelId);
          channelCalls[cid] = (channelCalls[cid] ?? 0) + 1;
          // Simulate user token dying with HTTP 401 on channel 102
          if (!isBot && cid === "102") {
            throw new DiscordError(401, "401: Unauthorized", `/channels/${cid}/messages`);
          }
          const ids = channelData[cid] ?? [];
          return ids
            .filter(
              (id) =>
                before === null ||
                before === undefined ||
                BigInt(id) < BigInt(String(before))
            )
            .sort((a, b) => b - a)
            .slice(0, limit)
            .map((id) => ({
              id: String(id),
              channel_id: cid,
              timestamp: `2026-01-01T00:00:0${id % 10}.000Z`,
              author: { id: "u1", username: "tester" },
              content: `msg-${id}`,
              attachments: [],
            }));
        },
      } as unknown as DiscordClient;
    });

    const { job, directory } = await makeJob({
      mode: "server",
      server: "g1",
      token: "user-token-that-dies",
      is_bot: false,
      ranges: 1,
      workers: 1,
    });

    try {
      // Phase 1: Initial run with user token -> channel 101 succeeds, channel 102 hits 401
      await internals(job).run();
      assert.equal(job.status, "partial");
      assert.equal(job.tokenDeath, true);
      assert.equal(job.interruptedReason, "token_expired");
      assert.match(job.error ?? "", /401|invalidated|Bot Token/i);

      // Remaining channels 103 & 104 were NEVER touched after 401!
      assert.equal(channelCalls["101"], 1);
      assert.equal(channelCalls["102"], 1);
      assert.equal(channelCalls["103"], 0);
      assert.equal(channelCalls["104"], 0);

      // Verify server-manifest.json was persisted with version 1
      const manifestPath = join(job.workdir, SERVER_MANIFEST_FILENAME);
      const manifest = (await loadServerManifest(manifestPath)) as ServerManifest;
      assert.ok(manifest);
      assert.equal(manifest.version, SERVER_MANIFEST_VERSION);
      assert.equal(manifest.mode, "server");
      assert.equal(manifest.guildId, "g1");
      assert.equal(manifest.interruptedReason, "token_expired");
      const statusMap = Object.fromEntries(
        manifest.channels.map((c) => [c.id, c.status])
      );
      assert.equal(statusMap["101"], "done");
      assert.equal(statusMap["102"], "token_expired");
      assert.equal(statusMap["103"], "pending");
      assert.equal(statusMap["104"], "pending");

      // Partial output already has channel 101's 2 messages
      const partialDoc = JSON.parse(await readFile(job.outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      assert.deepEqual(
        partialDoc.messages.map((m) => Number(m.id)),
        [1000, 1001]
      );

      // Phase 2: Resume with a new Bot Token (including accidental "Bot " prefix)
      const resumed = job.resume({
        token: "Bot fresh-bot-token",
        isBot: true,
      });
      assert.equal(resumed, true);
      await waitFor(() => ["done", "failed", "empty"].includes(job.status));

      assert.equal(job.status, "done", job.error ?? "no error");
      assert.equal(job.tokenDeath, false);
      assert.equal(job.interruptedReason, null);

      // Verify channel 101 was NOT re-crawled on resume!
      assert.equal(channelCalls["101"], 1);
      assert.equal(channelCalls["102"], 2);
      assert.equal(channelCalls["103"], 1);
      assert.equal(channelCalls["104"], 1);

      // Verify the bot token had "Bot " stripped and isBot: true
      assert.deepEqual(usedTokens[1], {
        token: "fresh-bot-token",
        isBot: true,
      });

      // Verify merged output has all 7 messages with zero duplicates and zero omissions
      const finalDoc = JSON.parse(await readFile(job.outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      const ids = finalDoc.messages.map((m) => Number(m.id));
      assert.deepEqual(ids, [1000, 1001, 2000, 2001, 3000, 3001, 4000]);
      assert.equal(new Set(ids).size, 7);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("server-mode bot crawl marks 403 Missing Access as no_access while accessible channels succeed", async () => {
    setClientFactory(
      () =>
        ({
          rateLimited: 0,
          guild: async (id: string) => ({ id, name: "Bot Guild" }),
          guildChannels: async () => [
            { id: "101", name: "public-chat", type: 0, position: 0 },
            { id: "102", name: "mod-private", type: 0, position: 1 },
            { id: "103", name: "announcements", type: 5, position: 2 },
          ],
          messagesBefore: async (
            channelId: string,
            before?: bigint | string | number | null
          ) => {
            const cid = String(channelId);
            if (cid === "102") {
              throw new DiscordError(
                403,
                "Missing Access",
                `/channels/${cid}/messages`
              );
            }
            const rows: Record<string, number[]> = {
              "101": [1000, 1001],
              "103": [3000],
            };
            return (rows[cid] ?? [])
              .filter(
                (id) =>
                  before === null ||
                  before === undefined ||
                  BigInt(id) < BigInt(String(before))
              )
              .sort((a, b) => b - a)
              .map((id) => ({
                id: String(id),
                channel_id: cid,
                timestamp: `2026-01-01T00:00:0${id % 10}.000Z`,
                author: { id: "u1", username: "member" },
                content: `msg-${id}`,
                attachments: [],
              }));
          },
        }) as unknown as DiscordClient
    );

    const { job, directory } = await makeJob({
      mode: "server",
      server: "g-bot",
      token: "bot-token-ok",
      is_bot: true,
      ranges: 1,
      workers: 1,
    });

    try {
      await internals(job).run();
      assert.equal(job.status, "partial");
      assert.equal(job.tokenDeath, false);
      const dict = job.asDict(true);
      assert.equal(dict.no_access_channels, 1);
      const statuses = Object.fromEntries(
        job.channels.map((c) => [c.id, c.status])
      );
      assert.equal(statuses["101"], "done");
      assert.equal(statuses["102"], "no_access");
      assert.equal(statuses["103"], "done");
      assert.match(job.error ?? "", /no bot access|403/i);

      const doc = JSON.parse(await readFile(job.outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      assert.deepEqual(
        doc.messages.map((m) => Number(m.id)),
        [1000, 1001, 3000]
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("corrupt or unsupported server-manifest.json emits a clear error message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dae-r5-manifest-"));
    try {
      const badJsonPath = join(dir, "bad.json");
      await writeFile(badJsonPath, "{not valid json", "utf8");
      await assert.rejects(
        () => loadServerManifest(badJsonPath),
        /Corrupt server-manifest\.json: invalid JSON/
      );

      const badVerPath = join(dir, "bad-ver.json");
      await writeFile(
        badVerPath,
        JSON.stringify({ version: 99, mode: "server", guildId: "g1", channels: [] }),
        "utf8"
      );
      await assert.rejects(
        () => loadServerManifest(badVerPath),
        /Unsupported server-manifest\.json version: expected 1, got 99/
      );

      // Also verify Job.run() fails cleanly with the corrupt manifest message
      const { job, directory } = await makeJob({
        mode: "server",
        server: "g1",
        token: "bot-token",
        is_bot: true,
      });
      try {
        await mkdir(job.workdir, { recursive: true });
        await writeFile(
          join(job.workdir, SERVER_MANIFEST_FILENAME),
          JSON.stringify({ version: 1, mode: "server", guildId: "g1", channels: "oops" }),
          "utf8"
        );
        await internals(job).run();
        assert.equal(job.status, "failed");
        assert.match(job.error ?? "", /Corrupt server-manifest\.json/);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
