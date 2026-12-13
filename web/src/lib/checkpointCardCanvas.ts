import { compact, dateSpan, fmt, shortDate } from "./format";
import type {
  CheckpointArchetype,
  CheckpointData,
  ExportSummary,
} from "../types";

export interface SparklinePoint {
  key: string;
  label: string;
  count: number;
}

export interface CheckpointCardInput {
  item: ExportSummary;
  checkpoint: CheckpointData;
  yearLabel: string;
  scopeLabel: string;
  archetype: CheckpointArchetype;
}

const CARD_WIDTH = 1080;
const CARD_HEIGHT = 1350;
const IMAGE_TIMEOUT_MS = 1500;
const FONT_STACK =
  '"Albert Sans", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", system-ui, sans-serif';
const MONO_STACK =
  'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';

const COLORS = {
  base: "#191919",
  panel: "rgba(36, 36, 36, 0.87)",
  tile: "rgba(255, 255, 255, 0.035)",
  edge: "#3c3c3c",
  hairline: "rgba(255, 255, 255, 0.09)",
  foreground: "#f2f2f2",
  muted: "#b7b7b7",
  faint: "rgba(242, 242, 242, 0.62)",
  pink: "#8ba89c",
  pinkSoft: "rgba(139, 168, 156, 0.14)",
  pinkRing: "rgba(139, 168, 156, 0.42)",
  sky: "#a4bfb3",
  skySoft: "rgba(96, 125, 113, 0.22)",
  skyRing: "rgba(139, 168, 156, 0.38)",
} as const;

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const SNOWFLAKE_RE = /^\d{16,20}$/;

export interface CheckpointCardTile {
  label: string;
  value: string;
  sub: string;
}

export interface CheckpointCardHighlight extends CheckpointCardTile {
  showAvatar?: boolean;
  avatarName?: string;
}

export interface CheckpointCardMetrics {
  kpis: [
    CheckpointCardTile,
    CheckpointCardTile,
    CheckpointCardTile,
    CheckpointCardTile,
  ];
  leftHighlight: CheckpointCardTile;
  rightHighlight: CheckpointCardHighlight;
  round2Badge?: { label: string; value: string };
}

export interface SingleStatCardInput {
  kicker: string;
  title: string;
  value: string;
  subtitle?: string;
  quote?: string;
  badge?: string;
  avatarUrl?: string | null;
  avatarName?: string;
  secondaryAvatarUrl?: string | null;
  secondaryAvatarName?: string;
  footerLeft?: string;
  footerRight?: string;
}

function pct(ratio: number): string {
  return `${Math.round(Math.max(0, ratio) * 100)}%`;
}

function formatDailyRate(rate: number): string {
  if (rate >= 100) return `${compact(Math.round(rate))}/day`;
  return `${rate.toFixed(1)}/day`;
}

function formatChannelName(name: string): string {
  if (SNOWFLAKE_RE.test(name)) {
    return `#ch-…${name.slice(-4)}`;
  }
  return `#${name}`;
}

function pickSignatureTrait(checkpoint: CheckpointData): CheckpointCardTile {
  const { stats, code_rate } = checkpoint;
  const candidates: Array<{ score: number; tile: CheckpointCardTile }> = [
    {
      score: stats.reply_rate,
      tile: {
        label: "SIGNATURE TRAIT",
        value: `${pct(stats.reply_rate)} replies`,
        sub: `${fmt(stats.median_length)} chars median`,
      },
    },
    {
      score: stats.attachment_rate * 1.15,
      tile: {
        label: "SIGNATURE TRAIT",
        value: `${pct(stats.attachment_rate)} media`,
        sub: `${pct(stats.reply_rate)} replies · ${fmt(stats.median_length)}ch med`,
      },
    },
    {
      score: stats.link_rate * 1.2,
      tile: {
        label: "SIGNATURE TRAIT",
        value: `${pct(stats.link_rate)} links`,
        sub: stats.top_domains[0]
          ? `top site: ${stats.top_domains[0].domain}`
          : `${fmt(stats.median_length)} chars median`,
      },
    },
    {
      score: code_rate * 2.5,
      tile: {
        label: "SIGNATURE TRAIT",
        value: `${pct(code_rate)} code`,
        sub: `${fmt(stats.median_length)} chars median`,
      },
    },
    {
      score: stats.edit_rate * 1.4,
      tile: {
        label: "SIGNATURE TRAIT",
        value: `${pct(stats.edit_rate)} edited`,
        sub: "perfectionist energy",
      },
    },
  ];
  candidates.sort((a, b) => b.score - a.score);
  return (
    candidates[0]?.tile ?? {
      label: "CHAT STYLE",
      value: `${fmt(stats.median_length)} chars`,
      sub: `${pct(stats.reply_rate)} replies · ${pct(stats.attachment_rate)} media`,
    }
  );
}

/**
 * Single source of truth for Summary Card tiles across DOM preview,
 * Canvas PNG export, and Markdown clipboard copy.
 */
