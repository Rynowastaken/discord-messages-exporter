/**
 * Token mode resolution, normalization, bot setup metadata, and user-token
 * risk messaging shared across CLI, TUI, and Web entrypoints.
 *
 * Never logs or echoes raw token values in errors or warnings.
 */
import type { DiscordError } from "./api.js";

export const BOT_TOKEN_ENV = "DISCORD_BOT_TOKEN";
export const TOKEN_ENV = "DISCORD_TOKEN";
export const TOKEN_TYPE_ENV = "DISCORD_TOKEN_TYPE";
export const BOT_FLAG_ENV = "DISCORD_BOT";
export const LEGACY_BOT_FLAG_ENV = "DISCORD_TOKEN_IS_BOT";
export const BOT_SETUP_DOC_PATH = "docs/BOT-SETUP.md";

export type TokenMode = "bot" | "user";

export type TokenSource =
  | "cli"
  | "env:DISCORD_BOT_TOKEN"
  | "env:DISCORD_TOKEN"
  | "prompt";

export interface ResolvedTokenConfig {
  token: string;
  isBot: boolean;
  mode: TokenMode;
  source: TokenSource;
}

export interface TokenResolutionInput {
  token?: string;
  botFlag?: boolean;
  userTokenFlag?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class TokenValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenValidationError";
  }
}

export const BOT_PERMISSIONS = {
  VIEW_CHANNEL: 1024,
  READ_MESSAGE_HISTORY: 65536,
  REQUIRED_INTEGER: 66560,
} as const;

export const BOT_OAUTH2_SCOPES = ["bot"] as const;

export interface BotPermissionSpec {
  readonly name: string;
  readonly bit: number;
  readonly reason: string;
}

export interface BotIntentSpec {
  readonly name: string;
  readonly required: boolean;
  readonly note: string;
}

export const BOT_SETUP_CHECKLIST = {
  docPath: BOT_SETUP_DOC_PATH,
  permissionsInteger: BOT_PERMISSIONS.REQUIRED_INTEGER,
  oauth2Scopes: BOT_OAUTH2_SCOPES,
  inviteUrlTemplate:
    `https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID` +
    `&permissions=${BOT_PERMISSIONS.REQUIRED_INTEGER}&scope=bot`,
  privilegedIntents: [
    {
      name: "MESSAGE CONTENT INTENT",
      required: true,
      note:
        "Enable under Developer Portal -> Bot -> Privileged Gateway Intents. " +
        "Without it, Discord's REST message history endpoint returns empty content, " +
        "embeds, attachments, and components for messages that do not mention the bot.",
    },
  ] as readonly BotIntentSpec[],
  requiredPermissions: [
    {
      name: "View Channel",
      bit: BOT_PERMISSIONS.VIEW_CHANNEL,
      reason: "Allows the bot to see the channel and resolve channel metadata.",
    },
    {
      name: "Read Message History",
      bit: BOT_PERMISSIONS.READ_MESSAGE_HISTORY,
      reason: "Allows the bot to paginate historical messages in the channel.",
    },
  ] as readonly BotPermissionSpec[],
  limitations: [
    "Cannot access user Direct Messages (DMs) or Group DMs.",
    "Cannot see or export channels where the bot lacks View Channel or Read Message History permissions (including private channels unless explicitly granted access).",
    "Guild discovery (/users/@me/guilds) is limited to servers the bot has been invited to.",
    "Discord's /guilds/{id}/messages/search endpoint is user-only; bot mode scans channel history directly without server-side search.",
  ] as readonly string[],
} as const;

export function buildBotInviteUrl(clientId: string): string {
  const cleaned = clientId.trim();
  if (!/^\d+$/.test(cleaned)) {
    throw new TokenValidationError(
      "Discord application/client ID must be a numeric snowflake"
    );
  }
  return (
    `https://discord.com/oauth2/authorize?client_id=${cleaned}` +
    `&permissions=${BOT_PERMISSIONS.REQUIRED_INTEGER}&scope=bot`
  );
}

export const USER_TOKEN_RISK_WARNING = {
  title: "WARNING: User-token mode (self-botting) carries serious account risk",
  summary:
    "Automating a personal Discord user token may violate Discord's Terms of Service " +
    "and can trigger platform-manipulation enforcement, account strikes, or permanent suspension.",
  risks: [
    "ToS & enforcement risk: Automated user-token traffic can trigger Discord's anti-abuse / platform-manipulation enforcement even at low request rates, leading to token invalidation, account strikes, or permanent suspension.",
    "Token exposure risk: A leaked user token grants full control over your personal Discord account, including private DMs, servers, and account settings.",
  ] as readonly string[],
  recommendation:
    `Prefer a Bot Token instead (--bot or ${BOT_TOKEN_ENV}). Bot tokens are officially supported for server archiving, ` +
    `scoped to minimal read-only permissions, and never expose your personal account. Setup guide: ${BOT_SETUP_DOC_PATH}`,
  docPath: BOT_SETUP_DOC_PATH,
} as const;

