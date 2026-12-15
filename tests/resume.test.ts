/**
 * Offline mocked tests for resumable crawls across token death (HTTP 401/403),
 * per-range checkpoints, manifest versioning/validation, and corruption recovery.
 *
 * Strictly offline: mocks globalThis.fetch with synthetic messages and dummy tokens.
 */
import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DiscordClient } from "../src/api.js";
import { AssemblyError } from "../src/assemble.js";
import {
  CHECKPOINT_VERSION,
  CheckpointError,
  parseAndValidateManifest,
  type CrawlManifest,
  type RangeCheckpoint,
} from "../src/checkpoint.js";
import { Crawler, type CrawlConfig } from "../src/crawl.js";

async function tempDir(prefix = "dme-resume-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

interface SyntheticMessage {
  id: string;
  channel_id: string;
  timestamp: string;
  author: { id: string; username: string };
  content: string;
  attachments: [];
}

function makeMessages(
  startId: number,
  endIdExclusive: number,
  channelId = "ch-1",
  authorForId: (id: number) => string = () => "author-1"
): SyntheticMessage[] {
  const out: SyntheticMessage[] = [];
  // Discord returns newest-first (descending id).
  for (let id = endIdExclusive - 1; id >= startId; id -= 1) {
    const author = authorForId(id);
    out.push({
      id: String(id),
      channel_id: channelId,
      timestamp: `2026-01-01T00:00:${String(id % 60).padStart(2, "0")}+00:00`,
      author: { id: author, username: author },
      content: `msg-${id}`,
      attachments: [],
    });
  }
  return out;
}

function sliceBefore(
  messagesDesc: SyntheticMessage[],
  beforeParam: string | null,
  limitParam: string | null
): SyntheticMessage[] {
  const limit = limitParam ? Number(limitParam) : 100;
  const before = beforeParam ? BigInt(beforeParam) : null;
  const filtered =
    before === null
      ? messagesDesc
      : messagesDesc.filter((m) => BigInt(m.id) < before);
  return filtered.slice(0, limit);
}

function fastClient(token: string, isBot = false): DiscordClient {
  return new DiscordClient(token, {
    isBot,
    rate: 500,
    initialRate: 500,
    maxConcurrency: 8,
    initialConcurrency: 4,
    jitterFraction: 0,
  });
}

describe("resume across token death (HTTP 401/403)", () => {
  test("mid-range HTTP 401 saves partial checkpoint and resumes with Bot token without re-fetching or duplicating", async () => {
    const workdir = await tempDir();
    const outPath = join(workdir, "out.json");
    const originalFetch = globalThis.fetch;

    // 350 messages in [1000, 1350) -> 4 pages (100, 100, 100, 50).
    // Less than PAGE_FLUSH_BATCH_SIZE (1000), so without mid-range checkpointing
    // all fetched hits would be lost on 401.
    const allMessages = makeMessages(1000, 1350, "ch-401");
    const run1Cursors: Array<string | null> = [];
    const run2Cursors: Array<string | null> = [];
    const run2AuthHeaders: string[] = [];

    try {
      // Run 1: user token dies with HTTP 401 on the 3rd request.
      let run1Calls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        run1Calls += 1;
        const url = new URL(String(input));
        run1Cursors.push(url.searchParams.get("before"));
        if (run1Calls === 3) {
          return new Response(
            JSON.stringify({ message: "401: Unauthorized", code: 0 }),
            {
              status: 401,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const config: CrawlConfig = {
        channelId: "ch-401",
        authorId: null,
        loId: 1000n,
        hiId: 1350n,
        workdir,
        outPath,
        ranges: 1,
        workers: 1,
      };

      const report1 = await new Crawler(
        config,
        fastClient("dummy-expired-user-token", false),
        { progressInterval: 0.05 }
      ).run();

      assert.ok(report1.tokenDeath, "expected report1.tokenDeath to be set");
      assert.equal(report1.tokenDeath.status, 401);
      assert.equal(report1.tokenDeath.resumable, true);
      assert.equal(report1.tokenDeath.checkpointPath, join(workdir, "crawl.json"));
      assert.deepEqual(report1.stats.tokenDeath, report1.tokenDeath);
      assert.equal(report1.assembly, undefined);
      assert.equal(report1.stats.rangesDone, 0);

      // Verify manifest persisted token_expired status.
      const manifestAfterDeath = JSON.parse(
        await readFile(join(workdir, "crawl.json"), "utf8")
      ) as CrawlManifest;
      assert.equal(manifestAfterDeath.version, CHECKPOINT_VERSION);
      assert.equal(manifestAfterDeath.status, "token_expired");
      assert.equal(manifestAfterDeath.interruptedHttpStatus, 401);
      assert.equal(manifestAfterDeath.rangesCompleted, 0);

      // Verify per-range checkpoint and flushed page exist.
      const cp = JSON.parse(
        await readFile(join(workdir, "checkpoints", "r0000.json"), "utf8")
      ) as RangeCheckpoint;
      assert.equal(cp.version, CHECKPOINT_VERSION);
      assert.equal(cp.index, 0);
      assert.equal(cp.pagesFetched, 2);
      assert.equal(cp.pagesWritten, 1);
      assert.equal(cp.matched, 200);
      assert.equal(cp.nextBefore, "1150");
      assert.ok(await exists(join(workdir, "pages", "r0000_0001.json")));

      // Run 2: resume with a brand-new Bot-token DiscordClient.
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit
      ) => {
        const url = new URL(String(input));
        run2Cursors.push(url.searchParams.get("before"));
        const headers = new Headers(init?.headers);
        run2AuthHeaders.push(headers.get("Authorization") ?? "");
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report2 = await new Crawler(
        config,
        fastClient("dummy-new-bot-token", true),
        { progressInterval: 0.05 }
      ).run();

      assert.equal(report2.stats.errors.length, 0);
      assert.equal(report2.tokenDeath, undefined);
      assert.equal(report2.stats.rangesDone, 1);
      assert.equal(report2.stats.pagesSeeded, 2);
      assert.equal(report2.stats.pages, 4);
      assert.ok(report2.assembly);
      assert.equal(report2.assembly.total, 350);
      assert.equal(report2.assembly.duplicateIds, 0);

      // Run 2 must use Bot auth header and resume from 1150 (never re-fetch 1350 or 1250).
      assert.deepEqual(run1Cursors, ["1350", "1250", "1150"]);
      assert.deepEqual(run2Cursors, ["1150", "1050"]);
      assert.ok(
        run2AuthHeaders.every((h) => h === "Bot dummy-new-bot-token"),
        `expected Bot auth header, got ${JSON.stringify(run2AuthHeaders)}`
      );

      // Verify final assembled JSON has exact 350 messages in strict chronological order.
      const doc = JSON.parse(await readFile(outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      assert.equal(doc.messages.length, 350);
      for (let i = 0; i < 350; i += 1) {
        assert.equal(doc.messages[i].id, String(1000 + i));
      }

      // Checkpoint file removed upon completion; manifest marked completed.
      assert.equal(
        await exists(join(workdir, "checkpoints", "r0000.json")),
        false
      );
      const manifestFinal = JSON.parse(
        await readFile(join(workdir, "crawl.json"), "utf8")
      ) as CrawlManifest;
      assert.equal(manifestFinal.status, "completed");
      assert.equal(manifestFinal.rangesCompleted, 1);
      assert.equal(manifestFinal.interruptedHttpStatus, null);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("multi-range HTTP 401 across parallel workers resumes cleanly with zero duplicates or re-fetched pages", async () => {
    const workdir = await tempDir();
    const outPath = join(workdir, "out.json");
    const originalFetch = globalThis.fetch;

    // 4 ranges over [1000, 2000) -> each range covers 250 messages (3 pages: 100, 100, 50).
    // Total minimal pages across all 4 ranges = 12.
    const allMessages = makeMessages(1000, 2000, "ch-multi");
    const fetchedSuccessfullyRun1 = new Set<string>();
    const fetchedRun2: string[] = [];

    try {
      let run1Calls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        run1Calls += 1;
        const url = new URL(String(input));
        const before = url.searchParams.get("before") ?? "";
        // Let first 5 calls succeed, then kill the token with 401 for all subsequent calls.
        if (run1Calls > 5) {
          return new Response(
            JSON.stringify({ message: "401: Unauthorized", code: 0 }),
            {
              status: 401,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
        fetchedSuccessfullyRun1.add(before);
        const page = sliceBefore(
          allMessages,
          before,
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report1 = await new Crawler(
        {
          channelId: "ch-multi",
          authorId: null,
          loId: 1000n,
          hiId: 2000n,
          workdir,
          outPath,
          ranges: 4,
          workers: 4,
        },
        fastClient("dummy-user-token-dead", false),
        { progressInterval: 0.05 }
      ).run();

      assert.ok(report1.tokenDeath);
      assert.equal(report1.tokenDeath.status, 401);
      assert.equal(fetchedSuccessfullyRun1.size, 5);

      // Resume with a new Bot token AND a newer hiId (2500n) — original 2000n partition must be preserved.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const before = url.searchParams.get("before") ?? "";
        fetchedRun2.push(before);
        const page = sliceBefore(
          allMessages,
          before,
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report2 = await new Crawler(
        {
          channelId: "ch-multi",
          authorId: null,
          loId: 1000n,
          hiId: 2500n,
          workdir,
          outPath,
          ranges: 4,
          workers: 4,
        },
        fastClient("dummy-bot-token-alive", true),
        { progressInterval: 0.05 }
      ).run();

      assert.equal(report2.stats.errors.length, 0);
      assert.equal(report2.stats.rangesDone, 4);
      assert.equal(report2.stats.pagesSeeded, 5);
      assert.equal(report2.stats.pages, 12);
      assert.ok(report2.assembly);
      assert.equal(report2.assembly.total, 1000);
      assert.equal(report2.assembly.duplicateIds, 0);

      // None of the 5 cursors completed in Run 1 should be re-fetched in Run 2.
      for (const cursor of fetchedRun2) {
        assert.equal(
          fetchedSuccessfullyRun1.has(cursor),
          false,
          `cursor ${cursor} was re-fetched on resume`
        );
      }
      assert.equal(fetchedRun2.length, 7);

      const doc = JSON.parse(await readFile(outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      assert.equal(doc.messages.length, 1000);
      for (let i = 0; i < 1000; i += 1) {
        assert.equal(doc.messages[i].id, String(1000 + i));
      }

      // Checkpoints directory should have no leftover checkpoint files.
      const remainingCps = await readdir(join(workdir, "checkpoints"));
      assert.deepEqual(remainingCps, []);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("mid-crawl HTTP 403 Discord JSON error checkpoints and resumes cleanly with permitted Bot token", async () => {
    const workdir = await tempDir();
    const outPath = join(workdir, "out.jsonl");
    const originalFetch = globalThis.fetch;

    // 260 messages in [500, 760) with lineOutput: true (JSONL assembly path).
    const allMessages = makeMessages(500, 760, "ch-403");
    const run2Cursors: Array<string | null> = [];

    try {
      let run1Calls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        run1Calls += 1;
        const url = new URL(String(input));
        if (run1Calls === 2) {
          return new Response(
            JSON.stringify({ message: "Missing Access", code: 50001 }),
            {
              status: 403,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const config: CrawlConfig = {
        channelId: "ch-403",
        authorId: null,
        loId: 500n,
        hiId: 760n,
        workdir,
        outPath,
        ranges: 1,
        workers: 1,
        lineOutput: true,
      };

      const report1 = await new Crawler(
        config,
        fastClient("dummy-restricted-token", false),
        { progressInterval: 0.05 }
      ).run();

      assert.ok(report1.tokenDeath);
      assert.equal(report1.tokenDeath.status, 403);
      assert.equal(report1.tokenDeath.code, 50001);
      assert.equal(report1.tokenDeath.resumable, true);

      const manifestAfter403 = JSON.parse(
        await readFile(join(workdir, "crawl.json"), "utf8")
      ) as CrawlManifest;
      assert.equal(manifestAfter403.status, "token_expired");
      assert.equal(manifestAfter403.interruptedHttpStatus, 403);

      // Resume with permitted Bot token.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        run2Cursors.push(url.searchParams.get("before"));
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report2 = await new Crawler(
        config,
        fastClient("dummy-bot-with-access", true),
        { progressInterval: 0.05 }
      ).run();

      assert.equal(report2.stats.errors.length, 0);
      assert.equal(report2.tokenDeath, undefined);
      assert.equal(report2.stats.pagesSeeded, 1);
      assert.equal(report2.stats.pages, 3);
      assert.deepEqual(run2Cursors, ["660", "560"]);
      assert.ok(report2.assembly);
      assert.equal(report2.assembly.total, 260);

      const lines = (await readFile(outPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { id: string });
      assert.equal(lines.length, 260);
      for (let i = 0; i < 260; i += 1) {
        assert.equal(lines[i].id, String(500 + i));
      }
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workdir, { recursive: true, force: true });
    }
  });
});

describe("checkpoint manifest validation & corruption recovery", () => {
  test("v1 manifest backward compatibility: seamlessly upgrades to v2 and resumes", async () => {
    const workdir = await tempDir();
    const outPath = join(workdir, "out.json");
    const originalFetch = globalThis.fetch;

    // 2 ranges over [1000, 1200): range 0 is [1000, 1100), range 1 is [1100, 1200).
    // Seed range 0 as completed with a legacy v1 crawl.json.
    const allMessages = makeMessages(1000, 1200, "ch-v1");
    const range0Messages = allMessages.filter((m) => BigInt(m.id) < 1100n);
    const fetchedCursors: Array<string | null> = [];

    try {
      await mkdir(join(workdir, "pages"), { recursive: true });
      await mkdir(join(workdir, "done"), { recursive: true });
      await writeFile(
        join(workdir, "crawl.json"),
        JSON.stringify({
          version: 1,
          channelId: "ch-v1",
          authorId: null,
          loId: "1000",
          hiId: "1200",
          ranges: 2,
          mode: "author",
          lineOutput: false,
          includeAttachments: true,
        }),
        "utf8"
      );
      await writeFile(
        join(workdir, "pages", "r0000_0001.json"),
        JSON.stringify(range0Messages),
        "utf8"
      );
      await writeFile(
        join(workdir, "done", "0000.done"),
        JSON.stringify({
          index: 0,
          lo: "1000",
          hi: "1100",
          pages: 1,
          scanned: 100,
          matched: 100,
        }),
        "utf8"
      );

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        fetchedCursors.push(url.searchParams.get("before"));
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report = await new Crawler(
        {
          channelId: "ch-v1",
          authorId: null,
          loId: 1000n,
          hiId: 1200n,
          workdir,
          outPath,
          ranges: 2,
          workers: 2,
        },
        fastClient("dummy-bot-token", true),
        { progressInterval: 0.05 }
      ).run();

      assert.equal(report.stats.errors.length, 0);
      assert.equal(report.stats.rangesDone, 2);
      assert.equal(report.stats.pagesSeeded, 1);
      // Only range 1 (before=1200) should have been fetched.
      assert.deepEqual(fetchedCursors, ["1200"]);
      assert.ok(report.assembly);
      assert.equal(report.assembly.total, 200);

      // Manifest is now upgraded to v2 with status: completed.
      const upgraded = JSON.parse(
        await readFile(join(workdir, "crawl.json"), "utf8")
      ) as CrawlManifest;
      assert.equal(upgraded.version, CHECKPOINT_VERSION);
      assert.equal(upgraded.status, "completed");
      assert.equal(upgraded.rangesCompleted, 2);

      // Verify v2 round-trip through parseAndValidateManifest.
      const roundTripped = parseAndValidateManifest(
        JSON.stringify(upgraded),
        join(workdir, "crawl.json")
      );
      assert.equal(roundTripped.sourceVersion, 2);
      assert.equal(roundTripped.manifest.channelId, "ch-v1");
      assert.equal(roundTripped.manifest.status, "completed");
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("corrupt crawl.json raises CheckpointError (instanceof AssemblyError) with clear path & recovery guidance", async () => {
    const workdir = await tempDir();
    try {
      const manifestPath = join(workdir, "crawl.json");
      await writeFile(manifestPath, "{not valid json!!!", "utf8");

      await assert.rejects(
        new Crawler(
          {
            channelId: "ch-corrupt",
            authorId: null,
            loId: 1000n,
            hiId: 1100n,
            workdir,
            outPath: join(workdir, "out.json"),
            ranges: 1,
            workers: 1,
          },
          fastClient("dummy-token", true)
        ).run(),
        (err: unknown) => {
          assert.ok(err instanceof CheckpointError);
          assert.ok(err instanceof AssemblyError);
          assert.equal(err.code, "CORRUPT_JSON");
          assert.ok(err.message.includes(manifestPath));
          assert.match(err.message, /invalid JSON/i);
          assert.match(err.message, /delete it to start over/i);
          return true;
        }
      );
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("unsupported future manifest version (99) raises CheckpointError with found vs supported versions", async () => {
    const workdir = await tempDir();
    try {
      await writeFile(
        join(workdir, "crawl.json"),
        JSON.stringify({
          version: 99,
          channelId: "ch-future",
          authorId: null,
          loId: "1000",
          hiId: "1100",
          ranges: 1,
          mode: "author",
          lineOutput: false,
          includeAttachments: true,
        }),
        "utf8"
      );

      await assert.rejects(
        new Crawler(
          {
            channelId: "ch-future",
            authorId: null,
            loId: 1000n,
            hiId: 1100n,
            workdir,
            outPath: join(workdir, "out.json"),
            ranges: 1,
            workers: 1,
          },
          fastClient("dummy-token", true)
        ).run(),
        (err: unknown) => {
          assert.ok(err instanceof CheckpointError);
          assert.ok(err instanceof AssemblyError);
          assert.equal(err.code, "UNSUPPORTED_VERSION");
          assert.match(err.message, /99/);
          assert.match(err.message, /1, 2/);
          return true;
        }
      );
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });

  test("corrupt per-range checkpoint and orphan pages safely recover by re-crawling that range without duplicates or loss", async () => {
    const workdir = await tempDir();
    const outPath = join(workdir, "out.json");
    const originalFetch = globalThis.fetch;

    // 2 ranges over [1000, 1300): range 0 is [1000, 1150), range 1 is [1150, 1300).
    const allMessages = makeMessages(1000, 1300, "ch-recover");

    try {
      await mkdir(join(workdir, "pages"), { recursive: true });
      await mkdir(join(workdir, "done"), { recursive: true });
      await mkdir(join(workdir, "checkpoints"), { recursive: true });

      await writeFile(
        join(workdir, "crawl.json"),
        JSON.stringify({
          version: 2,
          channelId: "ch-recover",
          authorId: null,
          loId: "1000",
          hiId: "1300",
          ranges: 2,
          mode: "author",
          lineOutput: false,
          includeAttachments: true,
          status: "token_expired",
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );

      // Range 0: CORRUPT checkpoint JSON + stale partial page that must be cleaned.
      await writeFile(
        join(workdir, "checkpoints", "r0000.json"),
        "{corrupt json",
        "utf8"
      );
      await writeFile(
        join(workdir, "pages", "r0000_0001.json"),
        JSON.stringify(
          allMessages.filter((m) => BigInt(m.id) >= 1050n && BigInt(m.id) < 1150n)
        ),
        "utf8"
      );

      // Range 1: VALID checkpoint with pagesWritten=1, PLUS an orphan r0001_0002.json
      // (simulating a crash between flushPage and writeRangeCheckpoint).
      const range1Page1 = allMessages.filter(
        (m) => BigInt(m.id) >= 1200n && BigInt(m.id) < 1300n
      );
      await writeFile(
        join(workdir, "pages", "r0001_0001.json"),
        JSON.stringify(range1Page1),
        "utf8"
      );
      await writeFile(
        join(workdir, "pages", "r0001_0002.json"),
        JSON.stringify([{ id: "999999", content: "orphan" }]),
        "utf8"
      );
      await writeFile(
        join(workdir, "checkpoints", "r0001.json"),
        JSON.stringify({
          version: 2,
          index: 1,
          lo: "1150",
          hi: "1300",
          nextBefore: "1200",
          pagesFetched: 1,
          pagesWritten: 1,
          scanned: 100,
          matched: 100,
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );

      const fetchedCursors: Array<string | null> = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        fetchedCursors.push(url.searchParams.get("before"));
        const page = sliceBefore(
          allMessages,
          url.searchParams.get("before"),
          url.searchParams.get("limit")
        );
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof globalThis.fetch;

      const report = await new Crawler(
        {
          channelId: "ch-recover",
          authorId: null,
          loId: 1000n,
          hiId: 1300n,
          workdir,
          outPath,
          ranges: 2,
          workers: 1,
        },
        fastClient("dummy-bot-token", true),
        { progressInterval: 0.05 }
      ).run();

      assert.equal(report.stats.errors.length, 0);
      assert.equal(report.stats.rangesDone, 2);
      assert.ok(
        report.checkpointWarnings && report.checkpointWarnings.length === 1,
        `expected 1 checkpoint warning, got ${JSON.stringify(report.checkpointWarnings)}`
      );
      assert.match(report.checkpointWarnings[0], /range 0/i);

      // Range 0 re-crawled from scratch (1150, 1050); Range 1 resumed from checkpoint (1200).
      assert.deepEqual(fetchedCursors, ["1150", "1050", "1200"]);

      assert.ok(report.assembly);
      assert.equal(report.assembly.total, 300);
      assert.equal(report.assembly.duplicateIds, 0);

      const doc = JSON.parse(await readFile(outPath, "utf8")) as {
        messages: Array<{ id: string }>;
      };
      assert.equal(doc.messages.length, 300);
      for (let i = 0; i < 300; i += 1) {
        assert.equal(doc.messages[i].id, String(1000 + i));
      }
    } finally {
      globalThis.fetch = originalFetch;
      await rm(workdir, { recursive: true, force: true });
    }
  });
});