export function buildCheckpointCardMetrics(
  checkpoint: CheckpointData
): CheckpointCardMetrics {
  const { stats, focus_author, top_authors_rich, top_sidekick, highlights } =
    checkpoint;
  const isAuthorScope = Boolean(focus_author);
  const topWord = stats.top_words[0] ?? null;
  const longest = highlights.longest;

  const unbrokenStreak =
    stats.active_days > 1 && stats.longest_streak_days === stats.active_days;
  const tile1: CheckpointCardTile =
    isAuthorScope && (focus_author?.rank || checkpoint.author_share !== null)
      ? {
          label: "SERVER RANK",
          value: focus_author?.rank
            ? `#${fmt(focus_author.rank)}`
            : pct(checkpoint.author_share ?? 0),
          sub:
            checkpoint.author_share !== null
              ? `${pct(checkpoint.author_share)} of all messages`
              : `${formatDailyRate(stats.messages_per_active_day)} active pace`,
        }
      : {
          label: "DAILY PULSE",
          value: formatDailyRate(stats.messages_per_active_day),
          sub: unbrokenStreak
            ? `unbroken ${fmt(stats.active_days)}d streak`
            : `${fmt(stats.active_days)} active days · ${fmt(
                stats.longest_streak_days
              )}d streak`,
        };

  let peakSub = "no dated messages";
  if (stats.busiest_day) {
    const dateLabel = shortDate(stats.busiest_day.day);
    if (isAuthorScope && stats.longest_streak_days > 1) {
      peakSub = `${dateLabel} · ${fmt(stats.longest_streak_days)}d streak`;
    } else if (
      stats.messages_per_active_day > 0 &&
      stats.busiest_day.count >= stats.messages_per_active_day * 1.5
    ) {
      const mult = stats.busiest_day.count / stats.messages_per_active_day;
      peakSub = `${dateLabel} · ${mult.toFixed(1)}× avg`;
    } else {
      peakSub = `${dateLabel} · busiest day`;
    }
  }
  const tile2: CheckpointCardTile = {
    label: "PEAK CHAOS",
    value: stats.busiest_day ? `${compact(stats.busiest_day.count)} msgs` : "—",
    sub: peakSub,
  };

  const tzLabel = stats.timezone_label || "local";
  const tile3: CheckpointCardTile = stats.busiest_hour
    ? {
        label: "PRIME TIME",
        value: `${WEEKDAYS_SHORT[stats.busiest_hour.weekday]} ${String(
          stats.busiest_hour.hour
        ).padStart(2, "0")}:00`,
        sub: `${tzLabel} · ${pct(stats.night_share)} ${
          isAuthorScope ? "after midnight" : "late-night"
        }`,
      }
    : {
        label: "NIGHT OWL",
        value: pct(stats.night_share),
        sub: `posted 00:00–06:00 ${tzLabel}`,
      };

  const tile4: CheckpointCardTile = topWord
    ? {
        label: "CATCHPHRASE",
        value: `“${topWord.word}”`,
        sub: `${isAuthorScope ? "used" : "said"} ${compact(topWord.count)} times`,
      }
    : longest && longest.length > 0
      ? {
          label: "LONGEST RANT",
          value: `${fmt(longest.length)} chars`,
          sub: isAuthorScope ? "single message record" : `by ${longest.author_name}`,
        }
      : {
          label: "REACTIONS",
          value: compact(stats.reactions),
          sub: "total emojis dropped",
        };

  const preferredChannel =
    stats.top_channels.find((ch) => !SNOWFLAKE_RE.test(ch.name)) ??
    stats.top_channels[0] ??
    null;

  const leftHighlight: CheckpointCardTile =
    stats.channels > 1 && preferredChannel
      ? {
          label: "HOME TURF",
          value: formatChannelName(preferredChannel.name),
          sub: `${compact(preferredChannel.count)} msgs · ${pct(
            preferredChannel.count / Math.max(1, stats.total)
          )} of chat`,
        }
      : pickSignatureTrait(checkpoint);

  const primaryVoice = focus_author ?? top_authors_rich[0] ?? null;
  let rightHighlight: CheckpointCardHighlight;

  if (top_sidekick) {
    rightHighlight = {
      label:
        top_sidekick.mode === "sidekick" ? "PARTNER IN CRIME" : "DYNAMIC DUO",
      value:
        top_sidekick.mode === "sidekick"
          ? top_sidekick.partner.display_name
          : `${top_sidekick.primary.display_name} ⇄ ${top_sidekick.partner.display_name}`,
      sub: `${fmt(top_sidekick.total)} replies traded`,
      showAvatar: true,
      avatarName:
        top_sidekick.mode === "sidekick"
          ? top_sidekick.partner.display_name
          : top_sidekick.primary.display_name,
    };
  } else if (!isAuthorScope && primaryVoice) {
    rightHighlight = {
      label: "MAIN CHARACTER",
      value: primaryVoice.display_name,
      sub: `${compact(primaryVoice.count)} msgs · ${pct(primaryVoice.share)}`,
      showAvatar: true,
      avatarName: primaryVoice.display_name,
    };
  } else if (longest && longest.length > 0) {
    rightHighlight = {
      label: "LONGEST RANT",
      value: `${fmt(longest.length)} chars`,
      sub: "longest single message",
      showAvatar: false,
    };
  } else {
    rightHighlight = {
      label: "CHAT STYLE",
      value: `${fmt(stats.median_length)} chars`,
      sub: `${pct(stats.reply_rate)} replies · ${pct(stats.edit_rate)} edited`,
      showAvatar: false,
    };
  }

  const round2Badge = pickRound2Badge(checkpoint);

  return {
    kpis: [tile1, tile2, tile3, tile4],
    leftHighlight,
    rightHighlight,
    ...(round2Badge ? { round2Badge } : {}),
  };
}

