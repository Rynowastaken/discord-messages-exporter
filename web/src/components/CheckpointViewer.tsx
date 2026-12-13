import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties, ReactNode, TouchEvent } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Award,
  Calendar,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Download,
  FileText,
  Flame,
  Image as ImageIcon,
  LayoutGrid,
  Link2,
  MessagesSquare,
  Moon,
  Pause,
  Play,
  Presentation,
  Reply,
  RotateCcw,
  Shuffle,
  Sparkles,
  Sun,
  Trophy,
  Zap,
} from "lucide-react";
import RelationMap from "../charts/RelationMap";
import Avatar from "./Avatar";
import MessageMarkdown from "./MessageMarkdown";
import SelectMenu from "./SelectMenu";
import {
  aggregateSparkline,
  buildCheckpointCardMetrics,
  evaluateArchetype,
  formatCheckpointSummaryText,
  renderCheckpointCardPng,
  renderSingleStatCardPng,
  type SingleStatCardInput,
} from "../lib/checkpointCardCanvas";
import { messageTimestamp } from "../lib/exportView";
import { compact, dateSpan, duration, fmt, shortDate } from "../lib/format";
import type {
  CheckpointArchetypeId,
  CheckpointAuthor,
  CheckpointChannelStatus,
  CheckpointData,
  CheckpointEra,
  CheckpointTimeRecords,
  ExportSummary,
  SelectOption,
} from "../types";
import "../styles/checkpoint.css";

export interface CheckpointViewerProps {
  mode: "live" | "shared";
  item: ExportSummary;
  checkpoint: CheckpointData | null;
  availableYears: number[];
  authorOptions: SelectOption[];
  selectedYear: number | null | undefined;
  selectedAuthor: string;
  onYearChange: (year: number | null) => void;
  onAuthorChange: (authorId: string) => void;
  singleAuthorExport?: boolean;
  checkpointLoading?: boolean;
  checkpointError?: string | null;
  exportId?: string;
  header?: ReactNode;
  extraShareActions?: ReactNode;
}

type ViewMode = "story" | "grid";
type HighlightTab = "longest" | "first" | "last" | "most_reacted";
type CardAspect = "portrait" | "landscape";
type VolumeChartMode = "sparkline" | "calendar";

type SlideId =
  | "cover"
  | "volume"
  | "narrative"
  | "channels"
  | "voices"
  | "awards"
  | "dynamics"
  | "emojis"
  | "language_rituals"
  | "archetype"
  | "records_board"
  | "capsule"
  | "share";

interface SlideDef {
  id: SlideId;
  title: string;
  wide?: boolean;
}

const AUTO_ADVANCE_MS = 7000;

