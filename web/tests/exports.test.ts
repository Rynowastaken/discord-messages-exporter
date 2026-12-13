import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import {
  applyChannelNames,
  buildIndex,
  closeExportCaches,
  configureExportLibrary,
  ensureIndexed,
  finalizeImport,
  getExport,
  hideJobExport,
  prepareImport,
  queryFacets,
  queryMessage,
  queryMessages,
  queryCheckpoint,
  queryStats,
  refreshExport,
  refreshExports,
  removeImport,
} from "../exports.js";
import type { ExportSummary } from "../exports.js";

const SAMPLE = {
  export_metadata: {
    mode: "server",
    guild: { id: "100", name: "Test Guild" },
    channels: [
      { id: "201", name: "general", status: "done" },
      { id: "202", name: "random", status: "done" },
    ],
    target_user_id: null,
  },
  messages: [
    {
      id: "1001",
      channel_id: "201",
      timestamp: "2025-05-08T10:00:00+00:00",
      author: {
        id: "u1",
        username: "ryno",
        global_name: "Ryno",
        avatar: "abc123",
        avatar_url:
          "https://cdn.discordapp.com/avatars/u1/abc123.png?size=128",
      },
      content: "hello world",
      attachments: [],
      reactions: [],
      edited_timestamp: null,
      message_reference: null,
      referenced_message: null,
      embeds: [
        {
          type: "video",
          title: "A test video",
          description: "A description of the video.",
          url: "https://example.com/watch?v=1",
          provider: { name: "Example" },
          thumbnail: { url: "https://example.com/thumb.jpg" },
        },
      ],
      mentions: [
        {
          id: "u2",
          username: "botty",
          global_name: "Botty",
          avatar: "def456",
          avatar_url:
            "https://cdn.discordapp.com/avatars/u2/def456.png?size=128",
        },
      ],
      sticker_items: [],
      thread: null,
    },
    {
      id: "1002",
      channel_id: "201",
      timestamp: "2025-05-08T11:30:00+00:00",
      author: { id: "u2", username: "botty", bot: true },
      content: "second message with a picture",
      attachments: [
        {
          id: "a1",
          filename: "pic.png",
          content_type: "image/png",
          size: 10,
        },
      ],
      reactions: [{ emoji: { name: "ok" }, count: 3 }],
      edited_timestamp: "2025-05-08T11:31:00+00:00",
      message_reference: null,
      referenced_message: null,
      embeds: [],
      sticker_items: [{ id: "s1", name: "Wave", format_type: 1 }],
      thread: null,
    },
    {
      id: "1003",
      channel_id: "202",
      timestamp: "2025-05-09T09:15:00+00:00",
      author: { id: "u1", username: "ryno", global_name: "Ryno" },
      content: "another channel ```x```",
      attachments: [],
      reactions: [],
      edited_timestamp: null,
      message_reference: { message_id: "1001" },
      referenced_message: {
        id: "1001",
        author: { id: "u1", username: "ryno" },
        content: "hello world",
      },
      embeds: [],
      sticker_items: [],
      thread: null,
    },
    {
      id: "1004",
      channel_id: "202",
      timestamp: "2025-05-10T22:45:00+00:00",
      author: { id: "u3", username: "third" },
      content: "late night note",
      attachments: [
        {
          id: "a2",
          filename: "clip.mp4",
          content_type: "video/mp4",
          size: 42,
        },
      ],
      reactions: [],
      edited_timestamp: null,
      message_reference: null,
      referenced_message: null,
      embeds: [],
      sticker_items: [],
      thread: null,
    },
  ],
};