function normalizePercentile(value: number, scaleIsUnit: boolean): number {
  const scaled = scaleIsUnit ? value * 100 : value;
  return Math.max(0, Math.min(100, scaled));
}

function pickRound2Badge(
  checkpoint: CheckpointData
): { label: string; value: string } | undefined {
  // Priority 1: top focus percentile
  if (checkpoint.focus_author && checkpoint.focus_deep_dive?.percentiles) {
    const p = checkpoint.focus_deep_dive.percentiles;
    const rawEntries: Array<{ label: string; raw: number }> = [
      { label: "messages", raw: p.messages },
      { label: "active days", raw: p.active_days },
      { label: "night owl", raw: p.night_owl_ratio },
      { label: "avg length", raw: p.avg_length },
      { label: "reply rate", raw: p.reply_rate },
      { label: "reactions", raw: p.reactions_received },
    ].filter((e) => Number.isFinite(e.raw));

    if (rawEntries.length > 0) {
      const maxRaw = Math.max(...rawEntries.map((e) => e.raw));
      const scaleIsUnit = maxRaw > 0 && maxRaw <= 1;
      const scored = rawEntries
        .map((e) => ({
          label: e.label,
          pct: normalizePercentile(e.raw, scaleIsUnit),
        }))
        .sort((a, b) => b.pct - a.pct);
      const best = scored[0];
      if (best) {
        const topPct = Math.max(1, Math.round(100 - best.pct));
        return {
          label: "TOP PERCENTILE",
          value:
            best.pct >= 50
              ? `Top ${topPct}% · ${best.label}`
              : `P${Math.round(best.pct)} · ${best.label}`,
        };
      }
    }
  }

  // Priority 2: broken record
  const board = checkpoint.records_board;
  if (board && board.records.length > 0) {
    const broken = board.records.find((r) => r.broken_in_scope);
    if (broken) {
      return {
        label: "NEW RECORD",
        value: `${broken.title} · ${broken.value_label}`,
      };
    }
    if (board.records_broken_count > 0) {
      const first = board.records[0];
      return {
        label: "RECORDS BROKEN",
        value: `${fmt(board.records_broken_count)} new · ${first.title}`,
      };
    }
  }

  // Priority 3: weekly ritual hour
  const ritual = checkpoint.rituals?.weekly_ritual_hour;
  if (ritual) {
    const hh = String(ritual.hour).padStart(2, "0");
    return {
      label: "WEEKLY RITUAL",
      value: `${ritual.weekday_label} ${hh}:00 · ${compact(ritual.count)} msgs`,
    };
  }

  // Priority 4: latest era
  const eras = checkpoint.narrative_arcs?.eras;
  if (eras && eras.length > 0) {
    const latest = eras[eras.length - 1];
    return {
      label: "LATEST ERA",
      value: `${latest.name} (${latest.start_month}–${latest.end_month})`,
    };
  }

  return undefined;
}

/**
 * Fallback deterministic archetype evaluator if backend archetype is absent.
 */
export function evaluateArchetype(
  checkpoint: CheckpointData
): CheckpointArchetype {
  if (checkpoint.archetype) return checkpoint.archetype;
  const { stats, code_rate, top_authors_rich } = checkpoint;
  const topShare = top_authors_rich[0]?.share ?? 0;

  const tzLabel = stats.timezone_label || "local";
  if (stats.night_share >= 0.25) {
    return {
      id: "night-owl",
      title: "Night Owl",
      icon: "Moon",
      evidence: `${pct(stats.night_share)} posted between 00:00–06:00 ${tzLabel}`,
      metric_key: "night_share",
      metric_value: stats.night_share,
    };
  }
  if (code_rate >= 0.08) {
    return {
      id: "code-crafter",
      title: "Code Crafter",
      icon: "Code2",
      evidence: `${pct(code_rate)} of messages include code blocks`,
      metric_key: "code_rate",
      metric_value: code_rate,
    };
  }
  if (stats.link_rate >= 0.2) {
    return {
      id: "link-curator",
      title: "Link Curator",
      icon: "Link2",
      evidence: `${pct(stats.link_rate)} of messages share links`,
      metric_key: "link_rate",
      metric_value: stats.link_rate,
    };
  }
  if (stats.attachment_rate >= 0.25) {
    return {
      id: "media-vault",
      title: "Media Vault",
      icon: "Image",
      evidence: `${pct(stats.attachment_rate)} of messages include attachments`,
      metric_key: "attachment_rate",
      metric_value: stats.attachment_rate,
    };
  }
  if (stats.reply_rate >= 0.3) {
    return {
      id: "thread-starter",
      title: "Thread Starter",
      icon: "Reply",
      evidence: `${pct(stats.reply_rate)} of messages are direct replies`,
      metric_key: "reply_rate",
      metric_value: stats.reply_rate,
    };
  }
  if (stats.average_length >= 160) {
    return {
      id: "essayist",
      title: "Essayist",
      icon: "FileText",
      evidence: `Average message runs ${fmt(Math.round(stats.average_length))} characters`,
      metric_key: "average_length",
      metric_value: stats.average_length,
    };
  }
  if (stats.authors >= 5 && topShare <= 0.5) {
    return {
      id: "town-square",
      title: "Town Square",
      icon: "MessagesSquare",
      evidence: `${fmt(stats.authors)} voices sharing the floor`,
      metric_key: "authors",
      metric_value: stats.authors,
    };
  }
  return {
    id: "steady-signal",
    title: "Steady Signal",
    icon: "Activity",
    evidence: `${stats.messages_per_active_day.toFixed(1)} messages per active day across ${fmt(
      stats.active_days
    )} ${stats.active_days === 1 ? "day" : "days"}`,
    metric_key: "messages_per_active_day",
    metric_value: stats.messages_per_active_day,
  };
}

