import { memo, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { fmt } from "../lib/format";

export interface ClockSelection {
  /** SQLite weekday: 0 = Sunday … 6 = Saturday. */
  weekday: number;
  hour: number;
}

interface PostingClockProps {
  cells: Array<{ weekday: number; hour: number; count: number }>;
  timezoneLabel?: string;
  selected?: ClockSelection | null;
  onSelect?: (selection: ClockSelection | null) => void;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function sqliteWeekday(row: number): number {
  return row === 6 ? 0 : row + 1;
}

function PostingClock({
  cells,
  timezoneLabel,
  selected = null,
  onSelect,
}: PostingClockProps) {
  const tzLabel = timezoneLabel?.trim() || "local";
  const [hover, setHover] = useState<{
    row: number;
    hour: number;
    count: number;
  } | null>(null);
  const [focusCell, setFocusCell] = useState<{ row: number; hour: number }>({
    row: 0,
    hour: 0,
  });
  const tooltipRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const { values, max, total, busiest } = useMemo(() => {
    const gridValues = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
    let peak = 0;
    let sum = 0;
    let best = { weekday: 0, hour: 0, count: 0 };
    for (const cell of cells) {
      const row = (cell.weekday + 6) % 7; // SQLite: 0 = Sunday.
      if (row < 0 || row > 6 || cell.hour < 0 || cell.hour > 23) continue;
      gridValues[row][cell.hour] = cell.count;
      sum += cell.count;
      if (cell.count > peak) {
        peak = cell.count;
        best = { weekday: row, hour: cell.hour, count: cell.count };
      }
    }
    return { values: gridValues, max: Math.max(1, peak), total: sum, busiest: best };
  }, [cells]);

  if (!total) {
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
    el.style.left = `${Math.min(x + 12, window.innerWidth - 190)}px`;
    el.style.top = `${Math.min(y + 14, window.innerHeight - 76)}px`;
  }

  function moveFocus(row: number, hour: number) {
    const clampedRow = Math.max(0, Math.min(6, row));
    const clampedHour = Math.max(0, Math.min(23, hour));
    setFocusCell({ row: clampedRow, hour: clampedHour });
    cellRefs.current.get(`${clampedRow}-${clampedHour}`)?.focus();
  }

  function onCellKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    row: number,
    hour: number
  ) {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocus(row, hour + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocus(row, hour - 1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(row + 1, hour);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(row - 1, hour);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(row, 0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(row, 23);
    }
  }

  const interactive = Boolean(onSelect);
  const selectedRow = selected ? (selected.weekday + 6) % 7 : null;
  const selectedCount =
    selectedRow === null || !selected
      ? null
      : values[selectedRow][selected.hour] ?? 0;
  const selectedLabel = selected
    ? `${WEEKDAYS[(selected.weekday + 6) % 7]} ${String(
        selected.hour
      ).padStart(2, "0")}:00 ${tzLabel}`
    : null;
  const readout = hover
    ? `${WEEKDAYS[hover.row]} ${String(hover.hour).padStart(
        2,
        "0"
      )}:00 ${tzLabel} · ${fmt(hover.count)} ${
        hover.count === 1 ? "message" : "messages"
      }`
    : selectedLabel
      ? `${selectedLabel} · ${fmt(selectedCount ?? 0)} ${
          selectedCount === 1 ? "message" : "messages"
        }${interactive ? " · click again to clear" : ""}`
      : interactive
        ? "Click or press Enter on a cell to show messages from that weekday and hour."
        : "Hover or use arrow keys on a cell to read its message count.";

  return (
    <article className="insight-panel clock-panel">
      <header className="insight-panel-head">
        <div>
          <span className="module-kicker">Posting clock</span>
          <h2>When the archive is active</h2>
        </div>
        <p>
          Busiest {WEEKDAYS[busiest.weekday]} at{" "}
          {String(busiest.hour).padStart(2, "0")}:00 {tzLabel} ·{" "}
          {fmt(busiest.count)}{" "}
          {busiest.count === 1 ? "message" : "messages"}
        </p>
      </header>

      <p className="clock-caption">
        Each cell is one hour of the week. Brighter cells have more messages.
        Times are {tzLabel}. Use arrow keys to move between hours.
      </p>

      <div className="clock-scroll">
        <div
          className="clock-grid"
          role="group"
          aria-label={`Messages by weekday and hour, ${tzLabel}`}
        >
          <span className="clock-axis-title">{tzLabel}</span>
          {Array.from({ length: 24 }, (_, hour) => (
            <span key={hour} className="clock-hour">
              {hour % 3 === 0 || hour === 23
                ? String(hour).padStart(2, "0")
                : ""}
            </span>
          ))}
          {values.map((row, weekday) => (
            <div className="clock-row" key={WEEKDAYS[weekday]}>
              <span className="clock-day">{WEEKDAYS[weekday]}</span>
              {row.map((count, hour) => {
                const ratio = count / max;
                const isSelected =
                  selectedRow === weekday && selected?.hour === hour;
                const isFocusTarget =
                  focusCell.row === weekday && focusCell.hour === hour;
                const style = {
                  background:
                    count === 0
                      ? "rgba(255,255,255,.035)"
                      : `color-mix(in srgb, var(--primary) ${Math.round(
                          (0.12 + ratio * 0.78) * 100
                        )}%, transparent)`,
                };
                const title = `${WEEKDAYS[weekday]} ${String(
                  hour
                ).padStart(2, "0")}:00 ${tzLabel} · ${fmt(count)} messages`;
                return (
                  <button
                    key={hour}
                    type="button"
                    ref={(node) => {
                      const key = `${weekday}-${hour}`;
                      if (node) cellRefs.current.set(key, node);
                      else cellRefs.current.delete(key);
                    }}
                    className={`clock-cell${
                      interactive ? " clock-cell--interactive" : ""
                    }${isSelected ? " clock-cell--selected" : ""}`}
                    style={style}
                    tabIndex={isFocusTarget ? 0 : -1}
                    aria-pressed={interactive ? isSelected : undefined}
                    aria-label={`${title}${isSelected ? ", selected" : ""}`}
                    onKeyDown={(event) => onCellKeyDown(event, weekday, hour)}
                    onMouseEnter={(event: ReactMouseEvent<HTMLButtonElement>) => {
                      pointerRef.current = { x: event.clientX, y: event.clientY };
                      setHover({ row: weekday, hour, count });
                    }}
                    onMouseMove={(event: ReactMouseEvent<HTMLButtonElement>) => {
                      positionTooltip(event.clientX, event.clientY);
                    }}
                    onMouseLeave={() => setHover(null)}
                    onFocus={(event) => {
                      setFocusCell({ row: weekday, hour });
                      const rect = event.currentTarget.getBoundingClientRect();
                      pointerRef.current = {
                        x: rect.left + rect.width / 2,
                        y: rect.bottom,
                      };
                      setHover({ row: weekday, hour, count });
                    }}
                    onBlur={() => setHover(null)}
                    onClick={
                      interactive
                        ? () =>
                            onSelect?.(
                              isSelected
                                ? null
                                : { weekday: sqliteWeekday(weekday), hour }
                            )
                        : undefined
                    }
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="clock-legend">
        <span>fewer</span>
        <span className="clock-legend-bar" aria-hidden="true" />
        <span>more messages</span>
        <span className="clock-legend-note">per hour · {tzLabel}</span>
      </div>
      <p className="clock-readout" aria-live="polite">
        {readout}
      </p>
      <p className="sr-only">
        Busiest hour is {WEEKDAYS[busiest.weekday]} at{" "}
        {String(busiest.hour).padStart(2, "0")}:00 with {busiest.count}{" "}
        messages. The grid is one tab stop; use arrow keys to move between
        hours.
      </p>
      {hover
        ? createPortal(
            <div
              ref={tooltipRef}
              className="clock-tooltip"
              role="tooltip"
              style={{
                left: Math.min(
                  pointerRef.current.x + 12,
                  window.innerWidth - 190
                ),
                top: Math.min(
                  pointerRef.current.y + 14,
                  window.innerHeight - 76
                ),
              }}
            >
              <strong>
                {WEEKDAYS[hover.row]} {String(hover.hour).padStart(2, "0")}:00{" "}
                {tzLabel}
              </strong>
              <span>
                {fmt(hover.count)}{" "}
                {hover.count === 1 ? "message" : "messages"}
              </span>
              {interactive ? <em>Click to filter</em> : null}
            </div>,
            document.body
          )
        : null}
    </article>
  );
}

export default memo(PostingClock);