async function waitFor(
  check: () => boolean,
  timeoutMs = 5000
): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for the export index");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("export library", () => {
  let root = "";
  let runsDir = "";
  let exportsDir = "";

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "dae-library-"));
    runsDir = join(root, "runs");
    exportsDir = join(root, "exports");
    const jobDir = join(runsDir, "testjob");
    await mkdir(jobDir, { recursive: true });
    await writeFile(
      join(jobDir, "messages.json"),
      JSON.stringify(SAMPLE, null, 2),
      "utf8"
    );
    configureExportLibrary({ runsDir, exportsDir });
    const listed = await refreshExports();
    assert.equal(listed.length, 1);
  });

  after(async () => {
    configureExportLibrary({
      runsDir: join(root, "empty-runs"),
      exportsDir: join(root, "empty-exports"),
    });
    await rm(root, { recursive: true, force: true });
  });

  test("discovers and indexes a finished job export", async () => {
    const summary = getExport("job-testjob");
    assert.ok(summary);
    assert.equal(summary.kind, "job");
    assert.equal(summary.name, "Test Guild");
    assert.equal(summary.status, "unindexed");

    await ensureIndexed("job-testjob");
    await waitFor(() => getExport("job-testjob")?.status === "ready");
    const ready = getExport("job-testjob") as ExportSummary;
    assert.equal(ready.message_count, 4);
    assert.equal(ready.progress, 1);
  });

  test("pages, searches, and filters messages", async () => {
    const first = queryMessages("job-testjob", {}, 0, 2, "desc");
    assert.ok(first);
    assert.equal(first.total, 4);
    assert.equal(first.messages.length, 2);
    assert.equal(first.messages[0].id, "1004");
    assert.equal(first.has_more, true);

    const oldest = queryMessages(
      "job-testjob",
      {},
      0,
      1,
      "asc"
    );
    assert.ok(oldest);
    assert.equal(oldest.messages[0].embeds.length, 1);
    assert.equal(oldest.messages[0].embeds[0].title, "A test video");
    assert.equal(oldest.messages[0].embeds[0].provider, "Example");
    assert.equal(
      oldest.messages[0].embeds[0].thumbnail_url,
      "https://example.com/thumb.jpg"
    );
    assert.equal(oldest.messages[0].author_avatar_url, "https://cdn.discordapp.com/avatars/u1/abc123.png?size=128");
    assert.equal(oldest.messages[0].mentions[0]?.name, "Botty");
    assert.equal(
      oldest.messages[0].mentions[0]?.avatar_url,
      "https://cdn.discordapp.com/avatars/u2/def456.png?size=128"
    );

    const clockWindow = queryMessages(
      "job-testjob",
      { weekday: 4, hour: 10 },
      0,
      10,
      "asc"
    );
    assert.ok(clockWindow);
    assert.equal(clockWindow.total, 1);
    assert.equal(clockWindow.messages[0].id, "1001");

    const search = queryMessages(
      "job-testjob",
      { q: "hello" },
      0,
      100,
      "desc"
    );
    assert.ok(search);
    assert.equal(search.total, 1);
    assert.equal(search.messages[0].id, "1001");

    const prefix = queryMessages(
      "job-testjob",
      { q: "pict" },
      0,
      100,
      "desc"
    );
    assert.equal(prefix?.total, 1);

    const author = queryMessages(
      "job-testjob",
      { author: "u1" },
      0,
      100,
      "desc"
    );
    assert.equal(author?.total, 2);

    const channel = queryMessages(
      "job-testjob",
      { channel: "201" },
      0,
      100,
      "desc"
    );
    assert.equal(channel?.total, 2);

    const window = queryMessages(
      "job-testjob",
      { from: "2025-05-09T00:00:00Z" },
      0,
      100,
      "asc"
    );
    assert.equal(window?.total, 2);
    assert.equal(window?.messages[0].id, "1003");

    const code = queryMessages(
      "job-testjob",
      { content: "code" },
      0,
      100,
      "desc"
    );
    assert.equal(code?.total, 1);
    assert.equal(code?.messages[0].id, "1003");

    const images = queryMessages(
      "job-testjob",
      { content: "images" },
      0,
      100,
      "desc"
    );
    assert.equal(images?.total, 1);
    assert.equal(images?.messages[0].id, "1002");

    const videos = queryMessages(
      "job-testjob",
      { content: "videos" },
      0,
      100,
      "desc"
    );
    assert.equal(videos?.total, 2);
    assert.deepEqual(
      videos?.messages.map((message) => message.id).sort(),
      ["1001", "1004"]
    );

    const media = queryMessages(
      "job-testjob",
      { content: "media" },
      0,
      100,
      "desc"
    );
    assert.equal(media?.total, 3);

    const files = queryMessages(
      "job-testjob",
      { content: "files" },
      0,
      100,
      "desc"
    );
    assert.equal(files?.total, 0);

    const links = queryMessages(
      "job-testjob",
      { content: "links" },
      0,
      100,
      "desc"
    );
    assert.equal(links?.total, 1);
    assert.equal(links?.messages[0].id, "1001");

    const stickers = queryMessages(
      "job-testjob",
      { content: "stickers" },
      0,
      100,
      "desc"
    );
    assert.equal(stickers?.total, 1);
    assert.equal(stickers?.messages[0].id, "1002");
    assert.equal(stickers?.messages[0].stickers[0]?.name, "Wave");
    assert.equal(stickers?.messages[0].stickers[0]?.format_type, 1);

    const detail = queryMessage("job-testjob", "1002");
    assert.ok(detail);
    assert.equal(detail.id, "1002");
    assert.equal(
      (detail.attachments as Array<{ filename: string }>)[0].filename,
      "pic.png"
    );
  });

  test("returns facets and filter-aware stats", async () => {
    const facets = queryFacets("job-testjob");
    assert.ok(facets);
    assert.equal(facets.authors.length, 3);
    assert.equal(facets.channels.length, 2);
    assert.deepEqual(
      Object.fromEntries(facets.content.map((facet) => [facet.id, facet.count])),
      {
        text: 4,
        media: 3,
        images: 1,
        videos: 2,
        audio: 0,
        files: 0,
        code: 1,
        links: 1,
        stickers: 1,
      }
    );

    const stats = queryStats("job-testjob", {});
    assert.ok(stats);
    assert.equal(stats.total, 4);
    assert.equal(stats.authors, 3);
    assert.equal(stats.channels, 2);
    assert.equal(stats.active_days, 3);
    assert.equal(stats.attachments, 2);
    assert.equal(stats.reactions, 3);
    assert.equal(stats.replies, 1);
    assert.equal(stats.activity.length, 3);
    assert.equal(stats.clock.length, 4);
    assert.deepEqual(
      stats.attachment_types.map((row) => row.type).sort(),
      ["image/png", "video/mp4"]
    );
    assert.equal(stats.median_length, 23);
    assert.equal(stats.messages_per_active_day, 1.3);
    assert.equal(stats.night_share, 0);
    assert.equal(stats.reply_rate, 0.25);
    assert.equal(stats.edit_rate, 0.25);
    assert.equal(stats.attachment_rate, 0.5);
    assert.equal(stats.link_rate, 0);
    assert.equal(stats.longest_streak_days, 3);
    assert.equal(stats.busiest_day?.day, "2025-05-08");
    assert.equal(stats.busiest_day?.count, 2);
    assert.equal(stats.busiest_hour?.hour, 10);
    assert.equal(stats.longest_gap?.seconds, 135000);
    assert.equal(stats.longest_message?.id, "1002");
    assert.equal(stats.first_message?.id, "1001");
    assert.equal(stats.last_message?.id, "1004");
    assert.deepEqual(stats.top_reactions, [
      { emoji: "ok", emoji_id: null, count: 3 },
    ]);
    assert.deepEqual(stats.top_domains, []);
    assert.ok(stats.top_words.some((row) => row.word === "world"));
    assert.deepEqual(stats.length_buckets, [
      { label: "1-50", count: 4 },
      { label: "51-140", count: 0 },
      { label: "141-280", count: 0 },
      { label: "281-1000", count: 0 },
      { label: "1001+", count: 0 },
    ]);

    const filtered = queryStats("job-testjob", { q: "hello" });
    assert.ok(filtered);
    assert.equal(filtered.scope, "filtered");
    assert.equal(filtered.total, 1);

    const withAttachment = queryStats("job-testjob", { q: "picture" });
    assert.ok(withAttachment);
    assert.equal(withAttachment.total, 1);
    assert.equal(withAttachment.attachments, 1);
    assert.deepEqual(withAttachment.attachment_types, [
      { type: "image/png", count: 1 },
    ]);

    const imageStats = queryStats("job-testjob", { content: "images" });
    assert.ok(imageStats);
    assert.equal(imageStats.total, 1);
    assert.equal(imageStats.attachments, 1);
  });

  test("imports, indexes, and removes a loaded file", async () => {
    const target = await prepareImport("my archive.json");
    await writeFile(
      target.filePath,
      JSON.stringify(SAMPLE, null, 2),
      "utf8"
    );
    const imported = await finalizeImport(target);
    assert.ok(imported);
    assert.equal(imported.kind, "import");
    assert.equal(imported.name, "Test Guild");

    await ensureIndexed(imported.id);
    await waitFor(() => getExport(imported.id)?.status === "ready");
    assert.equal(getExport(imported.id)?.message_count, 4);
    assert.equal(queryStats(imported.id, {})?.total, 4);

    assert.equal(await removeImport(imported.id), true);
    assert.equal(getExport(imported.id), null);
  });

  test("rejects a malformed export", async () => {
    const badDir = join(runsDir, "badexport");
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, "messages.json"), "{ not json", "utf8");
    await refreshExports();
    await ensureIndexed("job-badexport");
    await waitFor(() => getExport("job-badexport")?.status === "failed");
    assert.match(
      getExport("job-badexport")?.error ?? "",
      /messages|end|JSON|expected/i
    );

    const direct = join(root, "direct-index.sqlite");
    await assert.rejects(
      buildIndex(join(badDir, "messages.json"), direct),
      /messages|JSON|end|expected/i
    );
    assert.equal(
      await readFile(join(badDir, "messages.json"), "utf8"),
      "{ not json"
    );
  });

  test("removes a job export from the library without deleting its files", async () => {
    assert.equal(await hideJobExport("job-testjob"), true);
    await refreshExports();
    assert.equal(getExport("job-testjob"), null);
    const hidden = JSON.parse(
      await readFile(join(runsDir, ".hidden-jobs.json"), "utf8")
    ) as string[];
    assert.ok(hidden.includes("job-testjob"));
    assert.ok(existsSync(join(runsDir, "testjob", "messages.json")));
  });
});

interface CheckpointFixtureMessage {
  id: string;
  timestamp: string;
  content: string;
  author: {
    id: string;
    username: string;
    global_name?: string | null;
    avatar_url?: string | null;
    bot?: boolean;
  };
  channel_id?: string;
  edited_timestamp?: string | null;
  message_reference?: { message_id?: string } | null;
  attachments?: Array<{
    id: string;
    filename: string;
    content_type?: string;
    url?: string;
  }>;
  reactions?: Array<{
    emoji: { id?: string | null; name: string };
    count: number;
  }>;
  sticker_items?: Array<{
    id: string;
    name?: string;
    format_type?: number;
  }>;
}