/**
 * Aggregates daily activity into monthly buckets, or preserves daily points
 * when the span is 45 days or shorter.
 */
export function aggregateSparkline(
  activity: Array<{ day: string; count: number }>
): SparklinePoint[] {
  if (!activity.length) return [];
  const sorted = [...activity].sort((a, b) => a.day.localeCompare(b.day));
  const firstMs = Date.parse(`${sorted[0].day}T00:00:00Z`);
  const lastMs = Date.parse(`${sorted[sorted.length - 1].day}T00:00:00Z`);
  const spanDays =
    Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.max(1, Math.round((lastMs - firstMs) / 86_400_000) + 1)
      : sorted.length;

  if (spanDays <= 45) {
    return sorted.map((entry) => ({
      key: entry.day,
      label: entry.day.slice(5),
      count: entry.count,
    }));
  }

  const byMonth = new Map<string, number>();
  for (const entry of sorted) {
    const monthKey = entry.day.slice(0, 7);
    byMonth.set(monthKey, (byMonth.get(monthKey) ?? 0) + entry.count);
  }
  return Array.from(byMonth.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => {
      const monthIdx = Number(key.slice(5, 7)) - 1;
      const monthName = MONTH_NAMES[monthIdx] ?? key.slice(5, 7);
      return {
        key,
        label: `${monthName} ${key.slice(0, 4)}`,
        count,
      };
    });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

async function loadSafeImage(
  url: string | null | undefined
): Promise<HTMLImageElement | null> {
  if (!url) return null;
  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    let settled = false;
    const done = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => done(null), IMAGE_TIMEOUT_MS);
    el.crossOrigin = "anonymous";
    el.referrerPolicy = "no-referrer";
    el.onload = () => done(el.naturalWidth > 0 ? el : null);
    el.onerror = () => done(null);
    el.src = url;
  });

  if (!img) return null;

  try {
    const scratch = document.createElement("canvas");
    scratch.width = 2;
    scratch.height = 2;
    const sctx = scratch.getContext("2d");
    if (!sctx) return null;
    sctx.drawImage(img, 0, 0, 2, 2);
    scratch.toDataURL("image/png");
    return img;
  } catch {
    return null;
  }
}

