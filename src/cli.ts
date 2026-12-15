#!/usr/bin/env node
/**
 * Command line interface.
 *
 * ``export`` crawls a channel (optionally filtered to one author) using a
 * Bot Token (recommended) or a User Token. ``info`` reports where an author's
 * messages sit via Discord's user-only search endpoint.
 */
import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RATE, DEFAULT_WORKERS, DiscordClient, DiscordError } from "./api.js";
import {
  Crawler,
  type CrawlConfig,
  type CrawlStats,
  discoverAuthor,
} from "./crawl.js";
import { downloadExportAttachments } from "./attachments.js";
import {
  BOT_SETUP_DOC_PATH,
  BOT_TOKEN_ENV,
  TOKEN_ENV,
  TOKEN_TYPE_ENV,
  TokenValidationError,
  formatDiscordErrorGuidance,
  formatUserTokenWarning,
  resolveTokenConfig,
  type ResolvedTokenConfig,
} from "./token-policy.js";
import { humanDuration, parseDate, snowflakeAt } from "./util.js";
import { VERSION } from "./version.js";

interface CommonOptions {
  channel: string;
  author?: string;
  guild?: string;
  token?: string;
  bot: boolean;
  userToken?: boolean;
  rate: number;
  timeout: number;
}

interface ExportOptions extends CommonOptions {
  since?: string;
  until?: string;
  out?: string;
  work?: string;
  ranges: number;
  workers: number;
  noAttachments: boolean;
  downloadAttachments: boolean;
  checkTotal: boolean;
}

interface ExecutionContext {
  isBot?: boolean;
  workdir?: string;
}

function clientFor(
  options: CommonOptions,
  ctx?: ExecutionContext
): { client: DiscordClient; resolved: ResolvedTokenConfig } {
  const resolved = resolveTokenConfig({
    token: options.token,
    botFlag: options.bot,
    userTokenFlag: options.userToken,
  });
  if (ctx) {
    ctx.isBot = resolved.isBot;
  }
  process.stderr.write(
    `mode    : ${resolved.isBot ? "bot token" : "user token"} (${resolved.source})\n`
  );
  if (!resolved.isBot) {
    process.stderr.write(formatUserTokenWarning());
  }
  const client = new DiscordClient(resolved.token, {
    rate: options.rate,
    isBot: resolved.isBot,
    timeout: options.timeout,
  });
  return { client, resolved };
}

class UsageError extends Error {}

function printStats(stats: CrawlStats): void {
  const rate = stats.pagesPerSecond;
  process.stderr.write(
    `\rranges ${stats.rangesDone}/${stats.rangesTotal}  ` +
      `pages=${stats.pages}  scanned=${stats.messagesScanned}  ` +
      `matched=${stats.messagesMatched}  ${rate.toFixed(1)}p/s  ` +
      `429s=${stats.rateLimited}   `
  );
}

export async function cmdInfo(
  options: CommonOptions,
  ctx?: ExecutionContext
): Promise<number> {
  const { client, resolved } = clientFor(options, ctx);
  if (resolved.isBot) {
    const authorFlag = options.author ? ` --author ${options.author}` : "";
    process.stderr.write(
      "info is unavailable in bot-token mode because Discord's /guilds/{id}/messages/search " +
        "endpoint is user-only.\n" +
        `Run export directly to scan channel history instead:\n` +
        `  discord-messages-exporter export --bot --channel ${options.channel}${authorFlag} [--since YYYY-MM-DD] [--until YYYY-MM-DD]\n` +
        `See ${BOT_SETUP_DOC_PATH} for bot permissions and limitations.\n`
    );
    return 2;
  }
  if (!options.author) {
    throw new UsageError("--author is required for info");
  }
  const channel = await client.channel(options.channel);
  const guildId = options.guild ?? (channel.guild_id ? String(channel.guild_id) : null);
  if (!guildId) {
    throw new UsageError(`channel ${options.channel} has no guild; pass --guild`);
  }
  const info = await discoverAuthor(
    client,
    guildId,
    options.channel,
    options.author
  );
  console.log(`channel : ${channel.name ?? ""} (${options.channel})`);
  console.log(`author  : ${options.author}`);
  console.log(`messages: ${info.totalResults}`);
  console.log(`first   : ${info.firstTimestamp}`);
  console.log(`last    : ${info.lastTimestamp}`);
  return 0;
}

