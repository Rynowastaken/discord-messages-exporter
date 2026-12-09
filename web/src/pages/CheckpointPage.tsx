import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { TouchEvent } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileText,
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
  Sparkles,
} from "lucide-react";
import RelationMap from "../charts/RelationMap";
import Avatar from "../components/Avatar";
import ExportHeader from "../components/ExportHeader";
import MessageMarkdown from "../components/MessageMarkdown";
import SelectMenu from "../components/SelectMenu";
import { ApiError, api } from "../api";
import { navigate } from "../hooks/useHashRoute";
import {
  aggregateSparkline,
  buildCheckpointCardMetrics,
  evaluateArchetype,
  formatCheckpointSummaryText,
  renderCheckpointCardPng,
} from "../lib/checkpointCardCanvas";
import { messageTimestamp } from "../lib/exportView";
import { compact, dateSpan, fmt, shortDate } from "../lib/format";
import type {
  CheckpointArchetypeId,
  CheckpointData,
  ExportDetailResponse,
  SelectOption,
} from "../types";
import "../styles/checkpoint.css";

interface CheckpointPageProps {
  exportId: string;
  initialYear?: string;
  initialAuthor?: string;
}

type ViewMode = "story" | "grid";
type HighlightTab = "longest" | "first" | "last";
type CardAspect = "portrait" | "landscape";

const SLIDE_TITLES = [
  "Opening",
  "Volume & Rhythm",
  "Top Channels",
  "Top Voices & Sidekick",
  "Emojis & Signature Words",
  "Archetype & Highlight",
  "Shareable Summary Card",
] as const;

const SLIDE_COUNT = SLIDE_TITLES.length;
const AUTO_ADVANCE_MS = 7000;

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
        className="checkpoint-emoji-img"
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
    <span className="checkpoint-emoji-text">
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