function drawAvatar(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement | null,
  name: string,
  x: number,
  y: number,
  size: number
): void {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const r = size / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  if (img) {
    ctx.drawImage(img, x, y, size, size);
  } else {
    ctx.fillStyle = COLORS.pinkSoft;
    ctx.fillRect(x, y, size, size);
    const initial = (name.trim().charAt(0) || "?").toUpperCase();
    ctx.fillStyle = COLORS.pink;
    ctx.font = `600 ${Math.round(size * 0.46)}px ${FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initial, cx, cy + 1);
  }
  ctx.restore();

  ctx.strokeStyle = COLORS.pinkRing;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(cx, cy, r - 0.75, 0, Math.PI * 2);
  ctx.stroke();
}

async function waitForFonts(): Promise<void> {
  if (!("fonts" in document) || !document.fonts?.ready) return;
  await Promise.race([
    document.fonts.ready.catch(() => undefined),
    new Promise<void>((resolve) => window.setTimeout(resolve, 1200)),
  ]);
}

export async function renderCheckpointCardPng(
  input: CheckpointCardInput
): Promise<Blob> {
  await waitForFonts();

  const { item, checkpoint, yearLabel, scopeLabel, archetype } = input;
  const { stats, focus_author, top_authors_rich, top_sidekick } = checkpoint;

  const primaryVoice = focus_author ?? top_authors_rich[0] ?? null;

  const sidekickAvatarUrl = top_sidekick
    ? top_sidekick.mode === "sidekick"
      ? top_sidekick.partner.avatar_url
      : top_sidekick.primary.avatar_url
    : primaryVoice?.avatar_url ?? null;

  const topEmojis = stats.top_reactions.slice(0, 3);

  const [voiceImg, ...emojiImgs] = await Promise.all([
    loadSafeImage(sidekickAvatarUrl),
    ...topEmojis.map((reaction) =>
      reaction.emoji_id
        ? loadSafeImage(
            `https://cdn.discordapp.com/emojis/${reaction.emoji_id}.png?size=64`
          )
        : Promise.resolve(null)
    ),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize Canvas 2D context.");
  }

  // 1. Dark slate-ink ground + pink & sky radial accents
  ctx.fillStyle = COLORS.base;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  const roseGlow = ctx.createRadialGradient(140, 120, 20, 140, 120, 680);
  roseGlow.addColorStop(0, "rgba(139, 168, 156, 0.18)");
  roseGlow.addColorStop(1, "rgba(139, 168, 156, 0)");
  ctx.fillStyle = roseGlow;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  const skyGlow = ctx.createRadialGradient(940, 210, 20, 940, 210, 620);
  skyGlow.addColorStop(0, "rgba(96, 125, 113, 0.16)");
  skyGlow.addColorStop(1, "rgba(96, 125, 113, 0)");
  ctx.fillStyle = skyGlow;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  const bottomPlum = ctx.createRadialGradient(540, 1280, 40, 540, 1280, 760);
  bottomPlum.addColorStop(0, "rgba(45, 45, 45, 0.45)");
  bottomPlum.addColorStop(1, "rgba(25, 25, 25, 0)");
  ctx.fillStyle = bottomPlum;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  // 2. Outer flat glass frame (Wenku8 4px sharp radius, 1px hairline border)
  const pad = 48;
  const frameX = pad;
  const frameY = pad;
  const frameW = CARD_WIDTH - pad * 2;
  const frameH = CARD_HEIGHT - pad * 2;

  drawRoundedRect(ctx, frameX, frameY, frameW, frameH, 8);
  ctx.fillStyle = COLORS.panel;
  ctx.fill();
  ctx.strokeStyle = COLORS.edge;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const innerX = frameX + 48;
  const innerW = frameW - 96;
  let y = frameY + 54;

  // 3. Top header: kicker + scope pill
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.font = `600 20px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.pink;
  ctx.fillText(`CHECKPOINT · ${yearLabel.toUpperCase()}`, innerX, y + 18);

  // Scope pill on top-right (sky accent)
  ctx.font = `500 19px ${FONT_STACK}`;
  const pillText = truncateText(ctx, scopeLabel, 360);
  const pillTextW = ctx.measureText(pillText).width;
  const pillW = pillTextW + 32;
  const pillH = 38;
  const pillX = innerX + innerW - pillW;
  const pillY = y - 10;
  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 999);
  ctx.fillStyle = COLORS.skySoft;
  ctx.fill();
  ctx.strokeStyle = COLORS.skyRing;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = COLORS.sky;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(pillText, pillX + pillW / 2, pillY + pillH / 2 + 1);

  y += 66;

  // Server / DM / Author title
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const displayTitle = focus_author ? focus_author.display_name : item.name;
  ctx.font = `300 54px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.foreground;
  ctx.fillText(truncateText(ctx, displayTitle, innerW), innerX, y);

  y += 36;
  const spanLine =
    stats.first_timestamp && stats.last_timestamp
      ? dateSpan(stats.first_timestamp, stats.last_timestamp)
      : yearLabel;
  const subLine = focus_author ? `${item.name} · ${spanLine}` : spanLine;
  ctx.font = `400 22px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.faint;
  ctx.fillText(truncateText(ctx, subLine, innerW), innerX, y);

  y += 42;
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, y);
  ctx.lineTo(innerX + innerW, y);
  ctx.stroke();

  // 4. Hero block: total messages + archetype badge
  y += 36;
  ctx.font = `300 112px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.pink;
  ctx.fillText(fmt(stats.total), innerX, y + 88);

  ctx.font = `400 24px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.muted;
  ctx.fillText(
    stats.total === 1 ? "message archived" : "messages archived",
    innerX,
    y + 126
  );

  // Archetype badge block
  y += 154;
  const badgeH = 92;
  drawRoundedRect(ctx, innerX, y, innerW, badgeH, 10);
  ctx.fillStyle = COLORS.pinkSoft;
  ctx.fill();
  ctx.strokeStyle = COLORS.pinkRing;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.font = `600 16px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.pink;
  ctx.fillText("ARCHETYPE", innerX + 24, y + 32);

  ctx.font = `400 30px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.foreground;
  ctx.fillText(archetype.title, innerX + 24, y + 70);

  ctx.font = `400 20px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.muted;
  ctx.textAlign = "right";
  ctx.fillText(
    truncateText(ctx, archetype.evidence, innerW - 310),
    innerX + innerW - 24,
    y + 66
  );
  ctx.textAlign = "left";

  // 5. 2x2 Key stats grid
  const cardMetrics = buildCheckpointCardMetrics(checkpoint);
  y += badgeH + 28;
  const gap = 18;
  const tileW = (innerW - gap) / 2;
  const tileH = 122;

  cardMetrics.kpis.forEach((kpi, index) => {
    const col = index % 2;
    const row = Math.floor(index / 2);
    const tx = innerX + col * (tileW + gap);
    const ty = y + row * (tileH + gap);

    drawRoundedRect(ctx, tx, ty, tileW, tileH, 8);
    ctx.fillStyle = COLORS.tile;
    ctx.fill();
    ctx.strokeStyle = COLORS.hairline;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.font = `600 15px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.faint;
    ctx.fillText(kpi.label, tx + 22, ty + 32);

    ctx.font = `300 38px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.foreground;
    ctx.fillText(truncateText(ctx, kpi.value, tileW - 44), tx + 22, ty + 76);

    ctx.font = `400 17px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(truncateText(ctx, kpi.sub, tileW - 44), tx + 22, ty + 104);
  });

  // 6. Highlights strip: Home Turf / Trait + Duo / Main Character + Signature Reactions
  y += tileH * 2 + gap + 24;
  const highlightH = 128;
  const { leftHighlight, rightHighlight } = cardMetrics;

  drawRoundedRect(ctx, innerX, y, tileW, highlightH, 8);
  ctx.fillStyle = COLORS.tile;
  ctx.fill();
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `600 15px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.sky;
  ctx.fillText(leftHighlight.label, innerX + 22, y + 32);

  ctx.font = `400 30px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.foreground;
  ctx.fillText(
    truncateText(ctx, leftHighlight.value, tileW - 44),
    innerX + 22,
    y + 74
  );

  ctx.font = `400 18px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.muted;
  ctx.fillText(
    truncateText(ctx, leftHighlight.sub, tileW - 44),
    innerX + 22,
    y + 104
  );

  const rightTileX = innerX + tileW + gap;
  drawRoundedRect(ctx, rightTileX, y, tileW, highlightH, 8);
  ctx.fillStyle = COLORS.tile;
  ctx.fill();
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `600 15px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.pink;
  ctx.fillText(rightHighlight.label, rightTileX + 22, y + 32);

  const hasRightAvatar = Boolean(rightHighlight.showAvatar);
  if (hasRightAvatar) {
    drawAvatar(
      ctx,
      voiceImg,
      rightHighlight.avatarName ?? "?",
      rightTileX + 22,
      y + 48,
      56
    );
  }
  const rightTextX = hasRightAvatar ? rightTileX + 92 : rightTileX + 22;
  const rightTextMaxW = hasRightAvatar ? tileW - 112 : tileW - 44;

  ctx.font = `400 26px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.foreground;
  ctx.fillText(
    truncateText(ctx, rightHighlight.value, rightTextMaxW),
    rightTextX,
    y + 74
  );

  ctx.font = `400 17px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.muted;
  ctx.fillText(
    truncateText(ctx, rightHighlight.sub, rightTextMaxW),
    rightTextX,
    y + 102
  );

  // Top emojis strip
  y += highlightH + 18;
  const emojiStripH = 74;
  drawRoundedRect(ctx, innerX, y, innerW, emojiStripH, 8);
  ctx.fillStyle = COLORS.tile;
  ctx.fill();
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.font = `600 15px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.faint;
  ctx.fillText("SIGNATURE REACTIONS", innerX + 22, y + 42);

  if (topEmojis.length > 0) {
    let ex = innerX + 188;
    topEmojis.forEach((reaction, idx) => {
      const img = emojiImgs[idx] ?? null;
      if (img) {
        ctx.drawImage(img, ex, y + 19, 34, 34);
        ex += 44;
      } else {
        ctx.font = `400 26px ${FONT_STACK}`;
        ctx.fillStyle = COLORS.foreground;
        const label = reaction.emoji_id ? `:${reaction.emoji}:` : reaction.emoji;
        const clipped = truncateText(ctx, label, 120);
        ctx.fillText(clipped, ex, y + 46);
        ex += ctx.measureText(clipped).width + 10;
      }
      ctx.font = `500 20px ${FONT_STACK}`;
      ctx.fillStyle = COLORS.muted;
      const countText = compact(reaction.count);
      ctx.fillText(countText, ex, y + 44);
      ex += ctx.measureText(countText).width + 38;
    });
  } else {
    ctx.font = `400 19px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.faint;
    ctx.fillText("No reactions recorded in this range", innerX + 188, y + 43);
  }

  // 7. Mini sparkline bar strip
  const hasRound2Badge = Boolean(cardMetrics.round2Badge);
  y += emojiStripH + (hasRound2Badge ? 16 : 26);
  const sparkPoints = aggregateSparkline(stats.activity);
  const sparkH = hasRound2Badge ? 56 : 76;
  if (sparkPoints.length > 0) {
    const maxVal = Math.max(1, ...sparkPoints.map((p) => p.count));
    const barGap = sparkPoints.length > 24 ? 3 : 6;
    const barW = Math.max(
      4,
      (innerW - barGap * (sparkPoints.length - 1)) / sparkPoints.length
    );

    sparkPoints.forEach((point, idx) => {
      const ratio = point.count / maxVal;
      const bh = Math.max(4, Math.round(ratio * (sparkH - 8)));
      const bx = innerX + idx * (barW + barGap);
      const by = y + sparkH - bh;
      const isPeak = point.count === maxVal && maxVal > 0;
      drawRoundedRect(ctx, bx, by, barW, bh, 3);
      ctx.fillStyle = isPeak
        ? COLORS.pink
        : "rgba(139, 168, 156, 0.34)";
      ctx.fill();
    });
  }

  if (cardMetrics.round2Badge) {
    const r2Y = y + sparkH + 14;
    const r2H = 44;
    drawRoundedRect(ctx, innerX, r2Y, innerW, r2H, 8);
    ctx.fillStyle = COLORS.skySoft;
    ctx.fill();
    ctx.strokeStyle = COLORS.skyRing;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `600 14px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.sky;
    const labelText = cardMetrics.round2Badge.label;
    ctx.fillText(labelText, innerX + 20, r2Y + r2H / 2 + 1);
    const labelW = ctx.measureText(labelText).width;

    ctx.font = `500 18px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.foreground;
    ctx.textAlign = "right";
    ctx.fillText(
      truncateText(ctx, cardMetrics.round2Badge.value, innerW - labelW - 60),
      innerX + innerW - 20,
      r2Y + r2H / 2 + 1
    );
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }

  // 8. Footer watermark above hairline
  const footerY = frameY + frameH - 46;
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, footerY - 26);
  ctx.lineTo(innerX + innerW, footerY - 26);
  ctx.stroke();

  ctx.font = `400 18px ${MONO_STACK}`;
  ctx.fillStyle = COLORS.faint;
  ctx.textAlign = "left";
  ctx.fillText("discord-messages-exporter · local archive", innerX, footerY);

  ctx.textAlign = "right";
  ctx.fillText(`checkpoint ${yearLabel}`, innerX + innerW, footerY);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Canvas failed to encode PNG."));
      }
    }, "image/png");
  });
}

export function formatCheckpointSummaryText(
  input: CheckpointCardInput
): string {
  const { item, checkpoint, yearLabel, archetype } = input;
  const { stats, focus_author } = checkpoint;
  const { kpis, leftHighlight, rightHighlight, round2Badge } =
    buildCheckpointCardMetrics(checkpoint);
  const title = focus_author
    ? `${focus_author.display_name} in ${item.name}`
    : item.name;
  const formatTile = (t: CheckpointCardTile) => {
    const label = t.label.charAt(0) + t.label.slice(1).toLowerCase();
    return `• **${label}:** ${t.value} (${t.sub})`;
  };

  const lines: string[] = [
    `**Discord Checkpoint · ${yearLabel}** — ${title}`,
    `• **Messages:** ${fmt(stats.total)}`,
    `• **Archetype:** ${archetype.title} — ${archetype.evidence}`,
    ...kpis.map(formatTile),
    formatTile(leftHighlight),
    formatTile(rightHighlight),
  ];

  if (round2Badge) {
    const r2Label =
      round2Badge.label.charAt(0) + round2Badge.label.slice(1).toLowerCase();
    lines.push(`• **${r2Label}:** ${round2Badge.value}`);
  }

  if (stats.top_reactions.length > 0) {
    const emojis = stats.top_reactions
      .slice(0, 3)
      .map((r) => `${r.emoji_id ? `:${r.emoji}:` : r.emoji} ${compact(r.count)}`)
      .join(" · ");
    lines.push(`• **Signature reactions:** ${emojis}`);
  }

  return lines.join("\n");
}

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const lines: string[] = [];
  let current = "";
  const tokens = cleaned.split(/(\s+)/);

  for (const token of tokens) {
    if (!token) continue;
    const candidate = current ? `${current}${token}` : token.trimStart();
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current.trim()) {
      lines.push(current.trim());
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = truncateText(
          ctx,
          `${lines[maxLines - 1]} ${token.trim()}`,
          maxWidth
        );
        return lines;
      }
      current = token.trimStart();
    } else {
      // Single long word or CJK run: break by code points
      let chunk = "";
      for (const ch of Array.from(token)) {
        if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
          lines.push(chunk);
          if (lines.length >= maxLines) {
            lines[maxLines - 1] = truncateText(ctx, `${chunk}…`, maxWidth);
            return lines;
          }
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      current = chunk;
    }
  }

  if (current.trim() && lines.length < maxLines) {
    lines.push(current.trim());
  }
  return lines;
}

export async function renderSingleStatCardPng(
  input: SingleStatCardInput
): Promise<Blob> {
  await waitForFonts();

  const SIZE = 1080;
  const [primaryImg, secondaryImg] = await Promise.all([
    loadSafeImage(input.avatarUrl),
    loadSafeImage(input.secondaryAvatarUrl),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize Canvas 2D context.");
  }

  // Dark Ink ground + subtle radial accents
  ctx.fillStyle = COLORS.base;
  ctx.fillRect(0, 0, SIZE, SIZE);

  const topGlow = ctx.createRadialGradient(160, 140, 20, 160, 140, 620);
  topGlow.addColorStop(0, "rgba(139, 168, 156, 0.18)");
  topGlow.addColorStop(1, "rgba(139, 168, 156, 0)");
  ctx.fillStyle = topGlow;
  ctx.fillRect(0, 0, SIZE, SIZE);

  const cornerGlow = ctx.createRadialGradient(920, 880, 20, 920, 880, 560);
  cornerGlow.addColorStop(0, "rgba(96, 125, 113, 0.14)");
  cornerGlow.addColorStop(1, "rgba(96, 125, 113, 0)");
  ctx.fillStyle = cornerGlow;
  ctx.fillRect(0, 0, SIZE, SIZE);

  // Outer flat glass frame
  const pad = 56;
  const frameW = SIZE - pad * 2;
  const frameH = SIZE - pad * 2;
  drawRoundedRect(ctx, pad, pad, frameW, frameH, 8);
  ctx.fillStyle = COLORS.panel;
  ctx.fill();
  ctx.strokeStyle = COLORS.edge;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const innerX = pad + 56;
  const innerW = frameW - 112;
  let y = pad + 64;

  // Header kicker + optional badge pill
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.font = `600 20px ${FONT_STACK}`;
  ctx.fillStyle = COLORS.pink;
  ctx.fillText(truncateText(ctx, input.kicker.toUpperCase(), innerW - 240), innerX, y + 18);

  if (input.badge) {
    ctx.font = `600 17px ${FONT_STACK}`;
    const bText = truncateText(ctx, input.badge, 260);
    const bW = ctx.measureText(bText).width + 32;
    const bH = 38;
    const bX = innerX + innerW - bW;
    const bY = y - 10;
    drawRoundedRect(ctx, bX, bY, bW, bH, 999);
    ctx.fillStyle = COLORS.skySoft;
    ctx.fill();
    ctx.strokeStyle = COLORS.skyRing;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = COLORS.sky;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(bText, bX + bW / 2, bY + bH / 2 + 1);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }

  y += 66;
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, y);
  ctx.lineTo(innerX + innerW, y);
  ctx.stroke();

  y += 58;

  // Optional avatars (single or duo)
  const hasPrimaryAvatar = Boolean(input.avatarName || input.avatarUrl);
  const hasSecondaryAvatar = Boolean(
    input.secondaryAvatarName || input.secondaryAvatarUrl
  );

  if (hasPrimaryAvatar && hasSecondaryAvatar) {
    const avatarSize = 104;
    const gap = 56;
    const totalW = avatarSize * 2 + gap;
    const startX = innerX + (innerW - totalW) / 2;
    drawAvatar(ctx, primaryImg, input.avatarName ?? "?", startX, y, avatarSize);
    ctx.font = `400 38px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.pink;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("⇄", startX + avatarSize + gap / 2, y + avatarSize / 2 + 2);
    drawAvatar(
      ctx,
      secondaryImg,
      input.secondaryAvatarName ?? "?",
      startX + avatarSize + gap,
      y,
      avatarSize
    );
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    y += avatarSize + 44;
  } else if (hasPrimaryAvatar) {
    const avatarSize = 84;
    drawAvatar(ctx, primaryImg, input.avatarName ?? "?", innerX, y, avatarSize);
    if (input.avatarName) {
      ctx.font = `500 30px ${FONT_STACK}`;
      ctx.fillStyle = COLORS.foreground;
      ctx.fillText(
        truncateText(ctx, input.avatarName, innerW - avatarSize - 28),
        innerX + avatarSize + 24,
        y + 42
      );
      ctx.font = `400 20px ${FONT_STACK}`;
      ctx.fillStyle = COLORS.muted;
      ctx.fillText(
        truncateText(ctx, input.title, innerW - avatarSize - 28),
        innerX + avatarSize + 24,
        y + 74
      );
    }
    y += avatarSize + 44;
  }

  // Title (when not already placed beside single avatar)
  if (!hasPrimaryAvatar || hasSecondaryAvatar) {
    ctx.font = `500 32px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.muted;
    ctx.textAlign = hasSecondaryAvatar ? "center" : "left";
    const titleX = hasSecondaryAvatar ? innerX + innerW / 2 : innerX;
    ctx.fillText(truncateText(ctx, input.title, innerW), titleX, y);
    y += 48;
  }

  // Main value or quote block
  if (input.quote) {
    const quoteBoxY = y;
    const quoteBoxH = 320;
    drawRoundedRect(ctx, innerX, quoteBoxY, innerW, quoteBoxH, 10);
    ctx.fillStyle = COLORS.tile;
    ctx.fill();
    ctx.strokeStyle = COLORS.hairline;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Accent left bar
    ctx.fillStyle = COLORS.pink;
    ctx.fillRect(innerX + 24, quoteBoxY + 28, 4, quoteBoxH - 56);

    ctx.textAlign = "left";
    ctx.font = `400 34px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.foreground;
    const lines = wrapCanvasLines(ctx, `“${input.quote}”`, innerW - 76, 6);
    lines.forEach((line, idx) => {
      ctx.fillText(line, innerX + 48, quoteBoxY + 68 + idx * 46);
    });

    y = quoteBoxY + quoteBoxH + 42;
    if (input.value) {
      ctx.font = `600 24px ${FONT_STACK}`;
      ctx.fillStyle = COLORS.pink;
      ctx.fillText(truncateText(ctx, input.value, innerW), innerX, y);
      y += 38;
    }
  } else {
    ctx.textAlign = hasSecondaryAvatar ? "center" : "left";
    const valX = hasSecondaryAvatar ? innerX + innerW / 2 : innerX;
    const valueFontSize = input.value.length > 18 ? 64 : input.value.length > 10 ? 84 : 108;
    ctx.font = `300 ${valueFontSize}px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.pink;
    ctx.fillText(
      truncateText(ctx, input.value, innerW),
      valX,
      y + Math.round(valueFontSize * 0.85)
    );
    y += Math.round(valueFontSize * 1.15) + 18;
  }

  if (input.subtitle) {
    ctx.textAlign = hasSecondaryAvatar ? "center" : "left";
    const subX = hasSecondaryAvatar ? innerX + innerW / 2 : innerX;
    ctx.font = `400 24px ${FONT_STACK}`;
    ctx.fillStyle = COLORS.muted;
    const subLines = wrapCanvasLines(ctx, input.subtitle, innerW, 2);
    subLines.forEach((line, idx) => {
      ctx.fillText(line, subX, y + idx * 34);
    });
  }

  // Footer watermark
  const footerY = pad + frameH - 48;
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, footerY - 28);
  ctx.lineTo(innerX + innerW, footerY - 28);
  ctx.stroke();

  ctx.font = `400 18px ${MONO_STACK}`;
  ctx.fillStyle = COLORS.faint;
  ctx.textAlign = "left";
  ctx.fillText(
    truncateText(
      ctx,
      input.footerLeft ?? "discord-messages-exporter · local archive",
      innerW * 0.65
    ),
    innerX,
    footerY
  );

  ctx.textAlign = "right";
  ctx.fillText(
    truncateText(ctx, input.footerRight ?? "checkpoint", innerW * 0.35),
    innerX + innerW,
    footerY
  );

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Canvas failed to encode PNG."));
      }
    }, "image/png");
  });
}