export async function cmdExport(
  options: ExportOptions,
  ctx?: ExecutionContext
): Promise<number> {
  if (options.downloadAttachments && options.noAttachments) {
    throw new UsageError(
      "--download-attachments cannot be used with --no-attachments"
    );
  }
  const { client, resolved } = clientFor(options, ctx);
  const channelId = options.channel;
  const authorId = options.author?.trim() || null;
  const workdir =
    options.work ??
    (authorId ? `./crawl_${channelId}_${authorId}` : `./crawl_${channelId}`);
  const outPath =
    options.out ??
    (authorId ? `messages_${authorId}.json` : `messages_${channelId}.json`);
  if (ctx) {
    ctx.workdir = workdir;
  }

  const channel = await client.channel(channelId);
  const guildId = options.guild ?? (channel.guild_id ? String(channel.guild_id) : null);
  if (!guildId) {
    if (resolved.isBot) {
      throw new UsageError(
        `channel ${channelId} has no guild (bots cannot access user DMs); pass --guild if this is a guild channel`
      );
    }
    throw new UsageError(`channel ${channelId} has no guild; pass --guild`);
  }

  let guildName: string | null = null;
  try {
    const guild = await client.guild(guildId);
    guildName = guild.name ?? null;
  } catch (err) {
    if (!(err instanceof DiscordError)) throw err;
  }

  let loId: bigint;
  let searchReportedTotal: number | null = null;

  if (resolved.isBot) {
    process.stderr.write(
      "bot mode: scanning channel history directly (Discord's /messages/search is user-only)\n"
    );
    loId = options.since
      ? snowflakeAt(parseDate(options.since))
      : BigInt(channelId);
  } else if (!authorId) {
    loId = options.since
      ? snowflakeAt(parseDate(options.since))
      : BigInt(channelId);
  } else {
    const info = await discoverAuthor(client, guildId, channelId, authorId);
    if (!info.totalResults) {
      process.stderr.write(
        `no messages by ${authorId} in channel ${channelId}\n`
      );
      return 1;
    }
    searchReportedTotal = info.totalResults;
    if (options.since) {
      loId = snowflakeAt(parseDate(options.since));
    } else {
      loId = BigInt(info.firstId ?? "0");
      process.stderr.write(
        `first message by this author: ${info.firstTimestamp} ` +
          `(no earlier range to scan)\n`
      );
    }
  }

  const hiId = options.until
    ? snowflakeAt(parseDate(options.until))
    : snowflakeAt(new Date());
  if (hiId <= loId) {
    throw new UsageError("--until must be later than --since");
  }

  const scopeLabel = authorId ? `author ${authorId}` : "all messages";
  const searchSuffix =
    searchReportedTotal !== null
      ? `; search reports ${searchReportedTotal} messages`
      : "";
  process.stderr.write(
    `exporting ${scopeLabel} from ${channel.name ?? ""} ` +
      `(${channelId})${searchSuffix}\n`
  );
  process.stderr.write(
    `work dir ${workdir}  output ${outPath}  ` +
      `${options.ranges} ranges / ${options.workers} workers at ` +
      `${options.rate}/s\n`
  );

  const config: CrawlConfig = {
    channelId,
    authorId,
    loId,
    hiId,
    workdir,
    outPath,
    guildId,
    guildName,
    channelName: channel.name ?? null,
    ranges: options.ranges,
    workers: options.workers,
    rate: options.rate,
    includeAttachments: !options.noAttachments,
    downloadAttachments: options.downloadAttachments,
    keepIds: options.checkTotal,
    mode: authorId ? "author" : "channel",
  };
  const crawler = new Crawler(config, client, {
    progress: printStats,
  });
  const onSigint = () => {
    crawler.stopSignal.set();
  };
  process.on("SIGINT", onSigint);
  let report;
  try {
    report = await crawler.run();
  } finally {
    process.off("SIGINT", onSigint);
  }
  process.stderr.write("\n");
  if (crawler.stopSignal.isSet()) {
    process.stderr.write(
      `interrupted; re-run the same command to resume from ${workdir}\n`
    );
    return 130;
  }

  const stats = report.stats;
  if (stats.errors.length) {
    if (report.tokenDeath) {
      process.stderr.write(
        `token expired/unauthorized (HTTP ${report.tokenDeath.status}); ` +
          `checkpoint saved at ${report.tokenDeath.checkpointPath}
`
      );
    }
    process.stderr.write(
      `${stats.errors.length} range(s) failed; see ${workdir}/errors.log\n`
    );
    for (const error of stats.errors.slice(0, 5)) {
      process.stderr.write(`  ${error}\n`);
    }
    const statusMatch = stats.errors
      .map((line) => ({ line, match: /HTTP (401|403|404)\b/.exec(line) }))
      .find((entry) => entry.match !== null);
    if (statusMatch?.match) {
      const guidance = formatDiscordErrorGuidance(
        {
          status: Number(statusMatch.match[1]),
          body: statusMatch.line,
          path: "",
        },
        { isBot: resolved.isBot, workdir }
      );
      if (guidance) {
        process.stderr.write(`${guidance}\n`);
      }
    } else {
      process.stderr.write(
        "re-run the same command to retry only the failed ranges\n"
      );
    }
    return 3;
  }

  const result = report.assembly;
  if (!result) {
    process.stderr.write("crawl finished without an assembly result\n");
    return 3;
  }
  let attachmentLine =
    `${result.attachments} ` +
    `(${options.noAttachments ? "excluded" : "metadata only"})`;
  if (options.downloadAttachments && result.attachments > 0) {
    const attachmentDir = join(workdir, "attachments");
    process.stderr.write(`archiving attachments in ${attachmentDir}\n`);
    const downloads = await downloadExportAttachments({
      sourcePath: outPath,
      outDir: attachmentDir,
      onProgress: (progress) => {
        const done =
          progress.downloaded + progress.skipped + progress.failed;
        process.stderr.write(
          `\rattachments ${done}/${progress.total} ` +
            `(${progress.failed} failed)   `
        );
      },
    });
    process.stderr.write("\n");
    attachmentLine =
      `${result.attachments} ` +
      `(${downloads.downloaded} downloaded, ${downloads.skipped} existing, ` +
      `${downloads.failed} failed, ${(downloads.bytes / 1048576).toFixed(1)} MiB)`;
  }
  console.log(`wrote ${outPath}`);
  console.log(`  messages     : ${result.total}`);
  console.log(`  wrong author : ${result.wrongAuthor}`);
  console.log(`  attachments  : ${attachmentLine}`);
  console.log(`  size         : ${(result.sizeBytes / 1048576).toFixed(1)} MiB`);
  console.log(
    `  range        : ${result.oldestTimestamp} -> ${result.newestTimestamp}`
  );
  console.log(
    `  elapsed      : ${humanDuration(stats.elapsed)} ` +
      `(${stats.pages} pages, ${stats.rateLimited} rate limits)`
  );

  if (options.checkTotal && result.ids.length) {
    if (resolved.isBot) {
      process.stderr.write(
        "  note         : --check-total skipped in bot mode " +
          "(Discord's /messages/search is user-only)\n"
      );
    } else if (authorId) {
      let searchTotal = 0;
      try {
        const window = await client.search(guildId, {
          channelId,
          authorId,
          minId: loId,
          maxId: hiId - 1n,
        });
        searchTotal = window.total_results ?? 0;
      } catch (err) {
        if (!(err instanceof DiscordError)) throw err;
      }
      if (searchTotal && result.total !== searchTotal) {
        const difference = result.total - searchTotal;
        process.stderr.write(
          `  note         : search reports ${searchTotal} in this window, ` +
            `export has ${result.total} (${difference >= 0 ? "+" : ""}${difference}). ` +
            "Search can list messages the history endpoint no longer returns, " +
            "typically deleted ones.\n"
        );
      } else if (searchTotal) {
        process.stderr.write(
          `  check        : matches search exactly (${searchTotal} messages)\n`
        );
      }
    }
  }
  return 0;
}