export function formatUserTokenWarning(options: { ansi?: boolean } = {}): string {
  const ansi = options.ansi === true;
  const yellow = ansi ? "\x1b[33m" : "";
  const bold = ansi ? "\x1b[1m" : "";
  const dim = ansi ? "\x1b[2m" : "";
  const reset = ansi ? "\x1b[0m" : "";

  const lines = [
    `${yellow}${bold}${USER_TOKEN_RISK_WARNING.title}${reset}`,
    `  ${USER_TOKEN_RISK_WARNING.summary}`,
    ...USER_TOKEN_RISK_WARNING.risks.map((risk) => `  - ${risk}`),
    `  ${dim}Recommended:${reset} ${USER_TOKEN_RISK_WARNING.recommendation}`,
  ];
  return `${lines.join("\n")}\n`;
}

export interface NormalizedToken {
  token: string;
  hadBotPrefix: boolean;
}

/**
 * Trims whitespace, strips an accidental leading `Bot ` prefix, and validates
 * that the token is non-empty and contains no internal whitespace.
 * Never includes the raw token value in thrown errors.
 */
export function normalizeToken(raw: string): NormalizedToken {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TokenValidationError(
      `Discord token is empty. Set ${BOT_TOKEN_ENV} (recommended) or pass --token.`
    );
  }
  const botPrefixMatch = /^bot(?:\s+|$)/i.exec(trimmed);
  const hadBotPrefix = botPrefixMatch !== null;
  const cleaned = hadBotPrefix ? trimmed.slice(botPrefixMatch[0].length).trim() : trimmed;
  if (!cleaned) {
    throw new TokenValidationError(
      "Discord token is empty after stripping the leading 'Bot ' prefix."
    );
  }
  if (/\s/.test(cleaned)) {
    throw new TokenValidationError(
      "Discord token must not contain whitespace or newlines."
    );
  }
  return { token: cleaned, hadBotPrefix };
}

function parseBoolEnv(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return null;
}

function parseTokenTypeEnv(raw: string | undefined): TokenMode | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "bot" || normalized === "user") return normalized;
  throw new TokenValidationError(
    `Invalid ${TOKEN_TYPE_ENV} value: expected "bot" or "user".`
  );
}

/**
 * Resolves the Discord token and mode (`bot` vs `user`) from CLI arguments and
 * environment variables while remaining backward compatible with `DISCORD_TOKEN`.
 */
export function resolveTokenConfig(
  input: TokenResolutionInput
): ResolvedTokenConfig {
  const env = input.env ?? process.env;

  if (input.botFlag && input.userTokenFlag) {
    throw new TokenValidationError("Cannot combine --bot and --user-token.");
  }

  const envType = parseTokenTypeEnv(env[TOKEN_TYPE_ENV]);
  const envBotFlag =
    parseBoolEnv(env[BOT_FLAG_ENV]) ?? parseBoolEnv(env[LEGACY_BOT_FLAG_ENV]);

  const rawBotEnv = env[BOT_TOKEN_ENV];
  const rawTokenEnv = env[TOKEN_ENV];

  let rawValue: string | undefined;
  let source: TokenSource;

  if (input.token !== undefined) {
    rawValue = input.token;
    source = "cli";
  } else if (input.userTokenFlag) {
    if (rawTokenEnv !== undefined && rawTokenEnv.trim() !== "") {
      rawValue = rawTokenEnv;
      source = "env:DISCORD_TOKEN";
    } else if (rawBotEnv !== undefined && rawBotEnv.trim() !== "") {
      throw new TokenValidationError(
        `Cannot use --user-token with ${BOT_TOKEN_ENV}; set ${TOKEN_ENV} or pass --token instead.`
      );
    } else {
      throw new TokenValidationError(
        `No Discord token found. Set ${BOT_TOKEN_ENV} (recommended), or pass --token / set ${TOKEN_ENV}. See ${BOT_SETUP_DOC_PATH}.`
      );
    }
  } else if (rawBotEnv !== undefined && rawBotEnv.trim() !== "") {
    rawValue = rawBotEnv;
    source = "env:DISCORD_BOT_TOKEN";
  } else if (rawTokenEnv !== undefined && rawTokenEnv.trim() !== "") {
    rawValue = rawTokenEnv;
    source = "env:DISCORD_TOKEN";
  } else {
    throw new TokenValidationError(
      `No Discord token found. Set ${BOT_TOKEN_ENV} (recommended), or pass --token / set ${TOKEN_ENV}. See ${BOT_SETUP_DOC_PATH}.`
    );
  }

  const { token, hadBotPrefix } = normalizeToken(rawValue);

  let isBot: boolean;
  if (input.botFlag) {
    isBot = true;
  } else if (input.userTokenFlag) {
    isBot = false;
  } else if (source === "env:DISCORD_BOT_TOKEN") {
    isBot = true;
  } else if (envType !== null) {
    isBot = envType === "bot";
  } else if (envBotFlag !== null) {
    isBot = envBotFlag;
  } else if (hadBotPrefix) {
    isBot = true;
  } else {
    isBot = false;
  }

  return {
    token,
    isBot,
    mode: isBot ? "bot" : "user",
    source,
  };
}