describe("queryCheckpoint", () => {
  let root = "";
  let runsDir = "";
  let exportsDir = "";
  let counter = 0;

  async function createCheckpointExport(
    name: string,
    messages: CheckpointFixtureMessage[],
    channels: Array<{ id: string; name: string; status: string }> = [
      { id: "c1", name: "general", status: "done" },
    ]
  ): Promise<string> {
    counter += 1;
    const jobName = `cp-${counter}-${name}`;
    const jobDir = join(runsDir, jobName);
    await mkdir(jobDir, { recursive: true });
    const payload = {
      export_metadata: {
        mode: "server",
        guild: { id: "900", name: "Checkpoint Test Guild" },
        channels,
        target_user_id: null,
      },
      messages: messages.map((m) => ({
        id: m.id,
        channel_id: m.channel_id ?? "c1",
        timestamp: m.timestamp,
        author: {
          id: m.author.id,
          username: m.author.username,
          global_name: m.author.global_name ?? null,
          avatar_url: m.author.avatar_url ?? null,
          bot: m.author.bot ?? false,
        },
        content: m.content,
        attachments: m.attachments ?? [],
        reactions: m.reactions ?? [],
        edited_timestamp: m.edited_timestamp ?? null,
        message_reference: m.message_reference ?? null,
        referenced_message: null,
        embeds: [],
        sticker_items: m.sticker_items ?? [],
        stickers: [],
      })),
    };
    await writeFile(
      join(jobDir, "messages.json"),
      JSON.stringify(payload, null, 2),
      "utf8"
    );
    await refreshExports();
    const id = `job-${jobName}`;
    await ensureIndexed(id);
    await waitFor(() => getExport(id)?.status === "ready");
    return id;
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "dae-checkpoint-"));
    runsDir = join(root, "runs");
    exportsDir = join(root, "exports");
    await mkdir(runsDir, { recursive: true });
    await mkdir(exportsDir, { recursive: true });
    configureExportLibrary({ runsDir, exportsDir });
  });

  after(async () => {
    configureExportLibrary({
      runsDir: join(root, "empty-runs"),
      exportsDir: join(root, "empty-exports"),
    });
    await rm(root, { recursive: true, force: true });
  });

  test("filters by year (including midnight +00:00), builds 12-month series, and keeps available_years unfiltered", async () => {
    const id = await createCheckpointExport("multi-year", [
      {
        id: "1",
        timestamp: "2025-11-15T14:00:00.000Z",
        content: "hello 2025",
        author: {
          id: "u1",
          username: "alice",
          global_name: "Alice",
          avatar_url: "https://cdn.discordapp.com/avatars/u1/a.png",
        },
      },
      {
        id: "2",
        timestamp: "2026-01-01T00:00:00+00:00",
        content: "happy new year right at midnight",
        author: {
          id: "u1",
          username: "alice",
          global_name: "Alice",
          avatar_url: "https://cdn.discordapp.com/avatars/u1/a.png",
        },
      },
      {
        id: "3",
        timestamp: "2026-06-10T15:30:00.000Z",
        content: "mid-year update",
        author: { id: "u2", username: "bob", global_name: "Bob" },
      },
    ]);

    const cp2026 = queryCheckpoint(id, { year: 2026 });
    assert.ok(cp2026);
    assert.equal(cp2026.year, 2026);
    assert.deepEqual(cp2026.available_years, [2026, 2025]);
    assert.equal(cp2026.stats.total, 2);
    assert.equal(cp2026.monthly_series.length, 12);
    assert.deepEqual(cp2026.monthly_series[0], { month: "2026-01", count: 1 });
    assert.deepEqual(cp2026.monthly_series[5], { month: "2026-06", count: 1 });
    assert.deepEqual(cp2026.monthly_series[11], { month: "2026-12", count: 0 });
    assert.equal(cp2026.highlights.first?.id, "2");
    assert.equal(cp2026.highlights.last?.id, "3");

    const cpAll = queryCheckpoint(id, {});
    assert.ok(cpAll);
    assert.equal(cpAll.year, null);
    assert.deepEqual(cpAll.monthly_series, [
      { month: "2025-11", count: 1 },
      { month: "2026-01", count: 1 },
      { month: "2026-06", count: 1 },
    ]);

    const cpEmpty = queryCheckpoint(id, { year: 2020 });
    assert.ok(cpEmpty);
    assert.equal(cpEmpty.stats.total, 0);
    assert.deepEqual(cpEmpty.available_years, [2026, 2025]);
    assert.deepEqual(cpEmpty.monthly_series, []);
    assert.equal(cpEmpty.archetype, null);
    assert.equal(cpEmpty.top_sidekick, null);
    assert.deepEqual(cpEmpty.highlights, {
      longest: null,
      first: null,
      last: null,
    });
  });

  test("computes duo in server scope and sidekick + author rank/share in author scope", async () => {
    const alice = {
      id: "u1",
      username: "alice",
      global_name: "Alice",
      avatar_url: "https://cdn.discordapp.com/avatars/u1/a.png",
    };
    const bob = {
      id: "u2",
      username: "bob",
      global_name: "Bob",
      avatar_url: "https://cdn.discordapp.com/avatars/u2/b.png",
    };
    const cara = { id: "u3", username: "cara", global_name: "Cara" };

    const id = await createCheckpointExport("replies", [
      { id: "10", timestamp: "2026-03-01T12:00:00Z", content: "hey bob", author: alice },
      {
        id: "11",
        timestamp: "2026-03-01T12:01:00Z",
        content: "hey alice",
        author: bob,
        message_reference: { message_id: "10" },
      },
      {
        id: "12",
        timestamp: "2026-03-01T12:02:00Z",
        content: "reply 1",
        author: alice,
        message_reference: { message_id: "11" },
      },
      {
        id: "13",
        timestamp: "2026-03-01T12:03:00Z",
        content: "reply 2",
        author: alice,
        message_reference: { message_id: "11" },
      },
      { id: "14", timestamp: "2026-03-01T12:04:00Z", content: "hello all", author: cara },
    ]);

    const serverCp = queryCheckpoint(id, { year: 2026 });
    assert.ok(serverCp);
    assert.equal(serverCp.focus_author, null);
    assert.equal(serverCp.author_share, null);
    assert.equal(serverCp.scope_total, 5);
    assert.equal(serverCp.top_authors_rich[0]?.id, "u1");
    assert.equal(
      serverCp.top_authors_rich[0]?.avatar_url,
      "https://cdn.discordapp.com/avatars/u1/a.png"
    );
    assert.ok(serverCp.top_sidekick);
    assert.equal(serverCp.top_sidekick.mode, "duo");
    assert.equal(serverCp.top_sidekick.primary.id, "u1");
    assert.equal(serverCp.top_sidekick.partner.id, "u2");
    assert.equal(serverCp.top_sidekick.sent, 2);
    assert.equal(serverCp.top_sidekick.received, 1);
    assert.equal(serverCp.top_sidekick.total, 3);

    const bobCp = queryCheckpoint(id, { year: 2026, author: "u2" });
    assert.ok(bobCp);
    assert.equal(bobCp.scope_total, 5);
    assert.equal(bobCp.stats.total, 1);
    assert.equal(bobCp.author_share, 1 / 5);
    assert.equal(bobCp.focus_author?.id, "u2");
    assert.equal(bobCp.focus_author?.rank, 2);
    assert.ok(bobCp.top_sidekick);
    assert.equal(bobCp.top_sidekick.mode, "sidekick");
    assert.equal(bobCp.top_sidekick.primary.id, "u2");
    assert.equal(bobCp.top_sidekick.partner.id, "u1");
    assert.equal(bobCp.top_sidekick.sent, 1);
    assert.equal(bobCp.top_sidekick.received, 2);
    assert.equal(bobCp.top_sidekick.total, 3);
  });

  test("handles attachment-only archives without inventing a longest text message", async () => {
    const id = await createCheckpointExport("media-only", [
      {
        id: "20",
        timestamp: "2026-04-01T14:00:00Z",
        content: "   ",
        author: { id: "u1", username: "alice" },
        attachments: [
          { id: "a1", filename: "photo.png", content_type: "image/png" },
        ],
      },
      {
        id: "21",
        timestamp: "2026-04-02T14:00:00Z",
        content: "",
        author: { id: "u1", username: "alice" },
        attachments: [
          { id: "a2", filename: "clip.mp4", content_type: "video/mp4" },
        ],
      },
    ]);

    const cp = queryCheckpoint(id, { year: 2026 });
    assert.ok(cp);
    assert.equal(cp.highlights.longest, null);
    assert.equal(cp.highlights.first?.id, "20");
    assert.equal(cp.highlights.last?.id, "21");
    assert.equal(cp.media_messages, 2);
    assert.equal(cp.media_rate, 1);
    assert.equal(cp.archetype?.id, "media-vault");
  });

  test("classifies all 8 archetypes deterministically and caches responses", async () => {
    const mkAuthor = (i: number) => ({ id: `u${i}`, username: `user${i}` });

    const nightId = await createCheckpointExport("arch-night", [
      { id: "1", timestamp: "2026-05-01T02:00:00Z", content: "```ts\nconst x = 1;\n```", author: mkAuthor(1) },
      { id: "2", timestamp: "2026-05-01T14:00:00Z", content: "day", author: mkAuthor(1) },
      { id: "3", timestamp: "2026-05-01T15:00:00Z", content: "day", author: mkAuthor(1) },
      { id: "4", timestamp: "2026-05-01T16:00:00Z", content: "day", author: mkAuthor(1) },
    ]);
    assert.equal(queryCheckpoint(nightId)?.archetype?.id, "night-owl");

    const codeId = await createCheckpointExport("arch-code", [
      { id: "1", timestamp: "2026-05-01T12:00:00Z", content: "```js\nconsole.log(1)\n```", author: mkAuthor(1) },
      { id: "2", timestamp: "2026-05-01T13:00:00Z", content: "plain", author: mkAuthor(1) },
    ]);
    assert.equal(queryCheckpoint(codeId)?.archetype?.id, "code-crafter");

    const linkId = await createCheckpointExport("arch-link", [
      { id: "1", timestamp: "2026-05-01T12:00:00Z", content: "check https://example.com/post", author: mkAuthor(1) },
      { id: "2", timestamp: "2026-05-01T13:00:00Z", content: "nice", author: mkAuthor(1) },
      { id: "3", timestamp: "2026-05-01T14:00:00Z", content: "cool", author: mkAuthor(1) },
      { id: "4", timestamp: "2026-05-01T15:00:00Z", content: "ok", author: mkAuthor(1) },
    ]);
    assert.equal(queryCheckpoint(linkId)?.archetype?.id, "link-curator");

    const replyId = await createCheckpointExport("arch-reply", [
      { id: "1", timestamp: "2026-05-01T12:00:00Z", content: "root", author: mkAuthor(1) },
      { id: "2", timestamp: "2026-05-01T12:01:00Z", content: "reply", author: mkAuthor(2), message_reference: { message_id: "1" } },
      { id: "3", timestamp: "2026-05-01T12:02:00Z", content: "other", author: mkAuthor(1) },
    ]);
    assert.equal(queryCheckpoint(replyId)?.archetype?.id, "thread-starter");

    const essayId = await createCheckpointExport("arch-essay", [
      { id: "1", timestamp: "2026-05-01T12:00:00Z", content: "a".repeat(250), author: mkAuthor(1) },
    ]);
    const essayCp = queryCheckpoint(essayId);
    assert.equal(essayCp?.archetype?.id, "essayist");
    assert.equal(essayCp?.highlights.longest?.length, 250);
    assert.equal(essayCp?.highlights.longest?.content.length, 220);

    const squareId = await createCheckpointExport(
      "arch-square",
      [1, 2, 3, 4, 5].map((n) => ({
        id: String(n),
        timestamp: `2026-05-01T1${n}:00:00Z`,
        content: "short message",
        author: mkAuthor(n),
      }))
    );
    assert.equal(queryCheckpoint(squareId)?.archetype?.id, "town-square");

    const steadyId = await createCheckpointExport("arch-steady", [
      { id: "1", timestamp: "2026-05-01T12:00:00Z", content: "hi", author: mkAuthor(1) },
      { id: "2", timestamp: "2026-05-02T12:00:00Z", content: "hello", author: mkAuthor(1) },
    ]);
    assert.equal(queryCheckpoint(steadyId)?.archetype?.id, "steady-signal");

    const cached1 = queryCheckpoint(steadyId, { year: 2026 });
    const cached2 = queryCheckpoint(steadyId, { year: 2026 });
    assert.ok(cached1);
    assert.strictEqual(cached1, cached2);
  });