function numberOption(
  value: string | undefined,
  fallback: number,
  label: string
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError(`${label} must be a positive number`);
  }
  return parsed;
}

const HELP = `discord-messages-exporter

Recommended (Bot Token mode — see ${BOT_SETUP_DOC_PATH}):
  ${BOT_TOKEN_ENV}=YOUR_BOT_TOKEN discord-messages-exporter export --channel <id> [--author <id>] [options]
  discord-messages-exporter export --bot --token YOUR_BOT_TOKEN --channel <id> [--author <id>] [options]

Usage:
  discord-messages-exporter export --channel <id> [--author <id>] [options]
  discord-messages-exporter info --channel <id> --author <id> [options]   (user token only)

Common options:
  --channel <id>     channel id (required)
  --author <id>      filter to a single author id (optional for export; required for info)
  --guild <id>       guild id (looked up from the channel if omitted)
  --token <token>    token (default: $${BOT_TOKEN_ENV} for bot mode, else $${TOKEN_ENV})
  --bot              treat token as a Bot Token (recommended; implied by $${BOT_TOKEN_ENV} or ${TOKEN_TYPE_ENV}=bot)
  --user-token       explicitly run in User Token mode (not recommended — ToS / account risk)
  --rate <n>         requests per second, all workers combined (default ${DEFAULT_RATE})
  --timeout <n>      per-request timeout in seconds (default 45)

Export options:
  --since <date>     ISO date to start from (default: channel creation in bot/channel mode, or author's first message)
  --until <date>     ISO date to stop at (default: now)
  --out <path>       output JSON path
  --work <dir>       working directory for resumable state
  --ranges <n>       id ranges to split the scan into (default 140)
  --workers <n>      concurrent fetchers (default ${DEFAULT_WORKERS})
  --no-attachments   omit attachment metadata entirely
  --download-attachments  copy attachment files next to the crawl work dir
  --check-total      compare the exported count with search (user-token author mode only)
  --version          print the version
  --help             show this help`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean" },
        version: { type: "boolean" },
        channel: { type: "string" },
        author: { type: "string" },
        guild: { type: "string" },
        token: { type: "string" },
        bot: { type: "boolean" },
        "user-token": { type: "boolean" },
        rate: { type: "string" },
        timeout: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        out: { type: "string" },
        work: { type: "string" },
        ranges: { type: "string" },
        workers: { type: "string" },
        "no-attachments": { type: "boolean" },
        "download-attachments": { type: "boolean" },
        "check-total": { type: "boolean" },
      },
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || !positionals.length) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  const command = positionals[0];
  if (command !== "info" && command !== "export") {
    process.stderr.write(`unknown command: ${command}\n${HELP}\n`);
    return 2;
  }
  if (!values.channel) {
    process.stderr.write("--channel is required\n");
    return 2;
  }

  const ctx: ExecutionContext = {
    isBot: Boolean(values.bot),
    workdir: values.work,
  };

  try {
    const common: CommonOptions = {
      channel: values.channel,
      author: values.author,
      guild: values.guild,
      token: values.token,
      bot: Boolean(values.bot),
      userToken: Boolean(values["user-token"]),
      rate: numberOption(values.rate, DEFAULT_RATE, "--rate"),
      timeout: numberOption(values.timeout, 45, "--timeout"),
    };
    if (command === "info") {
      return await cmdInfo(common, ctx);
    }
    return await cmdExport(
      {
        ...common,
        since: values.since,
        until: values.until,
        out: values.out,
        work: values.work,
        ranges: numberOption(values.ranges, 140, "--ranges"),
        workers: numberOption(values.workers, DEFAULT_WORKERS, "--workers"),
        noAttachments: Boolean(values["no-attachments"]),
        downloadAttachments: Boolean(values["download-attachments"]),
        checkTotal: Boolean(values["check-total"]),
      },
      ctx
    );
  } catch (err) {
    if (err instanceof UsageError || err instanceof TokenValidationError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    if (err instanceof DiscordError) {
      process.stderr.write(`discord error: ${err.message}\n`);
      const guidance = formatDiscordErrorGuidance(err, {
        isBot: Boolean(ctx.isBot),
        workdir: ctx.workdir,
      });
      if (guidance) {
        process.stderr.write(`${guidance}\n`);
      }
      return 2;
    }
    process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
    return 1;
  }
}

function isDirectInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