const HEATMAP_MONTHS = [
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

function channelStatusLabel(status: CheckpointChannelStatus): string {
  switch (status) {
    case "rising":
      return "Rising";
    case "fading":
      return "Fading";
    case "dormant":
      return "Dormant";
    case "single-month":
      return "One-month";
    case "steady":
    default:
      return "Steady";
  }
}

function eraToneLabel(tone: CheckpointEra["tone"]): string {
  switch (tone) {
    case "genesis":
      return "Genesis";
    case "boom":
      return "Boom";
    case "peak":
      return "Peak";
    case "quiet":
      return "Quiet";
    case "resurgence":
      return "Resurgence";
    case "steady":
    default:
      return "Steady";
  }
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

function pct(ratio: number): string {
  return `${Math.round(Math.max(0, ratio) * 100)}%`;
}

function formatHour(hour: number): string {
  const normalized = ((Math.round(hour) % 24) + 24) % 24;
  return `${String(normalized).padStart(2, "0")}:00`;
}

function formatDrought(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  if (days >= 1) {
    const hours = Math.floor((seconds % 86400) / 3600);
    return hours > 0 ? `${fmt(days)}d ${hours}h` : `${fmt(days)}d`;
  }
  return duration(seconds);
}

function weekendPersonaLabel(
  persona: CheckpointTimeRecords["weekend_persona"]
): string {
  switch (persona) {
    case "weekend-warrior":
      return "Weekend Warrior";
    case "weekday-grinder":
      return "Weekday Grinder";
    case "always-on":
    default:
      return "Always On";
  }
}

function parseSleepWindow(
  windowText: string | null | undefined
): { start: number; end: number } | null {
  if (!windowText) return null;
  const match = windowText.match(/(\d{1,2}):\d{2}\s*[–-]\s*(\d{1,2}):\d{2}/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start: ((start % 24) + 24) % 24, end: ((end % 24) + 24) % 24 };
}

function isHourInSleepWindow(
  hour: number,
  startHour: number,
  endHour: number
): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

const DISCORD_TOKEN_RE =
  /<(?:a?:[A-Za-z0-9_~]+:\d+|(?:@!?|@&|#)\d+|t:-?\d+(?::[tTdDfFR])?|https?:\/\/[^\s>]+)>/g;

const TRAILING_PARTIAL_TOKEN_RE =
  /\s*<(?:a?:[A-Za-z0-9_~]*(?::\d*)?|(?:@!?|@&|#)\d*|t:-?\d*(?::[tTdDfFR]?)?)$/;

function tokenVisualWeight(token: string): number {
  if (/^<a?:/.test(token)) return 4;
  if (/^<https?:\/\//i.test(token)) return Math.max(1, token.length - 2);
  return 10;
}

function excerpt(text: string, maxLen = 220): string {
  let cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";

  let truncated = false;
  if (TRAILING_PARTIAL_TOKEN_RE.test(cleaned)) {
    cleaned = cleaned.replace(TRAILING_PARTIAL_TOKEN_RE, "").trimEnd();
    truncated = true;
  }

  let result = "";
  let used = 0;
  let lastIndex = 0;
  DISCORD_TOKEN_RE.lastIndex = 0;

  const appendPlain = (chunk: string): boolean => {
    if (!chunk) return true;
    const chars = Array.from(chunk);
    if (used + chars.length <= maxLen) {
      result += chunk;
      used += chars.length;
      return true;
    }
    const remaining = Math.max(0, maxLen - used);
    if (remaining > 0) {
      result += chars.slice(0, remaining).join("");
      used = maxLen;
    }
    truncated = true;
    return false;
  };

  let match: RegExpExecArray | null;
  while ((match = DISCORD_TOKEN_RE.exec(cleaned)) !== null) {
    if (!appendPlain(cleaned.slice(lastIndex, match.index))) {
      lastIndex = cleaned.length;
      break;
    }

    const token = match[0];
    const weight = tokenVisualWeight(token);
    if (used + weight > maxLen && result.length > 0) {
      truncated = true;
      lastIndex = cleaned.length;
      break;
    }

    result += token;
    used += weight;
    lastIndex = match.index + token.length;
  }

  if (lastIndex < cleaned.length) {
    appendPlain(cleaned.slice(lastIndex));
  }

  return truncated ? `${result.trimEnd()}…` : result;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function CheckpointEmoji({
  emoji,
  emojiId,
  size = 64,
}: {
  emoji: string;
  emojiId: string | null;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [emojiId]);

  if (emojiId && !failed) {
    return (
      <img
        className="cp-emoji-img"
        src={`https://cdn.discordapp.com/emojis/${emojiId}.png?size=${size}`}
        alt={emoji}
        title={`:${emoji}:`}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="cp-emoji-text">
      {emojiId ? `:${emoji}:` : emoji}
    </span>
  );
}

function ArchetypeIcon({ id }: { id: CheckpointArchetypeId }) {
  const props = { size: 22, strokeWidth: 1.5, "aria-hidden": true as const };
  switch (id) {
    case "night-owl":
      return <Moon {...props} />;
    case "code-crafter":
      return <Code2 {...props} />;
    case "link-curator":
      return <Link2 {...props} />;
    case "media-vault":
      return <ImageIcon {...props} />;
    case "thread-starter":
      return <Reply {...props} />;
    case "essayist":
      return <FileText {...props} />;
    case "town-square":
      return <MessagesSquare {...props} />;
    case "steady-signal":
    default:
      return <Activity {...props} />;
  }
}

interface SparkPoint {
  key: string;
  label: string;
  count: number;
}

const ActivitySparkline = memo(function ActivitySparkline({
  sparkline,
  maxCount,
  peakPoint,
}: {
  sparkline: SparkPoint[];
  maxCount: number;
  peakPoint: SparkPoint | null;
}) {
  const [activeSparkIndex, setActiveSparkIndex] = useState<number | null>(null);

  useEffect(() => {
    setActiveSparkIndex(null);
  }, [sparkline]);

  const hoveredPoint =
    activeSparkIndex !== null ? sparkline[activeSparkIndex] ?? null : null;
  const readout = hoveredPoint ?? peakPoint;
  const svgWidth = 560;
  const svgHeight = 96;
  const barGap = sparkline.length > 24 ? 2 : 5;
  const barWidth = sparkline.length
    ? Math.max(
        4,
        (svgWidth - barGap * (sparkline.length - 1)) / sparkline.length
      )
    : 0;

  return (
    <div className="cp-sparkline-block">
      <div className="cp-sparkline-head">
        <span>Activity over time</span>
        <span className="cp-sparkline-readout">
          {readout
            ? `${readout.label}: ${fmt(readout.count)} ${
                readout.count === 1 ? "message" : "messages"
              }${readout === peakPoint && !hoveredPoint ? " (peak)" : ""}`
            : "—"}
        </span>
      </div>
      <svg
        className="cp-sparkline-svg"
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        role="img"
        aria-label="Activity sparkline"
        onMouseLeave={() => setActiveSparkIndex(null)}
      >
        {sparkline.map((point, idx) => {
          const height = Math.max(
            4,
            Math.round((point.count / maxCount) * (svgHeight - 8))
          );
          const x = idx * (barWidth + barGap);
          const y = svgHeight - height;
          const isPeak = point.count === maxCount;
          const isFocused = activeSparkIndex === idx;
          return (
            <rect
              key={point.key}
              x={x}
              y={y}
              width={barWidth}
              height={height}
              rx={2}
              className={`cp-spark-bar${
                isPeak ? " cp-spark-bar--peak" : ""
              }${isFocused ? " cp-spark-bar--active" : ""}`}
              tabIndex={0}
              aria-label={`${point.label}: ${fmt(point.count)} messages`}
              onMouseEnter={() => setActiveSparkIndex(idx)}
              onFocus={() => setActiveSparkIndex(idx)}
              onBlur={() => setActiveSparkIndex(null)}
            />
          );
        })}
      </svg>
      <p className="sr-only">
        Activity spans {sparkline.length} intervals; peak was{" "}
        {peakPoint
          ? `${peakPoint.label} with ${fmt(peakPoint.count)} messages`
          : "unavailable"}
        .
      </p>
    </div>
  );
});

const CalendarHeatmap = memo(function CalendarHeatmap({
  days,
}: {
  days: Array<[string, number]>;
}) {
  const [hovered, setHovered] = useState<{ day: string; count: number } | null>(
    null
  );

  useEffect(() => {
    setHovered(null);
  }, [days]);

  const model = useMemo(() => {
    if (!days.length) return null;
    const countByDay = new Map<string, number>();
    let peakDay = days[0][0];
    let peakCount = days[0][1];
    const positiveCounts: number[] = [];

    for (const [day, count] of days) {
      countByDay.set(day, (countByDay.get(day) ?? 0) + count);
    }
    const sortedKeys = Array.from(countByDay.keys()).sort();
    for (const k of sortedKeys) {
      const c = countByDay.get(k) ?? 0;
      if (c > 0) positiveCounts.push(c);
      if (c > peakCount) {
        peakCount = c;
        peakDay = k;
      }
    }

    positiveCounts.sort((a, b) => a - b);
    const q1 =
      positiveCounts[Math.floor(positiveCounts.length * 0.25)] ?? 1;
    const q2 =
      positiveCounts[Math.floor(positiveCounts.length * 0.5)] ?? Math.max(2, q1);
    const q3 =
      positiveCounts[Math.floor(positiveCounts.length * 0.75)] ?? Math.max(3, q2);

    const levelFor = (count: number): 0 | 1 | 2 | 3 | 4 => {
      if (count <= 0) return 0;
      if (positiveCounts.length < 4) {
        const r = count / Math.max(1, peakCount);
        if (r >= 0.75) return 4;
        if (r >= 0.5) return 3;
        if (r >= 0.25) return 2;
        return 1;
      }
      if (count >= q3) return 4;
      if (count >= q2) return 3;
      if (count >= q1) return 2;
      return 1;
    };

    const firstKey = sortedKeys[0];
    const lastKey = sortedKeys[sortedKeys.length - 1];
    const firstMs = Date.parse(`${firstKey}T00:00:00Z`);
    const lastMs = Date.parse(`${lastKey}T00:00:00Z`);
    if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return null;

    // Cap visible window to latest 53 weeks (371 days) for crisp layout
    const maxWindowStartMs = lastMs - 370 * 86_400_000;
    const truncated = firstMs < maxWindowStartMs;
    const rawStartDate = new Date(truncated ? maxWindowStartMs : firstMs);
    // Align start back to Sunday
    const startDow = rawStartDate.getUTCDay();
    const startMs = rawStartDate.getTime() - startDow * 86_400_000;

    // Align end forward to Saturday
    const endDate = new Date(lastMs);
    const endDow = endDate.getUTCDay();
    const gridEndMs = lastMs + (6 - endDow) * 86_400_000;

    const cells: Array<{
      day: string;
      count: number;
      level: 0 | 1 | 2 | 3 | 4;
      isPeak: boolean;
      outOfRange: boolean;
    }> = [];
    const monthLabels: Array<{ col: number; label: string }> = [];
    let lastMonth = -1;

    let col = 0;
    for (let ms = startMs; ms <= gridEndMs; ms += 86_400_000) {
      const d = new Date(ms);
      const iso = d.toISOString().slice(0, 10);
      const dow = d.getUTCDay();
      if (dow === 0) {
        const m = d.getUTCMonth();
        if (m !== lastMonth) {
          monthLabels.push({ col, label: HEATMAP_MONTHS[m] });
          lastMonth = m;
        }
        col += 1;
      }
      const outOfRange = ms < (truncated ? maxWindowStartMs : firstMs) || ms > lastMs;
      const count = outOfRange ? 0 : (countByDay.get(iso) ?? 0);
      cells.push({
        day: iso,
        count,
        level: outOfRange ? 0 : levelFor(count),
        isPeak: !outOfRange && iso === peakDay && count > 0,
        outOfRange,
      });
    }

    return {
      cells,
      weeks: Math.max(1, Math.ceil(cells.length / 7)),
      monthLabels,
      peak: { day: peakDay, count: peakCount },
      truncated,
    };
  }, [days]);

  if (!model) return null;

  const readout = hovered ?? model.peak;

  return (
    <div className="cp-heatmap-block">
      <div className="cp-sparkline-head">
        <span>
          Daily activity calendar
          {model.truncated ? " · latest 53 weeks" : ""}
        </span>
        <span className="cp-sparkline-readout">
          {readout
            ? `${shortDate(readout.day)}: ${fmt(readout.count)} ${
                readout.count === 1 ? "message" : "messages"
              }${!hovered ? " (peak)" : ""}`
            : "—"}
        </span>
      </div>

      <div
        className="cp-heatmap-scroll"
        onMouseLeave={() => setHovered(null)}
      >
        <div
          className="cp-heatmap-months"
          style={{ "--cp-hm-weeks": model.weeks } as CSSProperties}
          aria-hidden="true"
        >
          {model.monthLabels.map((m) => (
            <span
              key={`${m.col}-${m.label}`}
              className="cp-heatmap-month"
              style={{ gridColumnStart: m.col + 1 }}
            >
              {m.label}
            </span>
          ))}
        </div>

        <div
          className="cp-heatmap-grid"
          style={{ "--cp-hm-weeks": model.weeks } as CSSProperties}
          role="grid"
          aria-label="Daily activity calendar heatmap"
        >
          {model.cells.map((cell) => (
            <button
              key={cell.day}
              type="button"
              className={`cp-heatmap-cell${
                cell.isPeak ? " cp-heatmap-cell--peak" : ""
              }${cell.outOfRange ? " cp-heatmap-cell--pad" : ""}`}
              data-level={cell.level}
              disabled={cell.outOfRange}
              tabIndex={cell.outOfRange ? -1 : 0}
              aria-label={`${cell.day}: ${fmt(cell.count)} messages`}
              title={`${cell.day}: ${fmt(cell.count)} messages`}
              onMouseEnter={() =>
                !cell.outOfRange &&
                setHovered({ day: cell.day, count: cell.count })
              }
              onFocus={() =>
                !cell.outOfRange &&
                setHovered({ day: cell.day, count: cell.count })
              }
              onBlur={() => setHovered(null)}
            />
          ))}
        </div>
      </div>

      <div className="cp-heatmap-legend" aria-hidden="true">
        <span>Less</span>
        {[0, 1, 2, 3, 4].map((lvl) => (
          <span key={lvl} className="cp-heatmap-swatch" data-level={lvl} />
        ))}
        <span>More</span>
      </div>
    </div>
  );
});

const ChatDnaRadar = memo(function ChatDnaRadar({
  axes,
}: {
  axes: Array<{ key: string; label: string; value: number }>;
}) {
  const items = axes.slice(0, 5);
  if (items.length < 3) return null;

  const size = 240;
  const cx = size / 2;
  const cy = size / 2 + 4;
  const radius = 74;
  const rings = [0.33, 0.66, 1];

  const pointAt = (index: number, scale: number) => {
    const angle = -Math.PI / 2 + (index / items.length) * Math.PI * 2;
    return {
      x: cx + Math.cos(angle) * radius * scale,
      y: cy + Math.sin(angle) * radius * scale,
    };
  };

  const polygonPoints = items
    .map((axis, idx) => {
      const clamped = Math.max(8, Math.min(100, axis.value)) / 100;
      const pt = pointAt(idx, clamped);
      return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <div className="cp-subpanel cp-dna-radar">
      <div className="cp-dna-radar-head">
        <span className="cp-stat-label">Chat DNA</span>
        <span className="cp-stat-sub">5-axis behavioral profile</span>
      </div>
      <svg
        className="cp-dna-radar-svg"
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={`Chat DNA radar: ${items
          .map((a) => `${a.label} ${Math.round(a.value)}`)
          .join(", ")}`}
      >
        {rings.map((ring) => {
          const pts = items
            .map((_, idx) => {
              const p = pointAt(idx, ring);
              return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
            })
            .join(" ");
          return (
            <polygon key={ring} points={pts} className="cp-dna-grid-ring" />
          );
        })}

        {items.map((axis, idx) => {
          const outer = pointAt(idx, 1);
          const labelPt = pointAt(idx, 1.24);
          return (
            <g key={axis.key}>
              <line
                x1={cx}
                y1={cy}
                x2={outer.x}
                y2={outer.y}
                className="cp-dna-axis"
              />
              <text
                x={labelPt.x}
                y={labelPt.y}
                textAnchor="middle"
                dominantBaseline="middle"
                className="cp-dna-label"
              >
                {axis.label}
              </text>
            </g>
          );
        })}

        <polygon points={polygonPoints} className="cp-dna-shape" />

        {items.map((axis, idx) => {
          const clamped = Math.max(8, Math.min(100, axis.value)) / 100;
          const pt = pointAt(idx, clamped);
          return (
            <circle
              key={`${axis.key}-dot`}
              cx={pt.x}
              cy={pt.y}
              r={3.2}
              className="cp-dna-dot"
            />
          );
        })}
      </svg>
    </div>
  );
});

const ChronotypeStrip = memo(function ChronotypeStrip({
  hourlyCounts,
  peakHour,
  sleepWindowLabel,
  sleepStart,
  sleepEnd,
  label,
  peakWindow,
  timezoneLabel,
}: {
  hourlyCounts: number[];
  peakHour: number;
  sleepWindowLabel: string | null;
  sleepStart: number | null;
  sleepEnd: number | null;
  label: string;
  peakWindow: string | null;
  timezoneLabel: string;
}) {
  const maxVal = Math.max(1, ...hourlyCounts);

  return (
    <div className="cp-subpanel cp-clock-24">
      <div className="cp-clock-24-head">
        <div>
          <span className="cp-stat-label">
            24-hour circadian rhythm · {timezoneLabel}
          </span>
          <strong className="cp-clock-24-title">
            {label}
            {peakWindow ? ` · peak ${peakWindow}` : ""}
          </strong>
        </div>
        {sleepWindowLabel ? (
          <span className="cp-pill">
            <Moon size={12} strokeWidth={1.5} aria-hidden="true" />
            Sleep window {sleepWindowLabel}
          </span>
        ) : null}
      </div>
      <div
        className="cp-clock-24-bars"
        role="img"
        aria-label={`Hourly activity across 24 hours, peaking at ${formatHour(peakHour)}`}
      >
        {hourlyCounts.map((count, hour) => {
          const heightPct = Math.max(6, Math.round((count / maxVal) * 100));
          const isPeak = hour === peakHour && count > 0;
          const isSleep =
            sleepStart !== null &&
            sleepEnd !== null &&
            isHourInSleepWindow(hour, sleepStart, sleepEnd);
          return (
            <div
              key={hour}
              className={`cp-clock-24-col${
                isPeak ? " cp-clock-24-col--peak" : ""
              }${isSleep ? " cp-clock-24-col--sleep" : ""}`}
              title={`${formatHour(hour)}: ${fmt(count)} messages`}
            >
              <div className="cp-clock-24-track">
                <div
                  className="cp-clock-24-fill"
                  style={{ height: `${heightPct}%` }}
                />
              </div>
              {hour % 6 === 0 ? (
                <span className="cp-clock-24-tick">
                  {String(hour).padStart(2, "0")}
                </span>
              ) : (
                <span className="cp-clock-24-tick" aria-hidden="true" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

function AuthorMiniRow({
  author,
  meta,
}: {
  author: CheckpointAuthor;
  meta: string;
}) {
  return (
    <li className="cp-mini-author-row">
      <div className="cp-voice-avatar">
        <Avatar src={author.avatar_url} name={author.display_name} round />
      </div>
      <span className="cp-mini-author-name">{author.display_name}</span>
      <span className="cp-mini-author-meta">{meta}</span>
    </li>
  );
}

export default function CheckpointViewer({
  mode,
  item,
  checkpoint,
  availableYears,
  authorOptions,
  selectedYear,
  selectedAuthor,
  onYearChange,
  onAuthorChange,
  singleAuthorExport = false,
  checkpointLoading = false,
  checkpointError = null,
  exportId,
  header,
  extraShareActions,
}: CheckpointViewerProps) {
  // Story UI state
  const [viewMode, setViewMode] = useState<ViewMode>("story");
  const [slide, setSlide] = useState(0);
  const [reducedMotion, setReducedMotion] = useState<boolean>(
    prefersReducedMotion
  );
  const [playing, setPlaying] = useState<boolean>(() => !prefersReducedMotion());
  const [highlightTab, setHighlightTab] = useState<HighlightTab>("longest");
  const [volumeChartMode, setVolumeChartMode] =
    useState<VolumeChartMode>("sparkline");
  const [selectedEraId, setSelectedEraId] = useState<string | null>(null);
  const [gemIndex, setGemIndex] = useState<number | null>(null);
  const [snappingKey, setSnappingKey] = useState<string | null>(null);
  const [cardAspect, setCardAspect] = useState<CardAspect>("portrait");
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const activeSlides = useMemo<SlideDef[]>(() => {
    const slides: SlideDef[] = [
      { id: "cover", title: "Opening" },
      { id: "volume", title: "Volume & Rhythm" },
    ];

    const arcs = checkpoint?.narrative_arcs;
    if (
      arcs &&
      (arcs.eras.length > 0 ||
        arcs.channel_lifecycle.length > 0 ||
        arcs.cohorts.length > 0 ||
        arcs.returning_legends.length > 0)
    ) {
      slides.push({ id: "narrative", title: "Narrative Arcs", wide: true });
    }

    slides.push(
      { id: "channels", title: "Top Channels" },
      { id: "voices", title: "Top Voices & Sidekick", wide: true },
      { id: "awards", title: "Server Awards", wide: true },
      { id: "dynamics", title: "Conversation Dynamics", wide: true },
      { id: "emojis", title: "Emojis & Signature Words" }
    );

    const lang = checkpoint?.language;
    const rit = checkpoint?.rituals;
    const hasLang = Boolean(
      lang &&
        (lang.inside_jokes.length > 0 ||
          lang.copypastas.length > 0 ||
          lang.question_answer_latency !== null ||
          lang.code_switch.text_messages > 0 ||
          lang.sentiment_monthly.length > 0)
    );
    const hasRituals = Boolean(
      rit &&
        (rit.daily_greetings.morning_count > 0 ||
          rit.daily_greetings.night_count > 0 ||
          rit.weekly_ritual_hour !== null ||
          rit.author_streaks.length > 0 ||
          rit.always_online.length > 0)
    );
    if (hasLang || hasRituals) {
      slides.push({
        id: "language_rituals",
        title: "Language & Rituals",
        wide: true,
      });
    }

    slides.push({ id: "archetype", title: "Archetype & Highlight" });

    const board = checkpoint?.records_board;
    if (board && (board.records.length > 0 || board.closest_races.length > 0)) {
      slides.push({ id: "records_board", title: "Records Board", wide: true });
    }

    slides.push(
      { id: "capsule", title: "Records & Time Capsule", wide: true },
      { id: "share", title: "Shareable Summary Card", wide: true }
    );

    return slides;
  }, [checkpoint]);

  const slideCount = activeSlides.length;
  const safeSlide = Math.min(slide, Math.max(0, slideCount - 1));

  useEffect(() => {
    setSlide((current) => Math.min(current, Math.max(0, slideCount - 1)));
  }, [slideCount]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => {
      setReducedMotion(mq.matches);
      if (mq.matches) setPlaying(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    setSelectedEraId(null);
    setGemIndex(null);
    if (!checkpoint) return;
    if (checkpoint.highlights.longest?.content.trim()) {
      setHighlightTab("longest");
    } else if (checkpoint.content_gems?.most_reacted) {
      setHighlightTab("most_reacted");
    } else if (checkpoint.highlights.first) {
      setHighlightTab("first");
    } else if (checkpoint.highlights.last) {
      setHighlightTab("last");
    }
  }, [checkpoint]);

  useEffect(() => {
    if (
      viewMode !== "story" ||
      !playing ||
      reducedMotion ||
      !checkpoint ||
      checkpoint.stats.total === 0 ||
      safeSlide >= slideCount - 1
    ) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setSlide((current) => {
        const next = Math.min(slideCount - 1, current + 1);
        if (next === slideCount - 1) setPlaying(false);
        return next;
      });
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(timer);
  }, [viewMode, playing, reducedMotion, checkpoint, safeSlide, slideCount]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const goToSlide = useCallback(
    (index: number, pauseAuto = true) => {
      const clamped = Math.max(0, Math.min(slideCount - 1, index));
      setSlide(clamped);
      if (pauseAuto || clamped === slideCount - 1) {
        setPlaying(false);
      }
    },
    [slideCount]
  );

  const nextSlide = useCallback(() => {
    setPlaying(false);
    setSlide((current) => (current >= slideCount - 1 ? 0 : current + 1));
  }, [slideCount]);

  const prevSlide = useCallback(() => {
    setPlaying(false);
    setSlide((current) => Math.max(0, current - 1));
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const activeEl = document.activeElement;
      const tag = activeEl?.tagName ?? "";
      const inEditable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        (activeEl instanceof HTMLElement && activeEl.isContentEditable);
      if (inEditable || event.ctrlKey || event.metaKey || event.altKey) return;

      if (event.key === "g" || event.key === "G") {
        event.preventDefault();
        setPlaying(false);
        setViewMode((current) => (current === "story" ? "grid" : "story"));
        return;
      }

      if (viewMode !== "story") return;

      if (event.key === "ArrowRight") {
        event.preventDefault();
        nextSlide();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        prevSlide();
      } else if (event.key === " " && tag !== "BUTTON" && tag !== "A") {
        event.preventDefault();
        if (!reducedMotion) {
          setPlaying((current) => {
            if (!current && safeSlide === slideCount - 1) {
              setSlide(0);
              return true;
            }
            return !current;
          });
        }
      } else if (/^[1-9]$/.test(event.key)) {
        event.preventDefault();
        goToSlide(Number(event.key) - 1, true);
      } else if (event.key === "0") {
        event.preventDefault();
        goToSlide(slideCount - 1, true);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    viewMode,
    nextSlide,
    prevSlide,
    goToSlide,
    reducedMotion,
    safeSlide,
    slideCount,
  ]);

  const archetype = useMemo(
    () => (checkpoint ? evaluateArchetype(checkpoint) : null),
    [checkpoint]
  );

  const sparkline = useMemo(
    () => (checkpoint ? aggregateSparkline(checkpoint.stats.activity) : []),
    [checkpoint]
  );

  const sparklineSummary = useMemo(() => {
    const maxCount = Math.max(1, ...sparkline.map((p) => p.count));
    const peakPoint = sparkline.reduce<(typeof sparkline)[number] | null>(
      (best, point) => (!best || point.count > best.count ? point : best),
      null
    );
    return { maxCount, peakPoint };
  }, [sparkline]);

  const cardMetrics = useMemo(
    () => (checkpoint ? buildCheckpointCardMetrics(checkpoint) : null),
    [checkpoint]
  );

  const heatmapDays = useMemo<Array<[string, number]>>(() => {
    if (!checkpoint) return [];
    if (checkpoint.calendar_heatmap?.days?.length) {
      return checkpoint.calendar_heatmap.days;
    }
    return checkpoint.stats.activity.map((d) => [d.day, d.count]);
  }, [checkpoint]);

  const gemPool = useMemo<
    Array<{
      id: string;
      label: string;
      author: string;
      meta: string;
      content: string;
    }>
  >(() => {
    if (!checkpoint) return [];
    if (checkpoint.memory_gems && checkpoint.memory_gems.length > 0) {
      return checkpoint.memory_gems.map((gem, idx) => ({
        id: `gem-${idx}-${gem.message.id}`,
        label: gem.label,
        author: gem.message.author_name,
        meta: [
          messageTimestamp(gem.message.timestamp),
          gem.channel_name ? `#${gem.channel_name}` : null,
          gem.reaction_count > 0 ? `${fmt(gem.reaction_count)} reactions` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        content: gem.message.content,
      }));
    }
    const fallback: Array<{
      id: string;
      label: string;
      author: string;
      meta: string;
      content: string;
    }> = [];
    const seen = new Set<string>();
    const pushMsg = (
      label: string,
      msg: { id: string; author_name: string; timestamp: string; content: string } | null | undefined,
      meta: string
    ) => {
      if (!msg || !msg.content.trim() || seen.has(msg.id)) return;
      seen.add(msg.id);
      fallback.push({
        id: msg.id,
        label,
        author: msg.author_name,
        meta,
        content: msg.content,
      });
    };
    const mr = checkpoint.content_gems?.most_reacted;
    if (mr) {
      pushMsg(
        "Most Reacted",
        mr,
        `${fmt(mr.reaction_count)} reactions · ${messageTimestamp(mr.timestamp)}`
      );
    }
    if (checkpoint.highlights.longest) {
      pushMsg(
        "Longest Message",
        checkpoint.highlights.longest,
        `${fmt(checkpoint.highlights.longest.length)} characters`
      );
    }
    if (checkpoint.highlights.first) {
      pushMsg(
        "First Message",
        checkpoint.highlights.first,
        messageTimestamp(checkpoint.highlights.first.timestamp)
      );
    }
    if (checkpoint.highlights.last) {
      pushMsg(
        "Latest Message",
        checkpoint.highlights.last,
        messageTimestamp(checkpoint.highlights.last.timestamp)
      );
    }
    for (const ms of checkpoint.extras?.milestones ?? []) {
      pushMsg(
        `Milestone #${fmt(ms.threshold)}`,
        ms.message,
        messageTimestamp(ms.message.timestamp)
      );
    }
    return fallback;
  }, [checkpoint]);

  const chatDnaAxes = useMemo(() => {
    if (!checkpoint) return [];
    const dna = checkpoint.extras?.chat_dna;
    if (dna) {
      return [
        { key: "verbosity", label: "Verbose", value: dna.verbosity },
        { key: "nocturnal", label: "Nocturnal", value: dna.nocturnal },
        { key: "social", label: "Social", value: dna.social },
        { key: "expressive", label: "Expressive", value: dna.expressive },
        { key: "multimedia", label: "Media", value: dna.multimedia },
      ];
    }
    const s = checkpoint.stats;
    return [
      {
        key: "verbosity",
        label: "Verbose",
        value: Math.min(100, Math.round((s.average_length / 180) * 100)),
      },
      {
        key: "nocturnal",
        label: "Nocturnal",
        value: Math.min(100, Math.round((s.night_share / 0.4) * 100)),
      },
      {
        key: "social",
        label: "Social",
        value: Math.min(100, Math.round((s.reply_rate / 0.4) * 100)),
      },
      {
        key: "expressive",
        label: "Expressive",
        value: Math.min(
          100,
          Math.round((s.reactions / Math.max(1, s.total)) * 100)
        ),
      },
      {
        key: "multimedia",
        label: "Media",
        value: Math.min(100, Math.round(checkpoint.media_rate * 320)),
      },
    ];
  }, [checkpoint]);

  const circadian = useMemo(() => {
    if (!checkpoint) return null;
    const sleepLabel = checkpoint.extras?.cursed_hours?.sleep_window ?? null;
    const parsedSleep = parseSleepWindow(sleepLabel);

    if (checkpoint.extras?.chronotype?.hourly_24?.length === 24) {
      const c = checkpoint.extras.chronotype;
      let peakHour = 0;
      for (let h = 1; h < 24; h++) {
        if (c.hourly_24[h] > c.hourly_24[peakHour]) peakHour = h;
      }
      return {
        label: c.title,
        peakWindow: c.peak_window,
        hourlyCounts: c.hourly_24,
        peakHour,
        sleepWindowLabel: sleepLabel,
        sleepStart: parsedSleep?.start ?? null,
        sleepEnd: parsedSleep?.end ?? null,
      };
    }

    if (!checkpoint.stats.clock.length) return null;
    const hourly = new Array<number>(24).fill(0);
    for (const cell of checkpoint.stats.clock) {
      if (cell.hour >= 0 && cell.hour < 24) {
        hourly[cell.hour] += cell.count;
      }
    }
    let peakHour = 0;
    for (let h = 1; h < 24; h++) {
      if (hourly[h] > hourly[peakHour]) peakHour = h;
    }
    const label =
      peakHour < 6
        ? "Late-night signal"
        : peakHour < 12
          ? "Morning cadence"
          : peakHour < 18
            ? "Afternoon peak"
            : "Evening regular";
    return {
      label,
      peakWindow: null,
      hourlyCounts: hourly,
      peakHour,
      sleepWindowLabel: sleepLabel,
      sleepStart: parsedSleep?.start ?? null,
      sleepEnd: parsedSleep?.end ?? null,
    };
  }, [checkpoint]);

  const yearLabel =
    selectedYear === null
      ? "All time"
      : String(selectedYear ?? checkpoint?.year ?? "All time");

  const wholeScopeLabel =
    item.metadata?.mode === "channel" ? "Whole channel" : "Whole server";

  const scopeLabel = checkpoint?.focus_author
    ? `Focused on ${checkpoint.focus_author.display_name}`
    : singleAuthorExport && authorOptions[1]
      ? `Focused on ${authorOptions[1].label.replace(/\s*\([^)]*\)$/, "")}`
      : wholeScopeLabel;

  const yearOptions: SelectOption[] = useMemo(() => {
    return [
      ...availableYears.map((year) => ({ value: String(year), label: String(year) })),
      { value: "all", label: "All time" },
    ];
  }, [availableYears]);

  async function handleDownloadPng() {
    if (!item || !checkpoint || !archetype || downloading) return;
    setPlaying(false);
    setDownloading(true);
    setDownloadError(null);
    try {
      const blob = await renderCheckpointCardPng({
        item,
        checkpoint,
        yearLabel,
        scopeLabel,
        archetype,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const slug = item.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40);
      link.href = url;
      link.download = `checkpoint-${slug || "archive"}-${yearLabel
        .toLowerCase()
        .replace(/\s+/g, "-")}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  }

  async function handleSnapSingleStat(
    snapKey: string,
    cardInput: SingleStatCardInput,
    filenameSuffix: string
  ) {
    if (snappingKey) return;
    setPlaying(false);
    setSnappingKey(snapKey);
    setDownloadError(null);
    try {
      const blob = await renderSingleStatCardPng(cardInput);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const slug = filenameSuffix
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48);
      link.href = url;
      link.download = `checkpoint-${slug || "stat"}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setSnappingKey(null);
    }
  }

  async function handleCopySummary() {
    if (!item || !checkpoint || !archetype) return;
    setPlaying(false);
    const text = formatCheckpointSummaryText({
      item,
      checkpoint,
      yearLabel,
      scopeLabel,
      archetype,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2200);
    } catch {
      setDownloadError("Clipboard access was blocked by the browser.");
    }
  }

  function onStageTouchStart(event: TouchEvent<HTMLElement>) {
    const touch = event.touches[0];
    if (!touch) return;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  }

  function onStageTouchEnd(event: TouchEvent<HTMLElement>) {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy)) return;
    if (dx < 0) nextSlide();
    else prevSlide();
  }

  function renderSlideContent(slideId: SlideId) {
    if (!checkpoint || !archetype) return null;
    const { stats, focus_author, top_authors_rich, top_sidekick } = checkpoint;

    switch (slideId) {
      case "cover": {
        const shareCell =
          focus_author && checkpoint.author_share !== null
            ? {
                label: "Share of archive",
                value: pct(checkpoint.author_share),
              }
            : {
                label: stats.authors === 1 ? "Contributor" : "Contributors",
                value: fmt(stats.authors),
              };
        return (
          <div className="cp-slide cp-slide--cover">
            <span className="cp-kicker">checkpoint · {yearLabel}</span>
            <div className="cp-cover-identity">
              {focus_author ? (
                <div className="cp-cover-avatar">
                  <Avatar
                    src={focus_author.avatar_url}
                    name={focus_author.display_name}
                    round
                  />
                </div>
              ) : null}
              <div className="cp-cover-titles">
                <h2 className="cp-display-title">
                  {focus_author ? focus_author.display_name : item.name}
                </h2>
                {focus_author ? (
                  <p className="cp-cover-subtitle">in {item.name}</p>
                ) : null}
              </div>
            </div>

            <div className="cp-hero-figure">
              <strong className="cp-hero-number">{fmt(stats.total)}</strong>
              <span className="cp-hero-unit">
                {stats.total === 1 ? "message" : "messages"}
              </span>
            </div>

            <dl className="cp-cover-footer">
              <div className="cp-cover-cell">
                <dt>Active days</dt>
                <dd>{fmt(stats.active_days)}</dd>
              </div>
              <div className="cp-cover-cell">
                <dt>Date span</dt>
                <dd>
                  {stats.first_timestamp && stats.last_timestamp
                    ? dateSpan(stats.first_timestamp, stats.last_timestamp)
                    : "—"}
                </dd>
              </div>
              <div className="cp-cover-cell">
                <dt>{shareCell.label}</dt>
                <dd>{shareCell.value}</dd>
              </div>
            </dl>
          </div>
        );
      }

      case "volume": {
        const peakHour = checkpoint.time_records?.peak_single_hour ?? null;
        const weekendPersona = checkpoint.time_records?.weekend_persona ?? null;

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Volume &amp; Rhythm</span>
              <h2 className="cp-slide-title">How the pace held up</h2>
              <div className="cp-pill-row">
                <span className="cp-pill">
                  <Moon size={13} strokeWidth={1.5} aria-hidden="true" />
                  {pct(stats.night_share)} posted 00:00–06:00{" "}
                  {stats.timezone_label || "local"}
                </span>
                {peakHour ? (
                  <span className="cp-pill cp-pill--accent">
                    <Flame size={13} strokeWidth={1.5} aria-hidden="true" />
                    Peak 1h chaos: {fmt(peakHour.count)} msgs
                  </span>
                ) : null}
                {weekendPersona ? (
                  <span className="cp-pill">
                    <Clock size={13} strokeWidth={1.5} aria-hidden="true" />
                    {weekendPersonaLabel(weekendPersona)}
                  </span>
                ) : null}
              </div>
            </header>

            <div className="cp-kpi-grid">
              <div className="cp-stat-tile">
                <span className="cp-stat-label">Messages / active day</span>
                <strong className="cp-stat-value">
                  {stats.messages_per_active_day.toFixed(1)}
                </strong>
              </div>
              <div className="cp-stat-tile">
                <span className="cp-stat-label">Longest daily streak</span>
                <strong className="cp-stat-value">
                  {fmt(stats.longest_streak_days)}{" "}
                  {stats.longest_streak_days === 1 ? "day" : "days"}
                </strong>
              </div>
              <div className="cp-stat-tile">
                <span className="cp-stat-label">Busiest day</span>
                <strong className="cp-stat-value">
                  {stats.busiest_day ? shortDate(stats.busiest_day.day) : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {stats.busiest_day
                    ? `${fmt(stats.busiest_day.count)} ${
                        stats.busiest_day.count === 1 ? "message" : "messages"
                      }`
                    : "no dated messages"}
                </span>
              </div>
              <div className="cp-stat-tile">
                <span className="cp-stat-label">
                  Busiest hour · {stats.timezone_label || "local"}
                </span>
                <strong className="cp-stat-value">
                  {stats.busiest_hour
                    ? `${WEEKDAYS[stats.busiest_hour.weekday]} ${String(
                        stats.busiest_hour.hour
                      ).padStart(2, "0")}:00`
                    : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {stats.busiest_hour
                    ? `${fmt(stats.busiest_hour.count)} ${
                        stats.busiest_hour.count === 1 ? "message" : "messages"
                      }`
                    : "no dated messages"}
                </span>
              </div>
            </div>

            {sparkline.length > 0 || heatmapDays.length > 0 ? (
              <div className="cp-volume-viz">
                {sparkline.length > 0 && heatmapDays.length > 0 ? (
                  <div className="cp-volume-viz-bar">
                    <span className="cp-stat-label">Activity view</span>
                    <div
                      className="scope-toggle cp-viz-toggle"
                      role="group"
                      aria-label="Activity chart view"
                    >
                      <button
                        type="button"
                        aria-pressed={volumeChartMode === "sparkline"}
                        onClick={() => {
                          setPlaying(false);
                          setVolumeChartMode("sparkline");
                        }}
                      >
                        Sparkline
                      </button>
                      <button
                        type="button"
                        aria-pressed={volumeChartMode === "calendar"}
                        onClick={() => {
                          setPlaying(false);
                          setVolumeChartMode("calendar");
                        }}
                      >
                        <Calendar size={12} strokeWidth={1.5} aria-hidden="true" />
                        Calendar
                      </button>
                    </div>
                  </div>
                ) : null}

                {volumeChartMode === "calendar" && heatmapDays.length > 0 ? (
                  <CalendarHeatmap days={heatmapDays} />
                ) : sparkline.length > 0 ? (
                  <ActivitySparkline
                    sparkline={sparkline}
                    maxCount={sparklineSummary.maxCount}
                    peakPoint={sparklineSummary.peakPoint}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        );
      }

      case "narrative": {
        const arcs = checkpoint.narrative_arcs;
        if (!arcs) return null;
        const eras = arcs.eras;
        const defaultEra =
          eras.find((e) => e.tone === "peak") ?? eras[eras.length - 1] ?? null;
        const activeEra =
          eras.find((e) => e.id === selectedEraId) ?? defaultEra;
        const lifecycle = arcs.channel_lifecycle.slice(0, 6);
        const cohorts = arcs.cohorts.slice(0, 6);
        const legends = arcs.returning_legends.slice(0, 4);

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Narrative Arcs</span>
              <h2 className="cp-slide-title">How the server evolved</h2>
              {arcs.newcomers_count > 0 ? (
                <div className="cp-pill-row">
                  <span className="cp-pill cp-pill--ok">
                    {fmt(arcs.newcomers_count)} newcomers joined
                  </span>
                </div>
              ) : null}
            </header>

            {eras.length > 0 ? (
              <div className="cp-subpanel cp-era-panel">
                <div className="cp-sparkline-head">
                  <span>Activity eras (click to inspect)</span>
                  <span>{eras.length} phases</span>
                </div>
                <div className="cp-era-strip" role="tablist" aria-label="Activity eras">
                  {eras.map((era) => {
                    const isSelected = activeEra?.id === era.id;
                    return (
                      <button
                        key={era.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        className={`cp-era-seg cp-era-seg--${era.tone}${
                          isSelected ? " cp-era-seg--active" : ""
                        }`}
                        style={{ flexGrow: Math.max(1, era.months) }}
                        title={`${era.name}: ${era.start_month} – ${era.end_month}`}
                        onClick={() => {
                          setPlaying(false);
                          setSelectedEraId(era.id);
                        }}
                      >
                        <span className="cp-era-seg-name">{era.name}</span>
                      </button>
                    );
                  })}
                </div>
                {activeEra ? (
                  <div className="cp-era-readout">
                    <div className="cp-era-readout-head">
                      <strong>{activeEra.name}</strong>
                      <span className={`cp-pill cp-era-tone-pill--${activeEra.tone}`}>
                        {eraToneLabel(activeEra.tone)}
                      </span>
                      <span className="cp-stat-sub">
                        {activeEra.start_month} → {activeEra.end_month} (
                        {fmt(activeEra.months)}{" "}
                        {activeEra.months === 1 ? "mo" : "mos"})
                      </span>
                    </div>
                    <div className="cp-era-readout-metrics">
                      <span>{fmt(activeEra.total_messages)} messages</span>
                      <span>{fmt(Math.round(activeEra.avg_per_month))}/month</span>
                      <span>{activeEra.vs_overall_avg.toFixed(1)}× overall avg</span>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="cp-split-grid">
              {lifecycle.length > 0 ? (
                <div className="cp-subpanel">
                  <span className="cp-stat-label">Channel lifecycle</span>
                  <ul className="cp-lifecycle-list">
                    {lifecycle.map((ch) => (
                      <li
                        key={ch.channel_id || ch.channel_name}
                        className="cp-lifecycle-row"
                      >
                        <div className="cp-lifecycle-main">
                          <strong>#{ch.channel_name}</strong>
                          <span className="cp-stat-sub">
                            {ch.birth_month} → {ch.last_month} · peak{" "}
                            {ch.peak_month} ({compact(ch.peak_count)})
                          </span>
                        </div>
                        <span
                          className={`cp-shift-badge cp-shift-badge--${ch.status}`}
                        >
                          {channelStatusLabel(ch.status)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {cohorts.length > 0 ? (
                <div className="cp-subpanel">
                  <span className="cp-stat-label">Member cohorts</span>
                  <div className="cp-cohort-grid">
                    {cohorts.map((cohort) => (
                      <div key={cohort.year} className="cp-cohort-card">
                        <div className="cp-cohort-head">
                          <strong>Class of {cohort.year}</strong>
                          <span className="cp-stat-sub">
                            {fmt(cohort.count)} joined
                          </span>
                        </div>
                        {cohort.notable_members.length > 0 ? (
                          <div className="cp-clique-regulars">
                            {cohort.notable_members.slice(0, 3).map((m) => (
                              <span key={m.id} className="cp-clique-chip">
                                <Avatar
                                  src={m.avatar_url}
                                  name={m.display_name}
                                  round
                                />
                                <span>{m.display_name}</span>
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            {legends.length > 0 ? (
              <div className="cp-subpanel">
                <span className="cp-stat-label">Returning legends</span>
                <ul className="cp-legend-list">
                  {legends.map((legend) => (
                    <li
                      key={`${legend.author.id}-${legend.returned_day}`}
                      className="cp-legend-item"
                    >
                      <div className="cp-legend-head">
                        <div className="cp-voice-avatar">
                          <Avatar
                            src={legend.author.avatar_url}
                            name={legend.author.display_name}
                            round
                          />
                        </div>
                        <div className="cp-legend-copy">
                          <strong>{legend.author.display_name}</strong>
                          <span className="cp-stat-sub">
                            back after {fmt(legend.absence_days)}d ·{" "}
                            {shortDate(legend.last_before_day)} →{" "}
                            {shortDate(legend.returned_day)}
                          </span>
                        </div>
                      </div>
                      {legend.comeback_message?.content.trim() ? (
                        <p className="cp-milestone-quote">
                          <MessageMarkdown
                            content={excerpt(legend.comeback_message.content, 140)}
                            inline
                          />
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        );
      }

      case "channels": {
        const multiChannel =
          stats.channels > 1 && stats.top_channels.length > 1;
        const cliques = checkpoint.social_extras?.channel_cliques ?? [];

        if (!multiChannel) {
          const buckets = stats.length_buckets.slice(0, 5);
          const maxBucket = Math.max(1, ...buckets.map((b) => b.count));
          return (
            <div className="cp-slide">
              <header className="cp-slide-head">
                <span className="cp-kicker">Channel Pulse &amp; Content Mix</span>
                <h2 className="cp-slide-title">What filled the channel</h2>
              </header>

              <div className="cp-mix-grid">
                <div className="cp-stat-tile">
                  <span className="cp-stat-label">Replies</span>
                  <strong className="cp-stat-value">
                    {pct(stats.reply_rate)}
                  </strong>
                </div>
                <div className="cp-stat-tile">
                  <span className="cp-stat-label">Attachments</span>
                  <strong className="cp-stat-value">
                    {pct(stats.attachment_rate)}
                  </strong>
                </div>
                <div className="cp-stat-tile">
                  <span className="cp-stat-label">Links</span>
                  <strong className="cp-stat-value">
                    {pct(stats.link_rate)}
                  </strong>
                </div>
                <div className="cp-stat-tile">
                  <span className="cp-stat-label">Code blocks</span>
                  <strong className="cp-stat-value">
                    {pct(checkpoint.code_rate)}
                  </strong>
                </div>
              </div>

              <div className="cp-podium">
                {buckets.map((bucket, idx) => {
                  const widthPct = Math.max(
                    3,
                    Math.round((bucket.count / maxBucket) * 100)
                  );
                  return (
                    <div className="cp-podium-row" key={bucket.label}>
                      <div className="cp-podium-meta">
                        <span className="cp-podium-name">
                          {bucket.label} chars
                        </span>
                        <span className="cp-podium-count">
                          {fmt(bucket.count)} ·{" "}
                          {pct(bucket.count / Math.max(1, stats.total))}
                        </span>
                      </div>
                      <div className="cp-podium-track">
                        <div
                          className={`cp-podium-fill${
                            idx === 0 ? " cp-podium-fill--top" : ""
                          }`}
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        const channels = stats.top_channels.slice(0, 5);
        const maxChannel = Math.max(1, channels[0]?.count ?? 1);
        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Top Channels</span>
              <h2 className="cp-slide-title">Where the conversation lived</h2>
            </header>

            <ol className="cp-podium" aria-label="Top channels">
              {channels.map((channel, idx) => {
                const widthPct = Math.max(
                  4,
                  Math.round((channel.count / maxChannel) * 100)
                );
                return (
                  <li className="cp-podium-row" key={channel.id || channel.name}>
                    <div className="cp-podium-meta">
                      <span className="cp-podium-name">
                        <span className="cp-rank">#{idx + 1}</span> #
                        {channel.name}
                      </span>
                      <span className="cp-podium-count">
                        {fmt(channel.count)} ·{" "}
                        {pct(channel.count / Math.max(1, stats.total))}
                      </span>
                    </div>
                    <div className="cp-podium-track">
                      <div
                        className={`cp-podium-fill${
                          idx === 0 ? " cp-podium-fill--top" : ""
                        }`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ol>

            {cliques.length > 0 ? (
              <div className="cp-subpanel cp-clique-strip">
                <span className="cp-stat-label">Channel cliques · regulars</span>
                <div className="cp-clique-grid">
                  {cliques.slice(0, 3).map((clique) => (
                    <div
                      key={clique.channel_id || clique.channel_name}
                      className="cp-clique-item"
                    >
                      <strong className="cp-clique-channel">
                        #{clique.channel_name} · {pct(clique.concentration)}
                      </strong>
                      <div className="cp-clique-regulars">
                        {clique.regulars.slice(0, 3).map((regular) => (
                          <span key={regular.id} className="cp-clique-chip">
                            <Avatar
                              src={regular.avatar_url}
                              name={regular.display_name}
                              round
                            />
                            <span>{regular.display_name}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        );
      }

      case "voices": {
        const voices = top_authors_rich.slice(0, 5);
        const maxVoice = Math.max(1, voices[0]?.count ?? 1);
        const showCadenceFallback = voices.length <= 1 && !top_sidekick;
        const inseparableDuos =
          checkpoint.social_extras?.inseparable_duos ?? [];

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">
                {focus_author ? "Author Spotlight" : "Top Voices & Sidekick"}
              </span>
              <h2 className="cp-slide-title">
                {focus_author
                  ? `${focus_author.display_name} in the archive`
                  : "Who carried the thread"}
              </h2>
            </header>

            <div className="cp-split-grid">
              <div className="cp-subpanel">
                {focus_author ? (
                  <div className="cp-focus-summary">
                    <div className="cp-focus-head">
                      <div className="cp-voice-avatar cp-voice-avatar--lg">
                        <Avatar
                          src={focus_author.avatar_url}
                          name={focus_author.display_name}
                          round
                        />
                      </div>
                      <div>
                        <strong className="cp-focus-name">
                          {focus_author.display_name}
                        </strong>
                        <span className="cp-stat-sub">
                          @{focus_author.username}
                        </span>
                      </div>
                    </div>
                    <div className="cp-kpi-grid">
                      <div className="cp-stat-tile">
                        <span className="cp-stat-label">Archive rank</span>
                        <strong className="cp-stat-value">
                          {focus_author.rank
                            ? `#${focus_author.rank}`
                            : "—"}
                        </strong>
                      </div>
                      <div className="cp-stat-tile">
                        <span className="cp-stat-label">Share of messages</span>
                        <strong className="cp-stat-value">
                          {checkpoint.author_share !== null
                            ? pct(checkpoint.author_share)
                            : "—"}
                        </strong>
                      </div>
                    </div>
                    {checkpoint.focus_deep_dive?.percentiles ? (() => {
                      const p = checkpoint.focus_deep_dive.percentiles;
                      const rows = [
                        { label: "Messages", raw: p.messages },
                        { label: "Active days", raw: p.active_days },
                        { label: "Night owl", raw: p.night_owl_ratio },
                        { label: "Avg length", raw: p.avg_length },
                        { label: "Reply rate", raw: p.reply_rate },
                        { label: "Reactions", raw: p.reactions_received },
                      ];
                      const maxRaw = Math.max(...rows.map((r) => r.raw));
                      const unitScale = maxRaw > 0 && maxRaw <= 1;
                      return (
                        <div className="cp-percentile-block">
                          <div className="cp-sparkline-head">
                            <span>Server percentiles</span>
                            <span>
                              vs {fmt(p.eligible_authors)} eligible authors
                            </span>
                          </div>
                          <ul className="cp-percentile-list">
                            {rows.map((row) => {
                              const val = Math.max(
                                0,
                                Math.min(100, Math.round(unitScale ? row.raw * 100 : row.raw))
                              );
                              return (
                                <li key={row.label} className="cp-percentile-row">
                                  <span className="cp-percentile-label">
                                    {row.label}
                                  </span>
                                  <div className="cp-percentile-track">
                                    <div
                                      className="cp-percentile-fill"
                                      style={{ width: `${Math.max(4, val)}%` }}
                                    />
                                  </div>
                                  <span className="cp-percentile-val">
                                    P{val}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      );
                    })() : null}
                  </div>
                ) : (
                  <ol className="cp-voice-list" aria-label="Top voices">
                    {voices.map((voice, idx) => (
                      <li className="cp-voice-row" key={voice.id}>
                        <div className="cp-voice-avatar">
                          <Avatar
                            src={voice.avatar_url}
                            name={voice.display_name}
                            round
                          />
                        </div>
                        <div className="cp-voice-body">
                          <div className="cp-podium-meta">
                            <span className="cp-podium-name">
                              {voice.display_name}
                            </span>
                            <span className="cp-podium-count">
                              {fmt(voice.count)} · {pct(voice.share)}
                            </span>
                          </div>
                          <div className="cp-podium-track">
                            <div
                              className={`cp-podium-fill${
                                idx === 0 ? " cp-podium-fill--top" : ""
                              }`}
                              style={{
                                width: `${Math.max(
                                  4,
                                  Math.round((voice.count / maxVoice) * 100)
                                )}%`,
                              }}
                            />
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>

              <div className="cp-subpanel cp-duo-panel">
                {top_sidekick ? (
                  <>
                    <span className="cp-stat-label">
                      {top_sidekick.mode === "sidekick"
                        ? "Your Sidekick"
                        : "Dynamic Duo"}
                    </span>
                    <div className="cp-duo-avatars">
                      <div className="cp-voice-avatar cp-voice-avatar--lg">
                        <Avatar
                          src={top_sidekick.primary.avatar_url}
                          name={top_sidekick.primary.display_name}
                          round
                        />
                      </div>
                      <ArrowLeftRight
                        size={16}
                        strokeWidth={1.5}
                        className="cp-duo-arrow"
                        aria-hidden="true"
                      />
                      <div className="cp-voice-avatar cp-voice-avatar--lg">
                        <Avatar
                          src={top_sidekick.partner.avatar_url}
                          name={top_sidekick.partner.display_name}
                          round
                        />
                      </div>
                    </div>
                    <strong className="cp-duo-names">
                      {top_sidekick.mode === "sidekick"
                        ? top_sidekick.partner.display_name
                        : `${top_sidekick.primary.display_name} ⇄ ${top_sidekick.partner.display_name}`}
                    </strong>
                    <p className="cp-stat-sub">
                      {top_sidekick.mode === "sidekick"
                        ? `${fmt(top_sidekick.sent)} sent · ${fmt(
                            top_sidekick.received
                          )} received`
                        : `${fmt(top_sidekick.total)} direct ${
                            top_sidekick.total === 1 ? "reply" : "replies"
                          } exchanged`}
                    </p>
                    <button
                      type="button"
                      className="cp-card-snap-btn"
                      disabled={snappingKey === "duo"}
                      onClick={() =>
                        void handleSnapSingleStat(
                          "duo",
                          {
                            kicker: `CHECKPOINT · ${yearLabel}`,
                            title:
                              top_sidekick.mode === "sidekick"
                                ? "PARTNER IN CRIME"
                                : "DYNAMIC DUO",
                            value: `${top_sidekick.primary.display_name} ⇄ ${top_sidekick.partner.display_name}`,
                            subtitle: `${fmt(top_sidekick.total)} direct replies (${fmt(
                              top_sidekick.sent
                            )} sent · ${fmt(top_sidekick.received)} received) · ${
                              item.name
                            }`,
                            avatarUrl: top_sidekick.primary.avatar_url,
                            avatarName: top_sidekick.primary.display_name,
                            secondaryAvatarUrl: top_sidekick.partner.avatar_url,
                            secondaryAvatarName: top_sidekick.partner.display_name,
                            footerRight: yearLabel,
                          },
                          `duo-${top_sidekick.primary.username}-${top_sidekick.partner.username}`
                        )
                      }
                    >
                      <Camera size={12} strokeWidth={1.5} aria-hidden="true" />
                      {snappingKey === "duo" ? "Saving…" : "Save Duo PNG"}
                    </button>
                  </>
                ) : showCadenceFallback ? (
                  <>
                    <span className="cp-stat-label">Posting habits</span>
                    <dl className="cp-habit-list">
                      <div>
                        <dt>Reply rate</dt>
                        <dd>{pct(stats.reply_rate)}</dd>
                      </div>
                      <div>
                        <dt>Edit rate</dt>
                        <dd>{pct(stats.edit_rate)}</dd>
                      </div>
                      <div>
                        <dt>Median length</dt>
                        <dd>{fmt(stats.median_length)} chars</dd>
                      </div>
                    </dl>
                  </>
                ) : (
                  <>
                    <span className="cp-stat-label">Reply pairings</span>
                    <p className="cp-quiet-note">
                      No direct reply threads between different authors were
                      recorded in this range.
                    </p>
                  </>
                )}
              </div>
            </div>

            {inseparableDuos.length > 0 ? (
              <div className="cp-subpanel cp-reciprocity-panel">
                <span className="cp-stat-label">
                  Inseparable duos · reciprocity
                </span>
                <div className="cp-reciprocity-list">
                  {inseparableDuos.slice(0, 3).map((pair) => (
                    <div
                      key={`${pair.primary.id}-${pair.partner.id}`}
                      className="cp-reciprocity-badge"
                    >
                      <span className="cp-reciprocity-names">
                        {pair.primary.display_name} ⇄ {pair.partner.display_name}
                      </span>
                      <span className="cp-reciprocity-meta">
                        {fmt(pair.total)} replies · {pct(pair.reciprocity)} mutual
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {focus_author && checkpoint.focus_deep_dive ? (() => {
              const dd = checkpoint.focus_deep_dive;
              const pr = dd.personal_records;
              const hasRecords = Boolean(
                pr.busiest_day ||
                  pr.peak_hour ||
                  pr.longest_streak ||
                  pr.longest_monologue ||
                  pr.most_reacted ||
                  pr.first_seen
              );
              return (
                <>
                  {hasRecords ? (
                    <div className="cp-subpanel">
                      <span className="cp-stat-label">Personal records</span>
                      <div className="cp-personal-records-grid">
                        {pr.busiest_day ? (
                          <div className="cp-stat-tile">
                            <span className="cp-stat-label">Busiest day</span>
                            <strong className="cp-stat-value">
                              {fmt(pr.busiest_day.count)} msgs
                            </strong>
                            <span className="cp-stat-sub">
                              {shortDate(pr.busiest_day.day)}
                            </span>
                          </div>
                        ) : null}
                        {pr.peak_hour ? (
                          <div className="cp-stat-tile">
                            <span className="cp-stat-label">Peak hour</span>
                            <strong className="cp-stat-value">
                              {fmt(pr.peak_hour.count)} msgs
                            </strong>
                            <span className="cp-stat-sub">
                              {pr.peak_hour.hour_bucket}
                            </span>
                          </div>
                        ) : null}
                        {pr.longest_streak ? (
                          <div className="cp-stat-tile">
                            <span className="cp-stat-label">Longest streak</span>
                            <strong className="cp-stat-value">
                              {fmt(pr.longest_streak.days)}d
                            </strong>
                            <span className="cp-stat-sub">
                              {shortDate(pr.longest_streak.start)} →{" "}
                              {shortDate(pr.longest_streak.end)}
                            </span>
                          </div>
                        ) : null}
                        {pr.longest_monologue ? (
                          <div className="cp-stat-tile">
                            <span className="cp-stat-label">Longest monologue</span>
                            <strong className="cp-stat-value">
                              {fmt(pr.longest_monologue.streak_count)} msgs
                            </strong>
                            <span className="cp-stat-sub">
                              {pr.longest_monologue.channel_name
                                ? `#${pr.longest_monologue.channel_name}`
                                : "solo run"}
                            </span>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {dd.vocabulary_fingerprint.length > 0 ? (
                    <div className="cp-subpanel">
                      <span className="cp-stat-label">
                        Distinctive vocabulary · lift vs server
                      </span>
                      <div className="cp-word-list">
                        {dd.vocabulary_fingerprint.slice(0, 8).map((v) => (
                          <span
                            key={v.word}
                            className="cp-word-chip cp-word-chip--lift"
                            title={`${fmt(v.count)} uses · ${v.lift.toFixed(1)}× server rate`}
                          >
                            <span>{v.word}</span>
                            <sup>{v.lift.toFixed(1)}×</sup>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </>
              );
            })() : null}

            <RelationMap graph={checkpoint.relation_graph} />
          </div>
        );
      }

      case "awards": {
        const awards = checkpoint.superlatives ?? [];

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Server Awards</span>
              <h2 className="cp-slide-title">Superlatives &amp; Chat DNA</h2>
            </header>

            <div className="cp-awards-layout">
              <div className="cp-awards-grid">
                {awards.length > 0 ? (
                  awards.slice(0, 6).map((award) => (
                    <article key={award.id} className="cp-award-card">
                      <div className="cp-award-head">
                        <span className="cp-award-badge">
                          <Trophy size={12} strokeWidth={1.5} aria-hidden="true" />
                          {award.title}
                        </span>
                        <span className="cp-award-metric">
                          {award.metric_label}
                        </span>
                      </div>
                      <div className="cp-award-winner">
                        <div className="cp-voice-avatar">
                          <Avatar
                            src={award.winner.avatar_url}
                            name={award.winner.display_name}
                            round
                          />
                        </div>
                        <div className="cp-award-winner-copy">
                          <strong>{award.winner.display_name}</strong>
                          <span>{fmt(award.sample_size)} sample msgs</span>
                        </div>
                      </div>
                      <p className="cp-award-tagline">{award.tagline}</p>
                    </article>
                  ))
                ) : (
                  <div className="cp-subpanel cp-awards-empty">
                    <span className="cp-award-badge">
                      <Award size={12} strokeWidth={1.5} aria-hidden="true" />
                      Archive Awards
                    </span>
                    <p className="cp-quiet-note">
                      Server superlative awards require a multi-author archive
                      with extended Checkpoint metrics.
                    </p>
                  </div>
                )}
              </div>

              <ChatDnaRadar axes={chatDnaAxes} />
            </div>
          </div>
        );
      }

      case "dynamics": {
        const dynamics = checkpoint.dynamics;
        const starters = dynamics?.conversation_starters ?? [];
        const closers = dynamics?.conversation_closers ?? [];
        const breakers = dynamics?.silence_breakers ?? [];
        const fastest = dynamics?.fastest_responders?.[0] ?? null;
        const pingPong = dynamics?.ping_pong_pairs?.[0] ?? null;
        const monologue = dynamics?.longest_monologue ?? null;

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Conversation Dynamics</span>
              <h2 className="cp-slide-title">How threads start, bounce, and rest</h2>
            </header>

            <div className="cp-dynamics-grid">
              <div className="cp-subpanel">
                <span className="cp-stat-label">Thread starters</span>
                {starters.length > 0 ? (
                  <ul className="cp-mini-author-list">
                    {starters.slice(0, 3).map((entry) => (
                      <AuthorMiniRow
                        key={entry.author.id}
                        author={entry.author}
                        meta={`${fmt(entry.count)} starts`}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="cp-quiet-note">Not enough session breaks yet.</p>
                )}
              </div>

              <div className="cp-subpanel">
                <span className="cp-stat-label">Last word · closers</span>
                {closers.length > 0 ? (
                  <ul className="cp-mini-author-list">
                    {closers.slice(0, 3).map((entry) => (
                      <AuthorMiniRow
                        key={entry.author.id}
                        author={entry.author}
                        meta={`${fmt(entry.count)} closes`}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="cp-quiet-note">Not enough session breaks yet.</p>
                )}
              </div>

              <div className="cp-subpanel">
                <span className="cp-stat-label">Silence breakers</span>
                {breakers.length > 0 ? (
                  <ul className="cp-mini-author-list">
                    {breakers.slice(0, 3).map((entry) => (
                      <AuthorMiniRow
                        key={entry.author.id}
                        author={entry.author}
                        meta={`${fmt(entry.revivals)}× · max ${formatDrought(
                          entry.longest_gap_sec
                        )}`}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="cp-quiet-note">No long silence breaks recorded.</p>
                )}
              </div>

              <div className="cp-subpanel">
                <span className="cp-stat-label">Speed &amp; streaks</span>
                <dl className="cp-habit-list cp-habit-list--tight">
                  <div>
                    <dt>Fastest responder</dt>
                    <dd>
                      {fastest
                        ? `${fastest.author.display_name} · ${duration(
                            fastest.median_reply_sec
                          )}`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt>Ping-pong pair</dt>
                    <dd>
                      {pingPong
                        ? `${pingPong.primary.display_name} ⇄ ${
                            pingPong.partner.display_name
                          } (${fmt(pingPong.exchanges)})`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt>Longest monologue</dt>
                    <dd>
                      {monologue
                        ? `${monologue.author.display_name} · ${fmt(
                            monologue.streak_count
                          )} msgs`
                        : "—"}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            {circadian ? (
              <ChronotypeStrip
                hourlyCounts={circadian.hourlyCounts}
                peakHour={circadian.peakHour}
                sleepWindowLabel={circadian.sleepWindowLabel}
                sleepStart={circadian.sleepStart}
                sleepEnd={circadian.sleepEnd}
                label={circadian.label}
                peakWindow={circadian.peakWindow}
                timezoneLabel={stats.timezone_label || "local"}
              />
            ) : null}
          </div>
        );
      }

      case "emojis": {
        const topReactions = stats.top_reactions.slice(0, 5);
        const topWords = stats.top_words.slice(0, 8);
        const topDomains = stats.top_domains.slice(0, 4);
        const hasCustomEmoji = topReactions.some((r) => Boolean(r.emoji_id));
        const maxWord = Math.max(1, ...topWords.map((w) => w.count));
        const laughSig = checkpoint.content_gems?.laugh_signature ?? null;
        const distinctiveWords =
          checkpoint.content_gems?.distinctive_words ?? [];

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Emojis &amp; Signature Words</span>
              <h2 className="cp-slide-title">How the room sounded</h2>
              {laughSig ? (
                <span className="cp-pill cp-pill--accent">
                  <Sparkles size={13} strokeWidth={1.5} aria-hidden="true" />
                  Laugh signature: {laughSig.label} ({fmt(laughSig.count)} ·{" "}
                  {pct(laughSig.rate)})
                </span>
              ) : null}
            </header>

            {stats.reactions > 0 && topReactions.length > 0 ? (
              <div className="cp-reactions-block">
                <div className="cp-sparkline-head">
                  <span>Top reactions</span>
                  <span>{fmt(stats.reactions)} total reactions</span>
                </div>
                <div className="cp-reaction-row">
                  {topReactions.map((reaction) => (
                    <div
                      className="cp-reaction-tile"
                      key={reaction.emoji_id ?? reaction.emoji}
                      title={reaction.emoji}
                    >
                      <span className="cp-reaction-glyph" aria-hidden="true">
                        <CheckpointEmoji
                          emoji={reaction.emoji}
                          emojiId={reaction.emoji_id}
                        />
                      </span>
                      <strong className="cp-reaction-count">
                        {compact(reaction.count)}
                      </strong>
                    </div>
                  ))}
                </div>
                {hasCustomEmoji ? (
                  <div className="cp-offline-note" role="note">
                    <AlertTriangle
                      size={14}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    <span>
                      Custom emojis load from Discord CDN and fall back to
                      :name: offline.
                    </span>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="cp-quiet-note">
                No reactions recorded in this range.
              </p>
            )}

            <div className="cp-split-grid">
              <div className="cp-subpanel">
                <span className="cp-stat-label">
                  Signature words (click to search)
                </span>
                {topWords.length > 0 ? (
                  <div className="cp-word-list">
                    {topWords.map((word) => {
                      const weight = word.count / maxWord;
                      return mode === "live" && exportId ? (
                        <a
                          key={word.word}
                          className="cp-word-chip"
                          style={{
                            fontSize: `${(0.78 + weight * 0.28).toFixed(2)}rem`,
                          }}
                          href={`#/explorer/${encodeURIComponent(
                            exportId
                          )}?q=${encodeURIComponent(word.word)}`}
                          title={`Search "${word.word}" (${fmt(
                            word.count
                          )} occurrences)`}
                        >
                          <span>{word.word}</span>
                          <sup>{compact(word.count)}</sup>
                        </a>
                      ) : (
                        <span
                          key={word.word}
                          className="cp-word-chip"
                          style={{
                            fontSize: `${(0.78 + weight * 0.28).toFixed(2)}rem`,
                          }}
                          title={`${fmt(word.count)} occurrences`}
                        >
                          <span>{word.word}</span>
                          <sup>{compact(word.count)}</sup>
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <p className="cp-quiet-note">No recurring words indexed.</p>
                )}

                {distinctiveWords.length > 0 ? (
                  <div className="cp-lift-block">
                    <span className="cp-stat-label">
                      Distinctive catchphrases · lift
                    </span>
                    <div className="cp-word-list">
                      {distinctiveWords.slice(0, 6).map((itemWord) => (
                        <span
                          key={itemWord.word}
                          className="cp-word-chip cp-word-chip--lift"
                          title={`${fmt(itemWord.count)} uses · ${itemWord.lift.toFixed(
                            1
                          )}× lift`}
                        >
                          <span>{itemWord.word}</span>
                          <sup>{itemWord.lift.toFixed(1)}×</sup>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="cp-subpanel">
                <span className="cp-stat-label">Top domains</span>
                {topDomains.length > 0 ? (
                  <ol className="cp-domain-list">
                    {topDomains.map((row) => (
                      <li key={row.domain}>
                        <span className="cp-domain-name">{row.domain}</span>
                        <span className="cp-podium-count">
                          {fmt(row.count)}
                        </span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="cp-quiet-note">
                    No links recorded in this range.
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      }

      case "language_rituals": {
        const lang = checkpoint.language;
        const rit = checkpoint.rituals;
        const qa = lang?.question_answer_latency ?? null;
        const cs = lang?.code_switch ?? null;
        const jokes = lang?.inside_jokes ?? [];
        const pastas = lang?.copypastas ?? [];
        const greetings = rit?.daily_greetings ?? null;
        const weekly = rit?.weekly_ritual_hour ?? null;
        const streaks = rit?.author_streaks ?? [];
        const alwaysOn = rit?.always_online ?? [];

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Language &amp; Rituals</span>
              <h2 className="cp-slide-title">Inside jokes, cadence &amp; habits</h2>
              {weekly ? (
                <div className="cp-pill-row">
                  <span className="cp-pill cp-pill--accent">
                    <Clock size={13} strokeWidth={1.5} aria-hidden="true" />
                    Weekly ritual: {weekly.weekday_label}{" "}
                    {formatHour(weekly.hour)} · {fmt(weekly.count)} msgs (
                    {pct(weekly.share)})
                  </span>
                </div>
              ) : null}
            </header>

            {qa || (cs && cs.text_messages > 0) ? (
              <div className="cp-split-grid">
                {qa ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">
                      Question → answer latency
                    </span>
                    <strong className="cp-stat-value">
                      {duration(qa.median_sec)} median
                    </strong>
                    <span className="cp-stat-sub">
                      IQR {duration(qa.p25_sec)} – {duration(qa.p75_sec)} ·{" "}
                      {fmt(qa.answered_questions)} answered
                    </span>
                    {qa.fastest_responder ? (
                      <span className="cp-stat-sub">
                        Fastest: <strong>{qa.fastest_responder.display_name}</strong>
                        {qa.fastest_sec !== null
                          ? ` (${duration(qa.fastest_sec)})`
                          : ""}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {cs && cs.text_messages > 0 ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">
                      Bilingual &amp; code-switching
                    </span>
                    <strong className="cp-stat-value">
                      {pct(cs.code_switch_rate)} mixed
                    </strong>
                    <div
                      className="cp-codeswitch-bar"
                      role="img"
                      aria-label={`CJK ${pct(cs.cjk_share)}, Mixed ${pct(
                        cs.code_switch_rate
                      )}, Latin ${pct(cs.latin_share)}`}
                    >
                      <div
                        className="cp-codeswitch-seg cp-codeswitch-seg--cjk"
                        style={{ width: `${Math.round(cs.cjk_share * 100)}%` }}
                      />
                      <div
                        className="cp-codeswitch-seg cp-codeswitch-seg--mixed"
                        style={{
                          width: `${Math.round(cs.code_switch_rate * 100)}%`,
                        }}
                      />
                      <div
                        className="cp-codeswitch-seg cp-codeswitch-seg--latin"
                        style={{ width: `${Math.round(cs.latin_share * 100)}%` }}
                      />
                    </div>
                    <span className="cp-stat-sub">
                      CJK {pct(cs.cjk_share)} · Latin {pct(cs.latin_share)} ·{" "}
                      {fmt(cs.text_messages)} text msgs
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}

            {jokes.length > 0 || pastas.length > 0 ? (
              <div className="cp-split-grid">
                {jokes.length > 0 ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">Inside joke candidates</span>
                    <div className="cp-word-list">
                      {jokes.slice(0, 8).map((joke) => (
                        <span
                          key={joke.phrase}
                          className="cp-word-chip cp-word-chip--lift"
                          title={`First seen ${shortDate(joke.first_seen)} · ${fmt(
                            joke.distinct_authors
                          )} authors`}
                        >
                          <span>“{joke.phrase}”</span>
                          <sup>
                            {fmt(joke.count)}× · {joke.distinct_authors}p
                          </sup>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}

                {pastas.length > 0 ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">Repeated copypastas</span>
                    <ul className="cp-milestone-list">
                      {pastas.slice(0, 3).map((pasta, idx) => (
                        <li
                          key={`${pasta.first_seen}-${idx}`}
                          className="cp-milestone-item"
                        >
                          <div className="cp-milestone-head">
                            <span className="cp-milestone-tag">
                              {fmt(pasta.count)}× · {pasta.distinct_authors}{" "}
                              {pasta.distinct_authors === 1 ? "voice" : "voices"}
                            </span>
                            {pasta.first_author ? (
                              <span className="cp-milestone-meta">
                                first by{" "}
                                <strong>{pasta.first_author.display_name}</strong>
                              </span>
                            ) : null}
                          </div>
                          <p className="cp-milestone-quote">
                            {excerpt(pasta.snippet, 120)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}

            {greetings || streaks.length > 0 || alwaysOn.length > 0 ? (
              <div className="cp-dynamics-grid">
                {greetings &&
                (greetings.morning_count > 0 || greetings.night_count > 0) ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">
                      Daily greetings · {fmt(greetings.morning_count)} morning /{" "}
                      {fmt(greetings.night_count)} night
                    </span>
                    <ul className="cp-mini-author-list">
                      {greetings.morning_champions.slice(0, 2).map((c) => (
                        <AuthorMiniRow
                          key={`m-${c.author.id}`}
                          author={c.author}
                          meta={`Morning · ${fmt(c.count)}× (${formatHour(
                            c.avg_hour
                          )})`}
                        />
                      ))}
                      {greetings.night_champions.slice(0, 2).map((c) => (
                        <AuthorMiniRow
                          key={`n-${c.author.id}`}
                          author={c.author}
                          meta={`Night · ${fmt(c.count)}× (${formatHour(
                            c.avg_hour
                          )})`}
                        />
                      ))}
                    </ul>
                    {greetings.first_of_day_champion ||
                    greetings.last_of_day_champion ? (
                      <div className="cp-pill-row">
                        {greetings.first_of_day_champion ? (
                          <span className="cp-pill">
                            <Sun size={12} strokeWidth={1.5} aria-hidden="true" />
                            First of day:{" "}
                            {greetings.first_of_day_champion.author.display_name}{" "}
                            ({fmt(greetings.first_of_day_champion.days_won)}d)
                          </span>
                        ) : null}
                        {greetings.last_of_day_champion ? (
                          <span className="cp-pill">
                            <Moon size={12} strokeWidth={1.5} aria-hidden="true" />
                            Last of day:{" "}
                            {greetings.last_of_day_champion.author.display_name}{" "}
                            ({fmt(greetings.last_of_day_champion.days_won)}d)
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {streaks.length > 0 ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">Longest author streaks</span>
                    <ul className="cp-mini-author-list">
                      {streaks.slice(0, 3).map((s) => (
                        <AuthorMiniRow
                          key={s.author.id}
                          author={s.author}
                          meta={`${fmt(s.days)}d · ${shortDate(s.start)}`}
                        />
                      ))}
                    </ul>
                  </div>
                ) : null}

                {alwaysOn.length > 0 ? (
                  <div className="cp-subpanel">
                    <span className="cp-stat-label">Always-online presence</span>
                    <ul className="cp-mini-author-list">
                      {alwaysOn.slice(0, 3).map((a) => (
                        <AuthorMiniRow
                          key={a.author.id}
                          author={a.author}
                          meta={`${a.distinct_hours}/24h · ${a.hours_per_active_day.toFixed(
                            1
                          )}h/day`}
                        />
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      }

      case "archetype": {
        const longest = checkpoint.highlights.longest;
        const first = checkpoint.highlights.first;
        const last = checkpoint.highlights.last;
        const mostReacted = checkpoint.content_gems?.most_reacted ?? null;

        const tabs: Array<[HighlightTab, string]> = [
          ["longest", "Longest"],
          ["first", "First"],
          ["last", "Last"],
        ];
        if (mostReacted) {
          tabs.push(["most_reacted", "Most Reacted"]);
        }

        const effectiveTab: HighlightTab =
          highlightTab === "most_reacted" && !mostReacted
            ? "longest"
            : highlightTab;

        const activeGem =
          gemIndex !== null && gemPool[gemIndex] ? gemPool[gemIndex] : null;

        const activeMoment = activeGem
          ? {
              label: activeGem.label,
              author: activeGem.author,
              meta: activeGem.meta,
              content: activeGem.content,
              reactions: null,
              key: activeGem.id,
            }
          : effectiveTab === "most_reacted"
            ? mostReacted
              ? {
                  label: "Most Reacted",
                  author: mostReacted.author_name,
                  meta: `${fmt(mostReacted.reaction_count)} reactions · ${messageTimestamp(
                    mostReacted.timestamp
                  )}`,
                  content: mostReacted.content,
                  reactions: mostReacted.top_reactions,
                  key: "most_reacted",
                }
              : null
            : effectiveTab === "longest"
              ? longest
                ? {
                    label: "Longest Message",
                    author: longest.author_name,
                    meta: `${fmt(longest.length)} characters`,
                    content: longest.content,
                    reactions: null,
                    key: "longest",
                  }
                : null
              : effectiveTab === "first"
                ? first
                  ? {
                      label: "First Message",
                      author: first.author_name,
                      meta: messageTimestamp(first.timestamp),
                      content: first.content,
                      reactions: null,
                      key: "first",
                    }
                  : null
                : last
                  ? {
                      label: "Latest Message",
                      author: last.author_name,
                      meta: messageTimestamp(last.timestamp),
                      content: last.content,
                      reactions: null,
                      key: "last",
                    }
                  : null;

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Archetype &amp; Highlight</span>
              <h2 className="cp-slide-title">Signature of the archive</h2>
            </header>

            <div className="cp-split-grid">
              <div className="cp-subpanel cp-archetype-card">
                <div className="cp-archetype-icon">
                  <ArchetypeIcon id={archetype.id} />
                </div>
                <span className="cp-stat-label">Deterministic archetype</span>
                <h3 className="cp-archetype-title">{archetype.title}</h3>
                <p className="cp-archetype-evidence">{archetype.evidence}</p>
              </div>

              <div className="cp-subpanel cp-highlight-card">
                <div className="cp-highlight-head">
                  <div className="cp-highlight-tabs" role="tablist">
                    {tabs.map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={gemIndex === null && effectiveTab === key}
                        className="cp-tab-chip"
                        onClick={() => {
                          setPlaying(false);
                          setGemIndex(null);
                          setHighlightTab(key);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {gemPool.length > 0 ? (
                    <button
                      type="button"
                      className={`cp-tab-chip cp-gem-shuffle-btn${
                        gemIndex !== null ? " cp-gem-shuffle-btn--active" : ""
                      }`}
                      onClick={() => {
                        setPlaying(false);
                        setGemIndex((prev) => {
                          if (gemPool.length <= 1) return 0;
                          if (prev === null) return 0;
                          return (prev + 1) % gemPool.length;
                        });
                      }}
                    >
                      <Shuffle size={12} strokeWidth={1.5} aria-hidden="true" />
                      Random gem
                    </button>
                  ) : null}
                </div>

                {activeMoment ? (
                  <div className="cp-moment-body">
                    <div className="cp-moment-meta">
                      <strong>
                        {activeMoment.author}
                        {activeGem ? (
                          <span className="cp-gem-tag"> · {activeGem.label}</span>
                        ) : null}
                      </strong>
                      <span>{activeMoment.meta}</span>
                    </div>
                    <p className="cp-moment-quote">
                      {activeMoment.content.trim() ? (
                        <MessageMarkdown
                          key={activeMoment.key}
                          content={excerpt(activeMoment.content, 220)}
                          inline
                        />
                      ) : (
                        "No text content in this message."
                      )}
                    </p>
                    {activeMoment.reactions &&
                    activeMoment.reactions.length > 0 ? (
                      <div className="cp-reacted-chips">
                        {activeMoment.reactions.slice(0, 6).map((r, i) => (
                          <span
                            key={`${r.emoji_id ?? r.emoji}-${i}`}
                            className="cp-reacted-chip"
                            title={r.emoji}
                          >
                            <CheckpointEmoji
                              emoji={r.emoji}
                              emojiId={r.emoji_id}
                              size={32}
                            />
                            <span>{fmt(r.count)}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {activeMoment.content.trim() ? (
                      <div className="cp-moment-actions">
                        <button
                          type="button"
                          className="cp-card-snap-btn"
                          disabled={snappingKey === "quote"}
                          onClick={() =>
                            void handleSnapSingleStat(
                              "quote",
                              {
                                kicker: `MEMORY GEM · ${yearLabel}`,
                                title: activeMoment.author,
                                value: activeMoment.label,
                                subtitle: `${activeMoment.meta} · ${item.name}`,
                                quote: excerpt(activeMoment.content, 240),
                                badge: activeGem ? activeGem.label : undefined,
                                footerRight: yearLabel,
                              },
                              `quote-${activeMoment.key}`
                            )
                          }
                        >
                          <Camera size={12} strokeWidth={1.5} aria-hidden="true" />
                          {snappingKey === "quote"
                            ? "Saving…"
                            : "Save quote PNG"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="cp-quiet-note">
                    No text messages in this range.
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      }

      case "records_board": {
        const board = checkpoint.records_board;
        if (!board) return null;
        const records = board.records;
        const races = board.closest_races.slice(0, 4);

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Records Board</span>
              <h2 className="cp-slide-title">All-time marks &amp; closest races</h2>
              {board.records_broken_count > 0 ? (
                <div className="cp-pill-row">
                  <span className="cp-pill cp-pill--ok">
                    <Trophy size={12} strokeWidth={1.5} aria-hidden="true" />
                    {fmt(board.records_broken_count)}{" "}
                    {board.records_broken_count === 1
                      ? "record broken"
                      : "records broken"}{" "}
                    in scope
                  </span>
                </div>
              ) : null}
            </header>

            {records.length > 0 ? (
              <div className="cp-records-grid">
                {records.map((entry) => {
                  const snapId = `rec-${entry.category}`;
                  return (
                    <article key={entry.category} className="cp-record-card">
                      <div className="cp-record-head">
                        <span className="cp-stat-label">{entry.title}</span>
                        {entry.broken_in_scope ? (
                          <span className="cp-pill cp-pill--ok">
                            New this year
                          </span>
                        ) : null}
                      </div>
                      <strong className="cp-record-value">
                        {entry.value_label}
                      </strong>
                      <div className="cp-record-foot">
                        <div className="cp-record-holder">
                          {entry.holder ? (
                            <>
                              <div className="cp-voice-avatar">
                                <Avatar
                                  src={entry.holder.avatar_url}
                                  name={entry.holder.display_name}
                                  round
                                />
                              </div>
                              <span>{entry.holder.display_name}</span>
                            </>
                          ) : null}
                          {entry.date ? (
                            <span className="cp-stat-sub">
                              {entry.holder ? "· " : ""}
                              {shortDate(entry.date)}
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className="cp-card-snap-btn"
                          disabled={snappingKey === snapId}
                          onClick={() =>
                            void handleSnapSingleStat(
                              snapId,
                              {
                                kicker: `RECORD · ${yearLabel}`,
                                title: entry.title,
                                value: entry.value_label,
                                subtitle: [
                                  entry.date ? shortDate(entry.date) : null,
                                  item.name,
                                ]
                                  .filter(Boolean)
                                  .join(" · "),
                                badge: entry.broken_in_scope
                                  ? "NEW THIS YEAR"
                                  : undefined,
                                avatarUrl: entry.holder?.avatar_url,
                                avatarName: entry.holder?.display_name,
                                footerRight: yearLabel,
                              },
                              `record-${entry.category}`
                            )
                          }
                        >
                          <Camera size={12} strokeWidth={1.5} aria-hidden="true" />
                          {snappingKey === snapId ? "Saving…" : "PNG"}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : null}

            {races.length > 0 ? (
              <div className="cp-subpanel">
                <span className="cp-stat-label">Closest races · photo finishes</span>
                <div className="cp-race-list">
                  {races.map((race) => {
                    const total = Math.max(1, race.first_value + race.second_value);
                    const firstPct = Math.max(
                      15,
                      Math.min(85, Math.round((race.first_value / total) * 100))
                    );
                    const secondPct = 100 - firstPct;
                    return (
                      <div key={race.category} className="cp-race-row">
                        <div className="cp-race-head">
                          <strong>{race.title}</strong>
                          <span className="cp-stat-sub">
                            margin {fmt(race.margin)} {race.unit_label} (
                            {race.margin_pct.toFixed(1)}%)
                          </span>
                        </div>
                        <div className="cp-race-contenders">
                          <span className="cp-race-contender">
                            <Avatar
                              src={race.first.avatar_url}
                              name={race.first.display_name}
                              round
                            />
                            <span>
                              {race.first.display_name} ·{" "}
                              {fmt(race.first_value)}
                            </span>
                          </span>
                          <span className="cp-race-contender cp-race-contender--right">
                            <span>
                              {fmt(race.second_value)} ·{" "}
                              {race.second.display_name}
                            </span>
                            <Avatar
                              src={race.second.avatar_url}
                              name={race.second.display_name}
                              round
                            />
                          </span>
                        </div>
                        <div className="cp-race-bar" aria-hidden="true">
                          <div
                            className="cp-race-fill cp-race-fill--first"
                            style={{ width: `${firstPct}%` }}
                          />
                          <div
                            className="cp-race-fill cp-race-fill--second"
                            style={{ width: `${secondPct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        );
      }

      case "capsule": {
        const drought = stats.longest_gap ?? null;
        const peakHour = checkpoint.time_records?.peak_single_hour ?? null;
        const cursedHours = checkpoint.extras?.cursed_hours ?? null;
        const milestones = checkpoint.extras?.milestones ?? [];

        const midnightShare = (() => {
          if (checkpoint.time_records) {
            return checkpoint.time_records.midnight_to_5am_share;
          }
          if (!stats.clock.length || stats.total === 0) return null;
          let count = 0;
          for (const cell of stats.clock) {
            if (cell.hour >= 0 && cell.hour < 5) count += cell.count;
          }
          return count / stats.total;
        })();

        const midnightCount = checkpoint.time_records?.midnight_to_5am_count;

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Records &amp; Time Capsule</span>
              <h2 className="cp-slide-title">Extremes &amp; archive milestones</h2>
            </header>

            <div className="cp-kpi-grid">
              <div className="cp-stat-tile">
                <span className="cp-stat-label">Longest drought</span>
                <strong className="cp-stat-value">
                  {drought ? formatDrought(drought.seconds) : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {drought
                    ? `${shortDate(drought.from)} → ${shortDate(drought.to)}`
                    : "no silence gap recorded"}
                </span>
              </div>

              <div className="cp-stat-tile">
                <span className="cp-stat-label">Peak 1h chaos</span>
                <strong className="cp-stat-value">
                  {peakHour ? `${fmt(peakHour.count)} msgs` : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {peakHour
                    ? `${peakHour.hour_bucket}${
                        peakHour.top_channel
                          ? ` · #${peakHour.top_channel}`
                          : ""
                      }`
                    : "extended hourly record unavailable"}
                </span>
              </div>

              <div className="cp-stat-tile">
                <span className="cp-stat-label">
                  Sleep window · Ghost town hour
                </span>
                <strong className="cp-stat-value">
                  {cursedHours ? cursedHours.sleep_window : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {cursedHours
                    ? `Quietest hour: ${formatHour(cursedHours.ghost_town_hour)}`
                    : "no quiet-hour record"}
                </span>
              </div>

              <div className="cp-stat-tile">
                <span className="cp-stat-label">Midnight–05:00 ratio</span>
                <strong className="cp-stat-value">
                  {midnightShare !== null ? pct(midnightShare) : "—"}
                </strong>
                <span className="cp-stat-sub">
                  {midnightCount !== undefined
                    ? `${fmt(midnightCount)} after-midnight messages`
                    : "after-midnight activity share"}
                </span>
              </div>
            </div>

            <div className="cp-subpanel">
              <div className="cp-sparkline-head">
                <span>Archive milestone messages</span>
                <span>
                  <Zap size={12} strokeWidth={1.5} aria-hidden="true" />{" "}
                  {milestones.length > 0
                    ? `${milestones.length} checkpoints`
                    : "Time capsule"}
                </span>
              </div>
              {milestones.length > 0 ? (
                <ol className="cp-milestone-list">
                  {milestones.slice(0, 5).map((entry) => (
                    <li
                      key={`${entry.threshold}-${entry.message.id}`}
                      className="cp-milestone-item"
                    >
                      <div className="cp-milestone-head">
                        <span className="cp-milestone-tag">
                          #{fmt(entry.threshold)}
                        </span>
                        <span className="cp-milestone-meta">
                          <strong>{entry.message.author_name}</strong> ·{" "}
                          {messageTimestamp(entry.message.timestamp)}
                        </span>
                      </div>
                      <p className="cp-milestone-quote">
                        {entry.message.content.trim() ? (
                          <MessageMarkdown
                            content={excerpt(entry.message.content, 160)}
                            inline
                          />
                        ) : (
                          "No text content in this message."
                        )}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="cp-quiet-note">
                  Milestone message excerpts are unavailable or redacted in this
                  view.
                </p>
              )}
            </div>
          </div>
        );
      }

      case "share":
      default: {
        if (!cardMetrics) return null;
        const topEmojis = stats.top_reactions.slice(0, 3);

        return (
          <div className="cp-slide cp-slide--share">
            <header className="cp-slide-head">
              <span className="cp-kicker">Shareable Summary Card</span>
              <h2 className="cp-slide-title">Ready to save or share</h2>
            </header>

            <div className="cp-share-layout">
              <div
                className={`cp-card-preview cp-card-preview--${cardAspect}`}
                aria-label="Checkpoint summary card preview"
              >
                <div className="cp-card-top">
                  <span className="cp-card-kicker">
                    CHECKPOINT · {yearLabel.toUpperCase()}
                  </span>
                  <span className="cp-card-scope">{scopeLabel}</span>
                </div>
                <strong className="cp-card-title">
                  {focus_author ? focus_author.display_name : item.name}
                </strong>
                <div className="cp-card-hero">
                  <strong>{fmt(stats.total)}</strong>
                  <span>{stats.total === 1 ? "message" : "messages"}</span>
                </div>
                <div className="cp-card-badge">
                  <strong>{archetype.title}</strong>
                  <span>{archetype.evidence}</span>
                </div>
                <div className="cp-card-stats">
                  {cardMetrics.kpis.map((kpi) => (
                    <div key={kpi.label}>
                      <span>{kpi.label}</span>
                      <strong>{kpi.value}</strong>
                      <small className="cp-card-sub">{kpi.sub}</small>
                    </div>
                  ))}
                </div>
                <div className="cp-card-highlights">
                  <div>
                    <span>{cardMetrics.leftHighlight.label}</span>
                    <strong>{cardMetrics.leftHighlight.value}</strong>
                    <small className="cp-card-sub">
                      {cardMetrics.leftHighlight.sub}
                    </small>
                  </div>
                  <div>
                    <span>{cardMetrics.rightHighlight.label}</span>
                    <strong>{cardMetrics.rightHighlight.value}</strong>
                    <small className="cp-card-sub">
                      {cardMetrics.rightHighlight.sub}
                    </small>
                  </div>
                </div>
                {topEmojis.length > 0 ? (
                  <div className="cp-card-emojis">
                    {topEmojis.map((reaction) => (
                      <span
                        className="cp-card-emoji-item"
                        key={reaction.emoji_id ?? reaction.emoji}
                      >
                        <CheckpointEmoji
                          emoji={reaction.emoji}
                          emojiId={reaction.emoji_id}
                          size={32}
                        />
                        <span>{compact(reaction.count)}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
                {cardMetrics.round2Badge ? (
                  <div className="cp-card-r2-badge">
                    <span>{cardMetrics.round2Badge.label}</span>
                    <strong>{cardMetrics.round2Badge.value}</strong>
                  </div>
                ) : null}
                <div className="cp-card-footer">
                  <span>discord-messages-exporter</span>
                  <span>local archive</span>
                </div>
              </div>

              <div className="cp-share-actions">
                <div className="cp-share-aspect">
                  <span className="cp-stat-label">Preview frame</span>
                  <div className="scope-toggle" role="group" aria-label="Preview aspect ratio">
                    <button
                      type="button"
                      aria-pressed={cardAspect === "portrait"}
                      onClick={() => setCardAspect("portrait")}
                    >
                      4:5 Portrait
                    </button>
                    <button
                      type="button"
                      aria-pressed={cardAspect === "landscape"}
                      onClick={() => setCardAspect("landscape")}
                    >
                      16:10 Wide
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  className="primary-button"
                  onClick={() => void handleDownloadPng()}
                  disabled={downloading}
                >
                  <Download size={16} strokeWidth={1.5} aria-hidden="true" />
                  {downloading ? "Rendering PNG…" : "Download PNG"}
                </button>

                <button
                  type="button"
                  className="glass-button"
                  onClick={() => void handleCopySummary()}
                >
                  {copied ? (
                    <Check size={16} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Copy size={16} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  {copied ? "Copied summary" : "Copy summary"}
                </button>

                {extraShareActions}

                {downloadError ? (
                  <p className="console-error" role="alert">
                    {downloadError}
                  </p>
                ) : null}

                <p className="cp-quiet-note">
                  PNG exports at 1080×1350 locally in your browser with no
                  external upload.
                </p>
              </div>
            </div>
          </div>
        );
      }
    }
  }

  const useYearMenu = availableYears.length > 5;

  return (
    <div className="export-view checkpoint-page">
      {header ?? (
        <header className="cp-shared-header">
          <div className="cp-shared-title">
            <span className="module-kicker">Discord Checkpoint</span>
            <h1>{item.name}</h1>
          </div>
          <span className="cp-scope-chip">{scopeLabel}</span>
        </header>
      )}

      <section className="checkpoint-toolbar" aria-label="Checkpoint scope">
        <div className="cp-toolbar-left">
          {useYearMenu ? (
            <SelectMenu
              id="checkpointYearSelect"
              label="Year"
              value={selectedYear === null ? "all" : String(selectedYear ?? "")}
              options={yearOptions}
              onChange={(value) => {
                setPlaying(false);
                onYearChange(value === "all" ? null : Number(value));
              }}
            />
          ) : availableYears.length > 0 ? (
            <div className="cp-year-group" role="group" aria-label="Year">
              {availableYears.map((year) => (
                <button
                  key={year}
                  type="button"
                  className="cp-year-pill"
                  aria-pressed={selectedYear === year}
                  onClick={() => {
                    setPlaying(false);
                    onYearChange(year);
                  }}
                >
                  {year}
                </button>
              ))}
              <button
                type="button"
                className="cp-year-pill"
                aria-pressed={selectedYear === null}
                onClick={() => {
                  setPlaying(false);
                  onYearChange(null);
                }}
              >
                All time
              </button>
            </div>
          ) : null}

          {singleAuthorExport ? (
            <span className="cp-scope-chip">{scopeLabel}</span>
          ) : (
            <div className="cp-author-select">
              <SelectMenu
                id="checkpointAuthorSelect"
                label="Author focus"
                value={selectedAuthor}
                options={authorOptions}
                onChange={(value) => {
                  setPlaying(false);
                  onAuthorChange(value);
                }}
              />
            </div>
          )}
        </div>

        <div className="cp-toolbar-right">
          <div className="scope-toggle" role="group" aria-label="View mode">
            <button
              type="button"
              aria-pressed={viewMode === "story"}
              onClick={() => setViewMode("story")}
            >
              <Presentation size={14} strokeWidth={1.5} aria-hidden="true" />
              Story
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "grid"}
              onClick={() => {
                setPlaying(false);
                setViewMode("grid");
              }}
            >
              <LayoutGrid size={14} strokeWidth={1.5} aria-hidden="true" />
              All cards
            </button>
          </div>

          <button
            type="button"
            className={`soft-button${
              viewMode === "story" && safeSlide === slideCount - 1
                ? " cp-jump-active"
                : ""
            }`}
            onClick={() => {
              setViewMode("story");
              goToSlide(slideCount - 1, true);
            }}
          >
            <Sparkles size={14} strokeWidth={1.5} aria-hidden="true" />
            Jump to card
          </button>
        </div>
      </section>

      {checkpointError ? (
        <p className="console-error" role="alert">
          {checkpointError}
        </p>
      ) : null}

      {checkpointLoading && !checkpoint ? (
        <div className="module-empty" role="status">
          <p>Building your Checkpoint recap…</p>
        </div>
      ) : !checkpoint ? null : checkpoint.stats.total === 0 ? (
        <div className="module-empty">
          <p>
            No messages were found for {yearLabel}
            {selectedAuthor ? " with the selected author focus" : ""}.
          </p>
          <div className="cp-empty-actions">
            {selectedYear !== null ? (
              <button
                type="button"
                className="primary-button"
                onClick={() => onYearChange(null)}
              >
                Switch to All time
              </button>
            ) : null}
            {selectedAuthor ? (
              <button
                type="button"
                className="soft-button"
                onClick={() => onAuthorChange("")}
              >
                Show {wholeScopeLabel.toLowerCase()}
              </button>
            ) : null}
          </div>
        </div>
      ) : viewMode === "story" ? (
        <section
          className="checkpoint-stage"
          aria-label="Checkpoint slideshow"
          onTouchStart={onStageTouchStart}
          onTouchEnd={onStageTouchEnd}
        >
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            Slide {safeSlide + 1} of {slideCount}:{" "}
            {activeSlides[safeSlide]?.title ?? ""}
          </div>

          <div
            className="cp-progress"
            role="tablist"
            aria-label="Slides"
            style={{ "--cp-slide-count": slideCount } as CSSProperties}
          >
            {activeSlides.map((s, idx) => {
              const isCompleted = idx < safeSlide;
              const isActive = idx === safeSlide;
              const animateFill =
                isActive &&
                playing &&
                !reducedMotion &&
                safeSlide < slideCount - 1;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`cp-progress-segment${
                    isCompleted ? " cp-progress-segment--done" : ""
                  }${isActive ? " cp-progress-segment--active" : ""}`}
                  aria-label={`Slide ${idx + 1}: ${s.title}`}
                  aria-current={isActive ? "step" : undefined}
                  onClick={() => goToSlide(idx, true)}
                >
                  <span
                    key={
                      animateFill
                        ? `fill-${safeSlide}-${yearLabel}-${selectedAuthor}`
                        : undefined
                    }
                    className={`cp-progress-fill${
                      animateFill ? " cp-progress-fill--animating" : ""
                    }`}
                  />
                </button>
              );
            })}
          </div>

          <div
            className="cp-stage-body"
            key={`${activeSlides[safeSlide]?.id ?? "cover"}-${yearLabel}-${selectedAuthor}`}
          >
            {activeSlides[safeSlide]
              ? renderSlideContent(activeSlides[safeSlide].id)
              : null}
          </div>

          <footer className="cp-controls">
            <div className="cp-counter">
              <span className="cp-counter-num">
                {String(safeSlide + 1).padStart(2, "0")} /{" "}
                {String(slideCount).padStart(2, "0")}
              </span>
              <span className="cp-counter-title">
                {activeSlides[safeSlide]?.title ?? ""}
              </span>
            </div>

            <div className="cp-control-buttons">
              {!reducedMotion ? (
                <button
                  type="button"
                  className="soft-button"
                  aria-pressed={playing}
                  aria-label={
                    playing ? "Pause auto-advance" : "Play auto-advance"
                  }
                  onClick={() => {
                    if (!playing && safeSlide === slideCount - 1) {
                      setSlide(0);
                      setPlaying(true);
                    } else {
                      setPlaying((current) => !current);
                    }
                  }}
                >
                  {playing ? (
                    <Pause size={14} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Play size={14} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  {playing ? "Pause" : "Play"}
                </button>
              ) : null}

              <button
                type="button"
                className="soft-button"
                disabled={safeSlide === 0}
                onClick={prevSlide}
              >
                <ChevronLeft size={15} strokeWidth={1.5} aria-hidden="true" />
                Prev
              </button>

              <button
                type="button"
                className={
                  safeSlide === slideCount - 2 ? "primary-button" : "soft-button"
                }
                onClick={nextSlide}
              >
                {safeSlide === slideCount - 1 ? (
                  <>
                    <RotateCcw
                      size={14}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    Replay
                  </>
                ) : safeSlide === slideCount - 2 ? (
                  <>
                    Summary card
                    <ChevronRight
                      size={15}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  </>
                ) : (
                  <>
                    Next
                    <ChevronRight
                      size={15}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  </>
                )}
              </button>
            </div>
          </footer>
        </section>
      ) : (
        <section className="checkpoint-grid" aria-label="All Checkpoint cards">
          {activeSlides.map((s, idx) => (
            <article
              key={s.id}
              className={`cp-grid-card${s.wide ? " cp-grid-card--wide" : ""}`}
            >
              <div className="cp-grid-card-num">
                {String(idx + 1).padStart(2, "0")} · {s.title}
              </div>
              {renderSlideContent(s.id)}
            </article>
          ))}
        </section>
      )}
    </div>
  );
}