test("Area 3 optimizations: pagination, FTS count, median accuracy, duplicate guards, and ensureIndexed cache invalidation", async () => {
    const alice = { id: "u1", username: "alice", global_name: "Alice" };
    const bob = { id: "u2", username: "bob", global_name: "Bob" };

    // Odd count (5 messages) with varied lengths: 1, 3, 7, 15, 31 -> exact median = 7
    const jobName = "opt-suite";
    const jobDir = join(runsDir, jobName);
    await mkdir(jobDir, { recursive: true });
    const sourceFile = join(jobDir, "messages.json");
    const payload = {
      export_metadata: {
        mode: "server",
        guild: { id: "901", name: "Opt Guild" },
        channels: [{ id: "c1", name: "general", status: "done" }],
      },
      messages: [
        {
          id: "m1",
          channel_id: "c1",
          timestamp: "2026-02-01T10:00:00Z",
          author: alice,
          content: "a",
          attachments: [
            { id: "dup-att", filename: "a.png", content_type: "image/png" },
            { id: "dup-att", filename: "a.png", content_type: "image/png" },
          ],
          reactions: [],
        },
        {
          id: "m2",
          channel_id: "c1",
          timestamp: "2026-02-01T10:01:00Z",
          author: bob,
          content: "foo",
          attachments: [],
          reactions: [{ emoji: { name: "🔥" }, count: 2 }],
        },
        // Duplicate message ID m2 should cleanly replace without breaking deferred unique indexes
        {
          id: "m2",
          channel_id: "c1",
          timestamp: "2026-02-01T10:01:00Z",
          author: bob,
          content: "bar",
          attachments: [],
          reactions: [{ emoji: { name: "👍" }, count: 4 }],
        },
        {
          id: "m3",
          channel_id: "c1",
          timestamp: "2026-02-01T10:02:00Z",
          author: alice,
          content: "hello 7",
          attachments: [],
          reactions: [],
        },
        {
          id: "m4",
          channel_id: "c1",
          timestamp: "2026-02-01T10:03:00Z",
          author: bob,
          content: "hello fifteen!!",
          attachments: [],
          reactions: [],
        },
        {
          id: "m5",
          channel_id: "c1",
          timestamp: "2026-02-01T10:04:00Z",
          author: alice,
          content: "hello thirty one characters now",
          attachments: [],
          reactions: [],
        },
      ],
    };
    await writeFile(sourceFile, JSON.stringify(payload, null, 2), "utf8");
    await refreshExports();
    const id = `job-${jobName}`;
    await ensureIndexed(id);
    await waitFor(() => getExport(id)?.status === "ready");
    assert.equal(getExport(id)?.message_count, 5);

    // Unfiltered pagination (uses record.message_count)
    const p1 = queryMessages(id, {}, 0, 2, "asc");
    assert.ok(p1);
    assert.equal(p1.total, 5);
    assert.equal(p1.has_more, true);
    assert.deepEqual(
      p1.messages.map((m) => m.id),
      ["m1", "m2"]
    );
    assert.deepEqual(p1.messages[1].reactions, [
      { emoji: "👍", emoji_id: null, count: 4 },
    ]);

    const p2 = queryMessages(id, {}, 2, 2, "asc");
    assert.ok(p2);
    assert.equal(p2.total, 5);
    assert.equal(p2.has_more, true);
    assert.deepEqual(
      p2.messages.map((m) => m.id),
      ["m3", "m4"]
    );

    // Sole FTS search with small limit (hits sole-FTS COUNT(*) + countCache)
    const ftsPage1 = queryMessages(id, { q: "hello" }, 0, 2, "asc");
    assert.ok(ftsPage1);
    assert.equal(ftsPage1.total, 3);
    assert.equal(ftsPage1.has_more, true);
    const ftsPage2 = queryMessages(id, { q: "hello" }, 2, 2, "asc");
    assert.ok(ftsPage2);
    assert.equal(ftsPage2.total, 3);
    assert.equal(ftsPage2.has_more, false);
    assert.equal(ftsPage2.messages[0]?.id, "m5");

    // Filtered query with offset=0 and rows.length < limit skips COUNT(*)
    const authorFiltered = queryMessages(id, { author: "u2" }, 0, 10, "asc");
    assert.ok(authorFiltered);
    assert.equal(authorFiltered.total, 2);
    assert.equal(authorFiltered.has_more, false);

    // >32 FTS tokens are safely capped without SQLite error
    const manyTokens = Array.from({ length: 40 }, () => "hello").join(" ");
    const cappedFts = queryMessages(id, { q: manyTokens }, 0, 10, "asc");
    assert.ok(cappedFts);
    assert.equal(cappedFts.total, 3);

    // Histogram median accuracy: odd (5 -> 7) and filtered even (2 -> lengths 3 and 15 -> index 1 = 15)
    const facets = queryFacets(id);
    assert.ok(facets);
    const statsAll = queryStats(id, {});
    assert.ok(statsAll);
    assert.equal(statsAll.median_length, 7);
    assert.equal(statsAll.top_authors[0]?.id, "u1");
    const statsBob = queryStats(id, { author: "u2" });
    assert.ok(statsBob);
    assert.equal(statsBob.median_length, 15);

    // ensureIndexed cache invalidation when source file changes on disk
    const beforeMod = getExport(id)?.modified_at;
    await new Promise((resolve) => setTimeout(resolve, 25));
    payload.messages.push({
      id: "m6",
      channel_id: "c1",
      timestamp: "2026-02-01T10:05:00Z",
      author: bob,
      content: "hello brand new sixth message!",
      attachments: [],
      reactions: [],
    });
    await writeFile(sourceFile, JSON.stringify(payload, null, 2), "utf8");
    await ensureIndexed(id);
    await waitFor(
      () =>
        getExport(id)?.status === "ready" &&
        getExport(id)?.message_count === 6
    );
    assert.notEqual(getExport(id)?.modified_at, beforeMod);
    assert.equal(queryStats(id, {})?.total, 6);
    assert.equal(queryMessages(id, { q: "hello" }, 0, 2, "asc")?.total, 4);
  });

  test("computes Checkpoint storytelling analytics: superlatives, dynamics, time_records, content_gems, social_extras, extras, and empty-year defaults", async () => {
    const alice = { id: "u1", username: "alice", global_name: "Alice" };
    const bob = { id: "u2", username: "bob", global_name: "Bob" };
    const cara = { id: "u3", username: "cara", global_name: "Cara" };
    const dave = { id: "u4", username: "dave", global_name: "Dave" };
    const bot = { id: "u_bot", username: "helperbot", global_name: "HelperBot", bot: true };

    const messages: CheckpointFixtureMessage[] = [
      // Saturday 2026-07-04 01:00 UTC — Alice night owl + question + caps + reaction magnet + distinctive word "espresso"
      {
        id: "101",
        channel_id: "c1",
        timestamp: "2026-07-04T01:00:00Z",
        author: alice,
        content: "HELLO EVERYONE WHO WANTS ESPRESSO?",
        reactions: [
          { emoji: { name: "☕" }, count: 8 },
          { emoji: { name: "🔥" }, count: 4 },
        ],
      },
      // Bob fast reply (20s) + ping-pong with Alice + lol laugh
      {
        id: "102",
        channel_id: "c1",
        timestamp: "2026-07-04T01:00:20Z",
        author: bob,
        content: "lol",
        message_reference: { message_id: "101" },
      },
      {
        id: "103",
        channel_id: "c1",
        timestamp: "2026-07-04T01:00:40Z",
        author: alice,
        content: "espresso time?",
        message_reference: { message_id: "102" },
      },
      {
        id: "104",
        channel_id: "c1",
        timestamp: "2026-07-04T01:00:55Z",
        author: bob,
        content: "lmao yes",
        message_reference: { message_id: "103" },
      },
      // Alice monologue (4 consecutive messages) + double texts + edited
      {
        id: "105",
        channel_id: "c1",
        timestamp: "2026-07-04T01:02:00Z",
        author: alice,
        content: "espresso beans are roasted fresh",
        edited_timestamp: "2026-07-04T01:02:05Z",
      },
      {
        id: "106",
        channel_id: "c1",
        timestamp: "2026-07-04T01:02:30Z",
        author: alice,
        content: "espresso grind size matters a lot",
      },
      {
        id: "107",
        channel_id: "c1",
        timestamp: "2026-07-04T01:03:00Z",
        author: alice,
        content: "espresso crema looks awesome?",
      },
      {
        id: "108",
        channel_id: "c1",
        timestamp: "2026-07-04T01:03:30Z",
        author: alice,
        content: "WAIT FOR ME PLEASE",
      },
      // Bot with extreme caps, reactions, and stickers — MUST be excluded from superlatives, dynamics, cliques
      {
        id: "109",
        channel_id: "c1",
        timestamp: "2026-07-04T01:04:00Z",
        author: bot,
        content: "SYSTEM ALERT BOT MESSAGE????",
        reactions: [{ emoji: { name: "🤖" }, count: 2 }],
        sticker_items: [{ id: "st1", name: "BotWave", format_type: 1 }],
      },
      {
        id: "110",
        channel_id: "c1",
        timestamp: "2026-07-04T01:04:10Z",
        author: bot,
        content: "ANOTHER BOT ALERT????",
        sticker_items: [{ id: "st2", name: "BotWave2", format_type: 1 }],
      },
      {
        id: "111",
        channel_id: "c1",
        timestamp: "2026-07-04T01:04:20Z",
        author: bot,
        content: "THIRD BOT ALERT????",
        sticker_items: [{ id: "st3", name: "BotWave3", format_type: 1 }],
      },
      // 8-hour silence revival on Saturday 2026-07-04 09:30 UTC by Cara (ghost-reviver)
      {
        id: "112",
        channel_id: "c1",
        timestamp: "2026-07-04T09:30:00Z",
        author: cara,
        content: "anyone awake after that long silence? check https://example.com/news",
        sticker_items: [{ id: "st4", name: "Hi", format_type: 1 }],
      },
      // Sunday 2026-07-05 — Bob one-word sniper & reply
      {
        id: "113",
        channel_id: "c1",
        timestamp: "2026-07-05T06:00:00Z",
        author: cara,
        content: "good morning crew, here is a very long thoughtful paragraph about our weekend plans and projects",
        attachments: [{ id: "att1", filename: "plan.png", content_type: "image/png" }],
      },
      {
        id: "114",
        channel_id: "c1",
        timestamp: "2026-07-05T06:00:15Z",
        author: bob,
        content: "yep",
        message_reference: { message_id: "113" },
      },
      {
        id: "115",
        channel_id: "c1",
        timestamp: "2026-07-05T06:01:00Z",
        author: cara,
        content: "another long early morning update with https://example.com/guide",
      },
      // Monday 2026-07-06 — 3-day streak (July 4, 5, 6), plus Cara one-sided crush on Alice (3 replies to Alice, 0 back)
      {
        id: "116",
        channel_id: "c2",
        timestamp: "2026-07-06T12:00:00Z",
        author: cara,
        content: "pinging alice 1",
        message_reference: { message_id: "101" },
      },
      {
        id: "117",
        channel_id: "c2",
        timestamp: "2026-07-06T12:01:00Z",
        author: cara,
        content: "pinging alice 2",
        message_reference: { message_id: "103" },
      },
      {
        id: "118",
        channel_id: "c2",
        timestamp: "2026-07-06T12:02:00Z",
        author: cara,
        content: "pinging alice 3",
        message_reference: { message_id: "105" },
      },
      // Dave only has 1 message (below min sample guard of 3) — must NOT win caps-shouter
      {
        id: "119",
        channel_id: "c2",
        timestamp: "2026-07-06T13:00:00Z",
        author: dave,
        content: "DRIVEBY ALL CAPS MESSAGE",
      },
    ];

    const id = await createCheckpointExport("storytelling", messages, [
      { id: "c1", name: "general", status: "done" },
      { id: "c2", name: "coffee-club", status: "done" },
    ]);

    const cp = queryCheckpoint(id, { year: 2026 });
    assert.ok(cp);

    // 1. Superlatives: bot excluded, drive-by Dave (< minSample) excluded
    assert.ok(cp.superlatives && cp.superlatives.length > 0);
    assert.equal(
      cp.superlatives.some((s) => s.winner.id === "u_bot"),
      false
    );
    assert.equal(
      cp.superlatives.some((s) => s.winner.id === "u4"),
      false
    );
    const capsWinner = cp.superlatives.find((s) => s.id === "caps-shouter");
    assert.equal(capsWinner?.winner.id, "u1");
    const ghostWinner = cp.superlatives.find((s) => s.id === "ghost-reviver");
    assert.equal(ghostWinner?.winner.id, "u3");
    const reactionWinner = cp.superlatives.find((s) => s.id === "reaction-magnet");
    assert.equal(reactionWinner?.winner.id, "u1");

    // 2. Dynamics
    assert.ok(cp.dynamics);
    assert.ok(cp.dynamics.conversation_starters.length > 0);
    assert.ok(cp.dynamics.conversation_closers.length > 0);
    assert.equal(
      cp.dynamics.conversation_starters.some((s) => s.author.id === "u_bot"),
      false
    );
    assert.equal(cp.dynamics.silence_breakers[0]?.author.id, "u3");
    assert.ok(cp.dynamics.silence_breakers[0].revivals >= 1);
    assert.ok(cp.dynamics.silence_breakers[0].longest_gap_sec >= 21600);
    assert.equal(cp.dynamics.longest_monologue?.author.id, "u1");
    assert.equal(cp.dynamics.longest_monologue?.streak_count, 4);
    assert.equal(cp.dynamics.longest_monologue?.channel_name, "general");
    assert.ok(cp.dynamics.ping_pong_pairs.length >= 1);
    assert.equal(cp.dynamics.ping_pong_pairs[0].exchanges, 4);
    assert.ok(cp.dynamics.fastest_responders.length >= 1);
    assert.equal(cp.dynamics.fastest_responders[0].author.id, "u2");
    assert.ok(cp.dynamics.avg_burst_length > 1);

    // 3. Time records
    assert.ok(cp.time_records);
    assert.equal(cp.time_records.midnight_to_5am_count, 11);
    assert.ok(cp.time_records.midnight_to_5am_share > 0.5);
    assert.equal(cp.time_records.weekend_persona, "weekend-warrior");
    assert.ok(cp.time_records.weekend_share > 0.7);
    assert.equal(cp.time_records.peak_single_hour?.hour_bucket, "2026-07-04 01:00");
    assert.equal(cp.time_records.peak_single_hour?.count, 11);
    assert.equal(cp.time_records.peak_single_hour?.top_channel, "general");
    assert.deepEqual(cp.time_records.longest_streak_range, {
      start: "2026-07-04",
      end: "2026-07-06",
      days: 3,
    });
    assert.ok(cp.time_records.peak_single_day_vs_avg >= 1);
    assert.ok(cp.time_records.active_day_coverage > 0);

    // 4. Content gems
    assert.ok(cp.content_gems);
    assert.equal(cp.content_gems.most_reacted?.id, "101");
    assert.equal(cp.content_gems.most_reacted?.reaction_count, 12);
    assert.equal(cp.content_gems.most_reacted?.top_reactions[0]?.emoji, "☕");
    assert.equal(cp.content_gems.laugh_signature?.style, "lol-lmao");
    assert.equal(cp.content_gems.laugh_signature?.count, 2);
    assert.ok(cp.content_gems.question_rate > 0);
    assert.ok(cp.content_gems.caps_rate > 0);
    assert.ok(cp.content_gems.one_word_rate > 0);
    assert.ok(cp.content_gems.double_text_rate > 0);

    // Author focus distinctive_words (Alice's signature word "espresso" has lift > 1)
    const aliceCp = queryCheckpoint(id, { year: 2026, author: "u1" });
    assert.ok(aliceCp?.content_gems);
    const espresso = aliceCp.content_gems.distinctive_words.find(
      (w) => w.word === "espresso"
    );
    assert.ok(espresso);
    assert.ok(espresso.lift > 1);

    // 5. Social extras
    assert.ok(cp.social_extras);
    assert.equal(cp.social_extras.inseparable_duos.length, 1);
    assert.equal(cp.social_extras.inseparable_duos[0].total, 3);
    assert.equal(cp.social_extras.one_sided_crushes.length, 1);
    assert.equal(cp.social_extras.one_sided_crushes[0].primary.id, "u3");
    assert.equal(cp.social_extras.one_sided_crushes[0].partner.id, "u1");
    assert.equal(cp.social_extras.one_sided_crushes[0].reciprocity, 0);
    assert.equal(cp.social_extras.channel_cliques.length, 2);
    assert.equal(
      cp.social_extras.channel_cliques[0].regulars.some((r) => r.id === "u_bot"),
      false
    );
    assert.ok(cp.social_extras.channel_cliques[0].concentration > 0.5);

    // 6. Extras (chronotype, chat_dna, cursed_hours, milestones)
    assert.ok(cp.extras);
    assert.equal(cp.extras.chronotype.hourly_24.length, 24);
    assert.equal(cp.extras.chronotype.id, "vampire-shift");
    assert.equal(cp.extras.cursed_hours.most_chaotic_minute_pace, 4);
    assert.match(cp.extras.cursed_hours.sleep_window, /^\d{2}:00–\d{2}:00$/);
    assert.ok(cp.extras.chat_dna.nocturnal > 0 && cp.extras.chat_dna.nocturnal <= 100);
    assert.equal(cp.extras.milestones.length, 1);
    assert.equal(cp.extras.milestones[0].threshold, 1);
    assert.equal(cp.extras.milestones[0].message.id, "101");

    // 7. Empty-year graceful handling
    const emptyCp = queryCheckpoint(id, { year: 2019 });
    assert.ok(emptyCp);
    assert.deepEqual(emptyCp.superlatives, []);
    assert.deepEqual(emptyCp.dynamics?.conversation_starters, []);
    assert.equal(emptyCp.dynamics?.longest_monologue, null);
    assert.equal(emptyCp.time_records?.peak_single_hour, null);
    assert.equal(emptyCp.time_records?.longest_streak_range, null);
    assert.equal(emptyCp.content_gems?.most_reacted, null);
    assert.equal(emptyCp.content_gems?.laugh_signature, null);
    assert.deepEqual(emptyCp.social_extras?.channel_cliques, []);
    assert.deepEqual(emptyCp.extras?.milestones, []);
    assert.equal(emptyCp.extras?.chronotype.hourly_24.length, 24);
    assert.deepEqual(emptyCp.narrative_arcs?.eras, []);
    assert.deepEqual(emptyCp.records_board?.records, []);
    assert.equal(emptyCp.language?.question_answer_latency, null);
    assert.equal(emptyCp.language?.code_switch.text_messages, 0);
    assert.equal(emptyCp.rituals?.weekly_ritual_hour, null);
    assert.deepEqual(emptyCp.calendar_heatmap?.days, []);
    assert.deepEqual(emptyCp.memory_gems, []);
    assert.equal(emptyCp.focus_deep_dive, null);
  });

  test("persists meta.facets_v1, handles duplicate IDs, lazy backfill, applyChannelNames invalidation, and refreshExport", async () => {
    const alice = { id: "u1", username: "alice", global_name: "Alice" };
    const bob = { id: "u2", username: "bob", global_name: "Bob" };

    // 1. Clean export: precomputed meta.facets_v1 persisted during buildIndex
    const cleanJob = "facets-clean";
    const cleanDir = join(runsDir, cleanJob);
    await mkdir(cleanDir, { recursive: true });
    await writeFile(
      join(cleanDir, "messages.json"),
      JSON.stringify({
        export_metadata: {
          mode: "server",
          guild: { id: "501", name: "Facets Guild" },
          channels: [{ id: "c1", name: "c1", status: "done" }],
        },
        messages: [
          {
            id: "f1",
            channel_id: "c1",
            timestamp: "2026-01-01T10:00:00Z",
            author: alice,
            content: "hello https://example.com",
            attachments: [{ id: "a1", content_type: "image/png" }],
            reactions: [],
          },
          {
            id: "f2",
            channel_id: "c1",
            timestamp: "2026-01-02T11:00:00Z",
            author: bob,
            content: "```ts\nconst x = 1;\n```",
            attachments: [],
            reactions: [],
          },
        ],
      }),
      "utf8"
    );

    // Refresh via refreshExport fallback (not yet in records)
    const cleanId = `job-${cleanJob}`;
    const discovered = await refreshExport(cleanId);
    assert.ok(discovered);
    assert.equal(discovered.id, cleanId);

    await ensureIndexed(cleanId);
    await waitFor(() => getExport(cleanId)?.status === "ready");

    const dbPath = join(cleanDir, "explorer.sqlite");
    const checkPersisted = (): string | null => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT value FROM meta WHERE key = 'facets_v1'")
          .get() as { value?: string } | undefined;
        return row?.value ?? null;
      } finally {
        db.close();
      }
    };

    const rawPersisted = checkPersisted();
    assert.ok(rawPersisted, "expected meta.facets_v1 to be persisted during buildIndex");

    // Cold read (after evicting in-memory caches) should return exact facets from meta.facets_v1
    closeExportCaches();
    const coldFacets = queryFacets(cleanId);
    assert.ok(coldFacets);
    assert.equal(coldFacets.authors.length, 2);
    assert.equal(coldFacets.authors[0]?.name, "alice");
    assert.equal(coldFacets.authors[1]?.name, "bob");
    assert.equal(coldFacets.channels[0]?.id, "c1");
    assert.equal(coldFacets.first_timestamp, "2026-01-01T10:00:00Z");
    assert.equal(coldFacets.last_timestamp, "2026-01-02T11:00:00Z");

    // Lazy backfill: delete meta.facets_v1, clear caches, queryFacets recomputes and writes it back
    closeExportCaches();
    const rwDb = new DatabaseSync(dbPath);
    rwDb.prepare("DELETE FROM meta WHERE key = 'facets_v1'").run();
    rwDb.close();
    assert.equal(checkPersisted(), null);

    const backfilled = queryFacets(cleanId);
    assert.ok(backfilled);
    assert.deepEqual(backfilled, coldFacets);
    assert.ok(checkPersisted(), "expected queryFacets to lazily backfill meta.facets_v1");

    // applyChannelNames invalidates meta.facets_v1 and subsequent queryFacets reflects updated name
    const changed = applyChannelNames(cleanId, { c1: "general-chat" });
    assert.equal(changed, 2);
    assert.equal(checkPersisted(), null, "applyChannelNames must delete stale meta.facets_v1");
    const updatedFacets = queryFacets(cleanId);
    assert.equal(updatedFacets?.channels[0]?.name, "general-chat");
    assert.ok(checkPersisted(), "queryFacets should re-backfill after applyChannelNames");

    // refreshExport on already-known ready export stays fast and returns summary
    const refreshed = await refreshExport(cleanId);
    assert.equal(refreshed?.status, "ready");
    assert.equal(refreshed?.id, cleanId);

    // 2. Duplicate-ID export: meta.facets_v1 must match exact deduplicated SQLite counts
    const dupJob = "facets-dup";
    const dupDir = join(runsDir, dupJob);
    await mkdir(dupDir, { recursive: true });
    await writeFile(
      join(dupDir, "messages.json"),
      JSON.stringify({
        export_metadata: {
          mode: "server",
          guild: { id: "502", name: "Dup Facets Guild" },
          channels: [{ id: "c1", name: "general", status: "done" }],
        },
        messages: [
          {
            id: "d1",
            channel_id: "c1",
            timestamp: "2026-02-01T10:00:00Z",
            author: alice,
            content: "first version",
            attachments: [],
            reactions: [],
          },
          {
            id: "d1",
            channel_id: "c1",
            timestamp: "2026-02-01T10:00:00Z",
            author: bob,
            content: "replaced version",
            attachments: [],
            reactions: [],
          },
        ],
      }),
      "utf8"
    );
    const dupId = `job-${dupJob}`;
    await refreshExport(dupId);
    await ensureIndexed(dupId);
    await waitFor(() => getExport(dupId)?.status === "ready");
    closeExportCaches();
    const dupFacets = queryFacets(dupId);
    assert.ok(dupFacets);
    assert.deepEqual(dupFacets.authors, [{ id: "u2", name: "bob", count: 1 }]);
  });

  test("computes Round 2 Checkpoint analytics and degrades gracefully on tiny exports", async () => {
    const alice = { id: "u1", username: "alice", global_name: "Alice" };
    const bob = { id: "u2", username: "bob", global_name: "Bob" };
    const cara = { id: "u3", username: "cara", global_name: "Cara" };
    const vet = { id: "u4", username: "veteran", global_name: "Veteran" };

    const pasta =
      "This is a legendary forty-plus character copypasta repeated verbatim across the server!";
    const messages: CheckpointFixtureMessage[] = [
      // 2024: Veteran active (6 msgs -> departs before 2026), Alice joins in 2024
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `v${i + 1}`,
        channel_id: "c1",
        timestamp: `2024-03-0${i + 1}T10:00:00Z`,
        author: vet,
        content: `veteran archive post ${i + 1}`,
      })),
      {
        id: "a2024",
        channel_id: "c1",
        timestamp: "2024-04-01T08:00:00Z",
        author: alice,
        content: "good morning from 2024",
      },
      // 2026-01: Alice returns after >60d absence (returning legend!), greetings, Q&A, code-switch, inside joke, copypasta
      {
        id: "r1",
        channel_id: "c1",
        timestamp: "2026-01-05T07:00:00Z",
        author: alice,
        content: "早安 everyone! back after so long",
        reactions: [{ emoji: { name: "🎉" }, count: 5 }],
      },
      {
        id: "r2",
        channel_id: "c1",
        timestamp: "2026-01-05T07:00:30Z",
        author: bob,
        content: "good morning! how are you?",
        message_reference: { message_id: "r1" },
      },
      {
        id: "r3",
        channel_id: "c1",
        timestamp: "2026-01-05T07:00:45Z",
        author: alice,
        content: "doing great! certified hood classic",
        message_reference: { message_id: "r2" },
      },
      {
        id: "r4",
        channel_id: "c1",
        timestamp: "2026-01-05T23:30:00Z",
        author: bob,
        content: "晚安 good night everyone",
      },
      // Inside joke repeated by 3 authors ("certified hood classic") + copypasta by 2 authors
      {
        id: "r5",
        channel_id: "c1",
        timestamp: "2026-01-06T08:00:00Z",
        author: bob,
        content: "certified hood classic",
      },
      {
        id: "r6",
        channel_id: "c1",
        timestamp: "2026-01-06T08:01:00Z",
        author: cara,
        content: "certified hood classic",
      },
      {
        id: "r7",
        channel_id: "c1",
        timestamp: "2026-01-06T08:02:00Z",
        author: alice,
        content: "certified hood classic",
      },
      {
        id: "r8",
        channel_id: "c1",
        timestamp: "2026-01-06T08:05:00Z",
        author: alice,
        content: pasta,
      },
      {
        id: "r9",
        channel_id: "c1",
        timestamp: "2026-01-06T08:06:00Z",
        author: bob,
        content: pasta,
      },
      // Multi-day streak for Alice (Jan 5, 6, 7) + CJK only + Latin only + mixed
      {
        id: "r10",
        channel_id: "c2",
        timestamp: "2026-01-07T09:00:00Z",
        author: alice,
        content: "今天天氣真好哈哈",
      },
      {
        id: "r11",
        channel_id: "c2",
        timestamp: "2026-02-10T14:00:00Z",
        author: bob,
        content: "anyone playing tonight?",
      },
      {
        id: "r12",
        channel_id: "c2",
        timestamp: "2026-02-10T14:00:25Z",
        author: cara,
        content: "count me in!",
        message_reference: { message_id: "r11" },
      },
      {
        id: "r13",
        channel_id: "c2",
        timestamp: "2026-03-15T18:00:00Z",
        author: cara,
        content: "hello from march in coffee club!",
      },
      {
        id: "r14",
        channel_id: "c2",
        timestamp: "2026-04-20T20:00:00Z",
        author: alice,
        content: "april espresso update with extra foam and crema for the whole team!",
      },
    ];

    const id = await createCheckpointExport("round2-story", messages, [
      { id: "c1", name: "general", status: "done" },
      { id: "c2", name: "coffee-club", status: "done" },
    ]);

    const cp2026 = queryCheckpoint(id, { year: 2026 });
    assert.ok(cp2026);

    // 1. Narrative arcs
    assert.ok(cp2026.narrative_arcs);
    assert.ok(cp2026.narrative_arcs.eras.length >= 1);
    assert.ok(cp2026.narrative_arcs.channel_lifecycle.length === 2);
    assert.ok(cp2026.narrative_arcs.cohorts.some((c) => c.year === 2024));
    assert.ok(cp2026.narrative_arcs.cohorts.some((c) => c.year === 2026));
    assert.equal(cp2026.narrative_arcs.newcomers_count, 2); // bob & cara joined in 2026
    assert.ok(
      cp2026.narrative_arcs.departed_veterans.some((v) => v.author.id === "u4")
    );
    assert.ok(
      cp2026.narrative_arcs.returning_legends.some(
        (l) => l.author.id === "u1" && l.absence_days >= 60 && l.comeback_message?.id === "r1"
      )
    );

    // 2. Records board
    assert.ok(cp2026.records_board);
    assert.ok(cp2026.records_board.records.length >= 5);
    assert.ok(cp2026.records_board.records_broken_count >= 1);

    // 3. Language
    assert.ok(cp2026.language);
    assert.ok(
      cp2026.language.inside_jokes.some(
        (j) => j.phrase.toLowerCase() === "certified hood classic" && j.distinct_authors >= 2
      )
    );
    assert.ok(
      cp2026.language.copypastas.some(
        (c) => c.count === 2 && c.distinct_authors === 2
      )
    );
    assert.ok(cp2026.language.question_answer_latency);
    assert.ok(cp2026.language.question_answer_latency.answered_questions >= 2);
    assert.ok(cp2026.language.sentiment_monthly.length >= 4);
    assert.ok(cp2026.language.code_switch.mixed_count >= 1);
    assert.ok(cp2026.language.code_switch.cjk_only_count >= 1);
    assert.ok(cp2026.language.code_switch.latin_only_count >= 1);
    assert.ok(cp2026.language.code_switch.code_switch_rate > 0);

    // 4. Rituals
    assert.ok(cp2026.rituals);
    assert.ok(cp2026.rituals.daily_greetings.morning_count >= 2);
    assert.ok(cp2026.rituals.daily_greetings.night_count >= 1);
    assert.ok(cp2026.rituals.daily_greetings.first_of_day_champion);
    assert.ok(cp2026.rituals.daily_greetings.last_of_day_champion);
    assert.ok(cp2026.rituals.weekly_ritual_hour);
    assert.ok(
      cp2026.rituals.author_streaks.some((s) => s.author.id === "u1" && s.days === 3)
    );
    assert.ok(cp2026.rituals.always_online.length >= 1);

    // 5. Calendar heatmap
    assert.ok(cp2026.calendar_heatmap);
    assert.equal(cp2026.calendar_heatmap.start_day, "2026-01-05");
    assert.equal(cp2026.calendar_heatmap.end_day, "2026-04-20");
    assert.ok(cp2026.calendar_heatmap.days.length >= 5);

    // 6. Memory gems (deduplicated)
    assert.ok(cp2026.memory_gems && cp2026.memory_gems.length >= 2);
    const gemIds = cp2026.memory_gems.map((g) => g.message.id);
    assert.equal(new Set(gemIds).size, gemIds.length);
    assert.equal(cp2026.focus_deep_dive, null);

    // 7. Focus-author deep dive
    const aliceFocus = queryCheckpoint(id, { year: 2026, author: "u1" });
    assert.ok(aliceFocus?.focus_deep_dive);
    assert.equal(aliceFocus.focus_deep_dive.author.id, "u1");
    assert.ok(aliceFocus.focus_deep_dive.percentiles);
    assert.ok(aliceFocus.focus_deep_dive.percentiles.eligible_authors >= 2);
    assert.equal(aliceFocus.focus_deep_dive.hourly_24.length, 24);
    assert.ok(aliceFocus.focus_deep_dive.signature_hours.length >= 1);
    assert.ok(aliceFocus.focus_deep_dive.top_partners.length >= 1);
    assert.equal(aliceFocus.focus_deep_dive.personal_records.most_reacted?.id, "r1");

    // 8. Tiny 1-message export graceful degradation
    const tinyId = await createCheckpointExport("round2-tiny", [
      {
        id: "t1",
        channel_id: "c1",
        timestamp: "2026-06-01T12:00:00Z",
        author: alice,
        content: "solo message",
      },
    ]);
    const tinyCp = queryCheckpoint(tinyId);
    assert.ok(tinyCp);
    assert.equal(tinyCp.narrative_arcs?.eras.length, 1);
    assert.equal(tinyCp.narrative_arcs?.channel_lifecycle[0]?.status, "single-month");
    assert.equal(tinyCp.language?.question_answer_latency, null);
    assert.deepEqual(tinyCp.language?.inside_jokes, []);
    assert.deepEqual(tinyCp.language?.copypastas, []);
    assert.equal(tinyCp.calendar_heatmap?.total_days, 1);
    assert.equal(tinyCp.focus_deep_dive, null);
  });
});