export interface ErrorGuidanceOptions {
  isBot: boolean;
  workdir?: string;
}

/**
 * Formats actionable, non-secret troubleshooting guidance for Discord HTTP errors.
 */
export function formatDiscordErrorGuidance(
  err: Pick<DiscordError, "status" | "body" | "path">,
  options: ErrorGuidanceOptions
): string | null {
  const resumeHint = options.workdir
    ? `Existing progress in ${options.workdir} is preserved; re-run with --work ${options.workdir} after updating the token to resume.`
    : "Existing crawl progress in your work directory is preserved; re-run the same command after updating the token to resume.";

  if (err.status === 401) {
    if (options.isBot) {
      return [
        "hint: Discord rejected the bot token (HTTP 401 Unauthorized).",
        "  - Verify the token has not been reset or revoked in the Discord Developer Portal (Bot -> Reset Token).",
        `  - Update ${BOT_TOKEN_ENV} (or --token) with the new bot token (do not include extra quotes or newlines).`,
        `  - ${resumeHint}`,
      ].join("\n");
    }
    return [
      "hint: Discord rejected the user token (HTTP 401 Unauthorized).",
      "  - The token may have expired or been invalidated by Discord (for example after password/session changes or platform-manipulation enforcement).",
      `  - Recommended: switch to a Bot Token (${BOT_TOKEN_ENV} or --bot; see ${BOT_SETUP_DOC_PATH}) to avoid user-account enforcement.`,
      `  - ${resumeHint}`,
    ].join("\n");
  }

  if (err.status === 403) {
    if (options.isBot) {
      if (err.path.includes("/messages/search")) {
        return [
          "hint: Discord's /messages/search endpoint is user-only and cannot be called with a bot token (HTTP 403).",
          "  - Run `export --bot` directly to scan channel history without using the search endpoint.",
        ].join("\n");
      }
      return [
        "hint: Bot lacks access to this resource (HTTP 403 Forbidden).",
        `  - Confirm the bot has been invited to the server with permissions integer ${BOT_PERMISSIONS.REQUIRED_INTEGER} (View Channel + Read Message History).`,
        "  - For private channels or threads, explicitly grant the bot's role or member View Channel and Read Message History.",
        "  - Confirm MESSAGE CONTENT INTENT is enabled in the Discord Developer Portal (Bot -> Privileged Gateway Intents).",
        "  - Note: Bots cannot access user DMs or Group DMs.",
        `  - Setup guide: ${BOT_SETUP_DOC_PATH}`,
      ].join("\n");
    }
    if (err.body.includes("Only bots")) {
      return (
        "hint: this token is a user token, and some endpoints " +
        "(single-message fetch) are bot-only; pass --bot with a bot token instead."
      );
    }
    return [
      "hint: Discord denied access to this resource (HTTP 403 Forbidden).",
      "  - Verify the account can view this server and channel, or switch to a Bot Token with explicit View Channel + Read Message History permissions.",
      `  - Setup guide: ${BOT_SETUP_DOC_PATH}`,
    ].join("\n");
  }

  if (err.status === 404 && options.isBot) {
    return [
      "hint: Resource not found (HTTP 404).",
      "  - Double-check the channel/guild ID and confirm the bot is in the server with View Channel permission.",
      `  - Setup guide: ${BOT_SETUP_DOC_PATH}`,
    ].join("\n");
  }

  return null;
}
