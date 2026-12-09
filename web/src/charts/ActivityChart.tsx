import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { fmt } from "../lib/format";

interface Bucket {
  label: string;
  count: number;
}

interface ActivityChartProps {
  days: Array<{ day: string; count: number }>;
}

function bucketsFor(days: Array<{ day: string; count: number }>): Bucket[] {
  const sorted = [...days]
    .filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.day))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  if (!sorted.length) return [];
  const counts = new Map(sorted.map((entry) => [entry.day, entry.count]));
  const first = sorted[0].day;
  const last = sorted[sorted.length - 1].day;
  const firstMs = Date.parse(`${first}T00:00:00Z`);
  const lastMs = Date.parse(`${last}T00:00:00Z`);
  const spanDays = Math.round((lastMs - firstMs) / 86_400_000) + 1;
  if (spanDays <= 260) {
    const buckets: Bucket[] = [];
    for (
      let cursor = firstMs;
      cursor <= lastMs;
      cursor += 86_400_000
    ) {
      const label = new Date(cursor).toISOString().slice(0, 10);
      buckets.push({ label, count: counts.get(label) ?? 0 });
    }
    return buckets;
  }
  const monthTotals = new Map<string, number>();
  for (const entry of sorted) {
    const monthKey = entry.day.slice(0, 7);
    monthTotals.set(monthKey, (monthTotals.get(monthKey) ?? 0) + entry.count);
  }
  const months: Bucket[] = [];
  const start = new Date(firstMs);
  const end = new Date(lastMs);
  let year = start.getUTCFullYear();
  let month = start.getUTCMonth();
  while (
    year < end.getUTCFullYear() ||
    (year === end.getUTCFullYear() && month <= end.getUTCMonth())
  ) {
    const label = `${year}-${String(month + 1).padStart(2, "0")}`;
    months.push({ label, count: monthTotals.get(label) ?? 0 });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return months;
}