export default function CheckpointPage({
  exportId,
  initialYear,
  initialAuthor,
}: CheckpointPageProps) {
  const [detail, setDetail] = useState<ExportDetailResponse | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [checkpoint, setCheckpoint] = useState<CheckpointData | null>(null);
  const [checkpointLoading, setCheckpointLoading] = useState(false);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [pollKey, setPollKey] = useState(0);

  // Scope state: undefined = let backend choose default year; null = All time; number = YYYY
  const [selectedYear, setSelectedYear] = useState<number | null | undefined>(
    () => {
      if (initialYear === "all") return null;
      if (initialYear && /^\d{4}$/.test(initialYear)) return Number(initialYear);
      return undefined;
    }
  );
  const [selectedAuthor, setSelectedAuthor] = useState<string>(
    () => initialAuthor ?? ""
  );

  // Story UI state
  const [viewMode, setViewMode] = useState<ViewMode>("story");
  const [slide, setSlide] = useState(0);
  const [reducedMotion, setReducedMotion] = useState<boolean>(
    prefersReducedMotion
  );
  const [playing, setPlaying] = useState<boolean>(() => !prefersReducedMotion());
  const [activeSparkIndex, setActiveSparkIndex] = useState<number | null>(null);
  const [highlightTab, setHighlightTab] = useState<HighlightTab>("longest");
  const [cardAspect, setCardAspect] = useState<CardAspect>("portrait");
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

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

  const loadDetail = useCallback(async () => {
    try {
      const data = await api.exportDetail(exportId);
      setDetail(data);
      setDetailError(null);
      return data;
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [exportId]);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    async function poll() {
      const data = await loadDetail();
      if (cancelled || !data) return;
      if (
        data.export.status === "indexing" ||
        data.export.status === "unindexed"
      ) {
        timer = window.setTimeout(() => void poll(), 1200);
      }
    }
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [loadDetail, pollKey]);

  useEffect(() => {
    if (detail?.export.status !== "ready") return undefined;
    let cancelled = false;
    setCheckpointLoading(true);
    setCheckpointError(null);

    api
      .exportCheckpoint(exportId, {
        year: selectedYear,
        author: selectedAuthor || undefined,
      })
      .then((data) => {
        if (cancelled) return;
        setCheckpoint(data.checkpoint);
        setCheckpointError(null);
        if (selectedYear === undefined) {
          setSelectedYear(data.checkpoint.year);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 409) {
          setPollKey((value) => value + 1);
          return;
        }
        setCheckpointError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setCheckpointLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [detail?.export.status, exportId, selectedYear, selectedAuthor]);

  useEffect(() => {
    if (selectedYear === undefined) return;
    const params = new URLSearchParams();
    params.set("year", selectedYear === null ? "all" : String(selectedYear));
    if (selectedAuthor) params.set("author", selectedAuthor);
    navigate(
      `#/explorer/${encodeURIComponent(exportId)}/checkpoint?${params.toString()}`,
      true
    );
  }, [exportId, selectedYear, selectedAuthor]);

  useEffect(() => {
    setActiveSparkIndex(null);
    if (!checkpoint) return;
    if (checkpoint.highlights.longest?.content.trim()) {
      setHighlightTab("longest");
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
      slide >= SLIDE_COUNT - 1
    ) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setSlide((current) => {
        const next = Math.min(SLIDE_COUNT - 1, current + 1);
        if (next === SLIDE_COUNT - 1) setPlaying(false);
        return next;
      });
    }, AUTO_ADVANCE_MS);
    return () => window.clearTimeout(timer);
  }, [viewMode, playing, reducedMotion, checkpoint, slide]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const goToSlide = useCallback((index: number, pauseAuto = true) => {
    const clamped = Math.max(0, Math.min(SLIDE_COUNT - 1, index));
    setSlide(clamped);
    if (pauseAuto || clamped === SLIDE_COUNT - 1) {
      setPlaying(false);
    }
  }, []);

  const nextSlide = useCallback(() => {
    setPlaying(false);
    setSlide((current) => (current >= SLIDE_COUNT - 1 ? 0 : current + 1));
  }, []);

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
            if (!current && slide === SLIDE_COUNT - 1) {
              setSlide(0);
              return true;
            }
            return !current;
          });
        }
      } else if (/^[1-7]$/.test(event.key)) {
        event.preventDefault();
        goToSlide(Number(event.key) - 1, true);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewMode, nextSlide, prevSlide, goToSlide, reducedMotion, slide]);

  async function retryIndexing() {
    setRetrying(true);
    setDetailError(null);
    try {
      await api.reindexExport(exportId);
      setPollKey((value) => value + 1);
      await loadDetail();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  }

  const archetype = useMemo(
    () => (checkpoint ? evaluateArchetype(checkpoint) : null),
    [checkpoint]
  );

  const sparkline = useMemo(
    () => (checkpoint ? aggregateSparkline(checkpoint.stats.activity) : []),
    [checkpoint]
  );

  const yearLabel =
    selectedYear === null
      ? "All time"
      : String(selectedYear ?? checkpoint?.year ?? "All time");

  const item = detail?.export ?? null;
  const facets = detail?.facets ?? null;
  const singleAuthorExport =
    item?.metadata?.mode === "author" || (facets?.authors.length ?? 0) <= 1;
  const wholeScopeLabel =
    item?.metadata?.mode === "channel" ? "Whole channel" : "Whole server";

  const scopeLabel = checkpoint?.focus_author
    ? `Focused on ${checkpoint.focus_author.display_name}`
    : singleAuthorExport && facets?.authors[0]
      ? `Focused on ${facets.authors[0].name}`
      : wholeScopeLabel;

  const authorOptions: SelectOption[] = useMemo(
    () => [
      { value: "", label: wholeScopeLabel },
      ...(facets?.authors ?? []).map((author) => ({
        value: author.id,
        label: `${author.name} (${fmt(author.count)})`,
      })),
    ],
    [facets?.authors, wholeScopeLabel]
  );

  const yearOptions: SelectOption[] = useMemo(() => {
    const years = checkpoint?.available_years ?? [];
    return [
      ...years.map((year) => ({ value: String(year), label: String(year) })),
      { value: "all", label: "All time" },
    ];
  }, [checkpoint?.available_years]);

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

  if (!detail && !detailError) {
    return (
      <div className="module-empty" role="status">
        <p>Opening the export index…</p>
      </div>
    );
  }

  if (!detail || !item) {
    return (
      <div className="module-empty">
        <p className="console-error" role="alert">
          {detailError ?? "Export not found."}
        </p>
        <a className="soft-button" href="#/explorer">
          Back to Explorer
        </a>
      </div>
    );
  }

  if (item.status === "failed") {
    return (
      <div className="export-view">
        <ExportHeader item={item} active="checkpoint" />
        <div className="module-empty">
          <p className="console-error" role="alert">
            {item.error ?? "Indexing failed."}
          </p>
          <button
            type="button"
            className="primary-button"
            onClick={() => void retryIndexing()}
            disabled={retrying}
          >
            {retrying ? "Retrying…" : "Retry indexing"}
          </button>
        </div>
      </div>
    );
  }

  if (item.status !== "ready") {
    return (
      <div className="export-view">
        <ExportHeader item={item} active="checkpoint" />
        <div className="indexing-panel" role="status">
          <span className="module-kicker">Indexing</span>
          <h2>Preparing your Checkpoint recap</h2>
          <p>
            {compact(item.indexed)} messages indexed. Your Checkpoint slides
            will unlock as soon as indexing finishes.
          </p>
          <div
            className="progress-track"
            role="progressbar"
            aria-label="Indexing export"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(item.progress * 100)}
          >
            <div
              className="progress-fill"
              style={{
                width: `${Math.max(2, Math.round(item.progress * 100))}%`,
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  function renderSlideContent(index: number) {
    if (!checkpoint || !archetype || !item) return null;
    const { stats, focus_author, top_authors_rich, top_sidekick } = checkpoint;

    switch (index) {
      case 0: {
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

      case 1: {
        const maxCount = Math.max(1, ...sparkline.map((p) => p.count));
        const peakPoint = sparkline.reduce<(typeof sparkline)[number] | null>(
          (best, point) => (!best || point.count > best.count ? point : best),
          null
        );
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
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Volume & Rhythm</span>
              <h2 className="cp-slide-title">How the pace held up</h2>
              <span className="cp-pill">
                <Moon size={13} strokeWidth={1.5} aria-hidden="true" />
                {pct(stats.night_share)} posted 00:00–06:00{" "}
                {stats.timezone_label || "local"}
              </span>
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

            {sparkline.length > 0 ? (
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
            ) : null}
          </div>
        );
      }

      case 2: {
        const multiChannel =
          stats.channels > 1 && stats.top_channels.length > 1;
        if (!multiChannel) {
          const buckets = stats.length_buckets.slice(0, 5);
          const maxBucket = Math.max(1, ...buckets.map((b) => b.count));
          return (
            <div className="cp-slide">
              <header className="cp-slide-head">
                <span className="cp-kicker">Channel Pulse & Content Mix</span>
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
          </div>
        );
      }

      case 3: {
        const voices = top_authors_rich.slice(0, 5);
        const maxVoice = Math.max(1, voices[0]?.count ?? 1);
        const showCadenceFallback = voices.length <= 1 && !top_sidekick;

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
            <RelationMap graph={checkpoint.relation_graph} />
          </div>
        );
      }

      case 4: {
        const topReactions = stats.top_reactions.slice(0, 5);
        const topWords = stats.top_words.slice(0, 8);
        const topDomains = stats.top_domains.slice(0, 4);
        const hasCustomEmoji = topReactions.some((r) => Boolean(r.emoji_id));
        const maxWord = Math.max(1, ...topWords.map((w) => w.count));

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Emojis & Signature Words</span>
              <h2 className="cp-slide-title">How the room sounded</h2>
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
                      return (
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
                      );
                    })}
                  </div>
                ) : (
                  <p className="cp-quiet-note">No recurring words indexed.</p>
                )}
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

      case 5: {
        const longest = checkpoint.highlights.longest;
        const first = checkpoint.highlights.first;
        const last = checkpoint.highlights.last;

        const activeMoment =
          highlightTab === "longest"
            ? longest
              ? {
                  author: longest.author_name,
                  meta: `${fmt(longest.length)} characters`,
                  content: longest.content,
                }
              : null
            : highlightTab === "first"
              ? first
                ? {
                    author: first.author_name,
                    meta: messageTimestamp(first.timestamp),
                    content: first.content,
                  }
                : null
              : last
                ? {
                    author: last.author_name,
                    meta: messageTimestamp(last.timestamp),
                    content: last.content,
                  }
                : null;

        return (
          <div className="cp-slide">
            <header className="cp-slide-head">
              <span className="cp-kicker">Archetype & Highlight</span>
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
                <div className="cp-highlight-tabs" role="tablist">
                  {(
                    [
                      ["longest", "Longest"],
                      ["first", "First"],
                      ["last", "Last"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={highlightTab === key}
                      className="cp-tab-chip"
                      onClick={() => {
                        setPlaying(false);
                        setHighlightTab(key);
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {activeMoment ? (
                  <div className="cp-moment-body">
                    <div className="cp-moment-meta">
                      <strong>{activeMoment.author}</strong>
                      <span>{activeMoment.meta}</span>
                    </div>
                    <p className="cp-moment-quote">
                      {activeMoment.content.trim() ? (
                        <MessageMarkdown
                          key={highlightTab}
                          content={excerpt(activeMoment.content, 220)}
                          inline
                        />
                      ) : (
                        "No text content in this message."
                      )}
                    </p>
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

      case 6:
      default: {
        const cardMetrics = buildCheckpointCardMetrics(checkpoint);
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

  const availableYears = checkpoint?.available_years ?? [];
  const useYearMenu = availableYears.length > 5;

  return (
    <div className="export-view checkpoint-page">
      <ExportHeader item={item} active="checkpoint" />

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
                setSelectedYear(value === "all" ? null : Number(value));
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
                    setSelectedYear(year);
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
                  setSelectedYear(null);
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
                  setSelectedAuthor(value);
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
              viewMode === "story" && slide === SLIDE_COUNT - 1
                ? " cp-jump-active"
                : ""
            }`}
            onClick={() => {
              setViewMode("story");
              goToSlide(SLIDE_COUNT - 1, true);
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
                onClick={() => setSelectedYear(null)}
              >
                Switch to All time
              </button>
            ) : null}
            {selectedAuthor ? (
              <button
                type="button"
                className="soft-button"
                onClick={() => setSelectedAuthor("")}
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
            Slide {slide + 1} of {SLIDE_COUNT}: {SLIDE_TITLES[slide]}
          </div>

          <div className="cp-progress" role="tablist" aria-label="Slides">
            {SLIDE_TITLES.map((title, idx) => {
              const isCompleted = idx < slide;
              const isActive = idx === slide;
              const animateFill =
                isActive &&
                playing &&
                !reducedMotion &&
                slide < SLIDE_COUNT - 1;
              return (
                <button
                  key={title}
                  type="button"
                  className={`cp-progress-segment${
                    isCompleted ? " cp-progress-segment--done" : ""
                  }${isActive ? " cp-progress-segment--active" : ""}`}
                  aria-label={`Slide ${idx + 1}: ${title}`}
                  aria-current={isActive ? "step" : undefined}
                  onClick={() => goToSlide(idx, true)}
                >
                  <span
                    key={animateFill ? `fill-${slide}-${yearLabel}-${selectedAuthor}` : undefined}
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
            key={`${slide}-${yearLabel}-${selectedAuthor}`}
          >
            {renderSlideContent(slide)}
          </div>

          <footer className="cp-controls">
            <div className="cp-counter">
              <span className="cp-counter-num">
                {String(slide + 1).padStart(2, "0")} /{" "}
                {String(SLIDE_COUNT).padStart(2, "0")}
              </span>
              <span className="cp-counter-title">{SLIDE_TITLES[slide]}</span>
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
                    if (!playing && slide === SLIDE_COUNT - 1) {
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
                disabled={slide === 0}
                onClick={prevSlide}
              >
                <ChevronLeft size={15} strokeWidth={1.5} aria-hidden="true" />
                Prev
              </button>

              <button
                type="button"
                className={
                  slide === SLIDE_COUNT - 2 ? "primary-button" : "soft-button"
                }
                onClick={nextSlide}
              >
                {slide === SLIDE_COUNT - 1 ? (
                  <>
                    <RotateCcw
                      size={14}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    Replay
                  </>
                ) : slide === SLIDE_COUNT - 2 ? (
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
          {SLIDE_TITLES.map((title, idx) => (
            <article
              key={title}
              className={`cp-grid-card${
                idx === SLIDE_COUNT - 1 ? " cp-grid-card--wide" : ""
              }`}
            >
              <div className="cp-grid-card-num">
                {String(idx + 1).padStart(2, "0")} · {title}
              </div>
              {renderSlideContent(idx)}
            </article>
          ))}
        </section>
      )}
    </div>
  );
}
