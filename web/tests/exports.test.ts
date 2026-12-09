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
import { after, before, describe, test } from "node:test";
import {
  buildIndex,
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
  };
  channel_id?: string;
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
}

describe("queryCheckpoint", () => {
  let root = "";
  let runsDir = "";
  let exportsDir = "";
  let counter = 0;

  async function createCheckpointExport(
    name: string,
    messages: CheckpointFixtureMessage[]
  ): Promise<string> {
    counter += 1;
    const jobName = `cp-${counter}-${name}`;
    const jobDir = join(runsDir, jobName);
    await mkdir(jobDir, { recursive: true });
    const payload = {
      export_metadata: {
        mode: "server",
        guild: { id: "900", name: "Checkpoint Test Guild" },
        channels: [{ id: "c1", name: "general", status: "done" }],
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
        },
        content: m.content,
        attachments: m.attachments ?? [],
        reactions: m.reactions ?? [],
        edited_timestamp: null,
        message_reference: m.message_reference ?? null,
        referenced_message: null,
        embeds: [],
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
});