function ActivityChart({ days }: ActivityChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [width, setWidth] = useState(720);
  const chartRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const hitRefs = useRef<Array<SVGRectElement | null>>([]);
  const gradientId = useId();
  const buckets = useMemo(() => bucketsFor(days), [days]);
  const height = 190;
  const pad = 8;

  useEffect(() => {
    const element = chartRef.current;
    if (!element) return undefined;
    const measure = () => setWidth(Math.max(320, element.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const geometry = useMemo(() => {
    const counts = buckets.map((bucket) => bucket.count);
    const flat = new Set(counts).size === 1;
    const max = Math.max(1, ...counts) + (flat ? 1 : 0);
    const step = buckets.length > 1 ? width / (buckets.length - 1) : width;
    const points = buckets.map((bucket, index) => ({
      x: buckets.length > 1 ? index * step : width / 2,
      y: height - (bucket.count / max) * (height - pad * 2) - pad,
      bucket,
    }));
    const line = points
      .map(
        (point, index) =>
          `${index ? "L" : "M"}${point.x.toFixed(1)},${point.y.toFixed(1)}`
      )
      .join(" ");
    const area = `${line} L${width},${height} L0,${height} Z`;
    const peak = buckets.reduce(
      (best, bucket) => (bucket.count > best.count ? bucket : best),
      buckets[0] ?? { label: "—", count: 0 }
    );
    return { flat, step, points, line, area, peak };
  }, [buckets, width]);

  if (!buckets.length) {
    return (
      <div className="chart-empty">
        <p>No dated messages for this selection.</p>
      </div>
    );
  }

  function positionTooltip(x: number, y: number) {
    pointerRef.current = { x, y };
    const el = tooltipRef.current;
    if (!el) return;
    el.style.left = `${Math.min(x + 12, window.innerWidth - 180)}px`;
    el.style.top = `${Math.min(y + 14, window.innerHeight - 64)}px`;
  }

  function moveFocus(next: number) {
    const clamped = Math.max(0, Math.min(buckets.length - 1, next));
    setFocusIndex(clamped);
    hitRefs.current[clamped]?.focus();
  }

  function onHitKeyDown(event: KeyboardEvent<SVGRectElement>, index: number) {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(buckets.length - 1);
    }
  }

  const { flat, step, points, line, area, peak } = geometry;
  const selected = hover !== null ? buckets[hover] : null;
  const monthly = buckets[0]?.label.length === 7;
  const activeFocusIndex = Math.min(focusIndex, Math.max(0, buckets.length - 1));

  return (
    <article className="insight-panel insight-panel--wide">
      <header className="insight-panel-head">
        <div>
          <span className="module-kicker">Activity</span>
          <h2>Messages over time</h2>
        </div>
        <p>
          {monthly ? "Monthly buckets" : "Daily buckets"} · peak{" "}
          <strong>{fmt(peak.count)}</strong> on {peak.label}
        </p>
      </header>

      {buckets.length === 1 ? (
        <div className="activity-single">
          <span className="activity-single-bar" aria-hidden="true" />
          <div>
            <strong>{fmt(buckets[0].count)}</strong>
            <span>{buckets[0].label}</span>
          </div>
        </div>
      ) : (
        <div className="activity-chart" ref={chartRef}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`Messages over time. Peak ${peak.count} on ${peak.label}. Use arrow keys to inspect buckets.`}
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" className="activity-fill-start" />
                <stop offset="100%" className="activity-fill-end" />
              </linearGradient>
            </defs>
            <line
              x1="0"
              y1={height - pad}
              x2={width}
              y2={height - pad}
              className="activity-axis"
            />
            {flat ? null : <path d={area} fill={`url(#${gradientId})`} />}
            <path d={line} className="activity-line" />
            {buckets.length <= 60
              ? points.map((point) => (
                  <circle
                    key={`dot-${point.bucket.label}`}
                    cx={point.x}
                    cy={point.y}
                    r="2.2"
                    className="activity-point"
                  />
                ))
              : null}
            {points.map((point, index) => (
              <g key={point.bucket.label}>
                <rect
                  ref={(node) => {
                    hitRefs.current[index] = node;
                  }}
                  x={Math.max(0, point.x - step / 2)}
                  y={0}
                  width={Math.max(2, step)}
                  height={height}
                  className="activity-hit"
                  onMouseEnter={(event: ReactMouseEvent<SVGRectElement>) => {
                    pointerRef.current = { x: event.clientX, y: event.clientY };
                    setHover(index);
                  }}
                  onMouseMove={(event: ReactMouseEvent<SVGRectElement>) => {
                    positionTooltip(event.clientX, event.clientY);
                  }}
                  onFocus={(event) => {
                    setFocusIndex(index);
                    const rect = event.currentTarget.getBoundingClientRect();
                    pointerRef.current = {
                      x: rect.left + rect.width / 2,
                      y: rect.top,
                    };
                    setHover(index);
                  }}
                  onMouseLeave={() => setHover(null)}
                  onBlur={() => setHover(null)}
                  onKeyDown={(event) => onHitKeyDown(event, index)}
                  tabIndex={index === activeFocusIndex ? 0 : -1}
                  role="button"
                  aria-label={`${point.bucket.label}: ${point.bucket.count} messages`}
                />
                {hover === index ? (
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r="4"
                    className="activity-dot"
                  />
                ) : null}
              </g>
            ))}
          </svg>
          <div className="activity-readout" aria-live="polite">
            {selected
              ? `${selected.label} · ${fmt(selected.count)} messages`
              : `${buckets[0]?.label} → ${buckets[buckets.length - 1]?.label}`}
          </div>
          {hover !== null && buckets[hover]
            ? createPortal(
                <div
                  ref={tooltipRef}
                  className="chart-tooltip"
                  role="tooltip"
                  style={{
                    left: Math.min(
                      pointerRef.current.x + 12,
                      window.innerWidth - 180
                    ),
                    top: Math.min(
                      pointerRef.current.y + 14,
                      window.innerHeight - 64
                    ),
                  }}
                >
                  <strong>{buckets[hover].label}</strong>
                  <span>
                    {fmt(buckets[hover].count)}{" "}
                    {buckets[hover].count === 1 ? "message" : "messages"}
                  </span>
                </div>,
                document.body
              )
            : null}
        </div>
      )}
    </article>
  );
}

export default memo(ActivityChart);
