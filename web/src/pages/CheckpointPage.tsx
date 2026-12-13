import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileCode2 } from "lucide-react";
import CheckpointViewer from "../components/CheckpointViewer";
import ExportHeader from "../components/ExportHeader";
import { ApiError, api, isAbortError } from "../api";
import { navigate } from "../hooks/useHashRoute";
import { compact, fmt } from "../lib/format";
import type {
  CheckpointData,
  ExportDetailResponse,
  SelectOption,
} from "../types";

interface CheckpointPageProps {
  exportId: string;
  initialYear?: string;
  initialAuthor?: string;
}

function checkpointFetchKey(
  exportId: string,
  year: number | null | undefined,
  author: string
): string {
  const yearPart =
    year === undefined ? "auto" : year === null ? "all" : String(year);
  return `${exportId}|${yearPart}|${author}`;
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

  const [exportingHtml, setExportingHtml] = useState(false);
  const [exportHtmlError, setExportHtmlError] = useState<string | null>(null);
  const [redactQuotes, setRedactQuotes] = useState(false);
  const [redactWords, setRedactWords] = useState(false);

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
  const lastFetchedKeyRef = useRef<string | null>(null);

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
    const requestKey = checkpointFetchKey(
      exportId,
      selectedYear,
      selectedAuthor
    );
    if (lastFetchedKeyRef.current === requestKey) {
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();
    setCheckpointLoading(true);
    setCheckpointError(null);

    api
      .exportCheckpoint(
        exportId,
        {
          year: selectedYear,
          author: selectedAuthor || undefined,
        },
        controller.signal
      )
      .then((data) => {
        if (cancelled) return;
        lastFetchedKeyRef.current = checkpointFetchKey(
          exportId,
          data.checkpoint.year,
          selectedAuthor
        );
        setCheckpoint(data.checkpoint);
        setCheckpointError(null);
        if (selectedYear === undefined) {
          setSelectedYear(data.checkpoint.year);
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        lastFetchedKeyRef.current = null;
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
      controller.abort();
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

  async function retryIndexing() {
    setRetrying(true);
    setDetailError(null);
    lastFetchedKeyRef.current = null;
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

  async function handleExportHtml() {
    if (!detail?.export || exportingHtml) return;
    setExportingHtml(true);
    setExportHtmlError(null);
    try {
      const blob = await api.exportCheckpointHtml(exportId, {
        includeAllYears: true,
        topAuthorsLimit: 12,
        redactHighlights: redactQuotes,
        redactWordsAndDomains: redactWords,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const slug = detail.export.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40);
      link.href = url;
      link.download = `checkpoint-${slug || "archive"}.html`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setExportHtmlError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingHtml(false);
    }
  }

  const item = detail?.export ?? null;
  const facets = detail?.facets ?? null;
  const singleAuthorExport =
    item?.metadata?.mode === "author" || (facets?.authors.length ?? 0) <= 1;
  const wholeScopeLabel =
    item?.metadata?.mode === "channel" ? "Whole channel" : "Whole server";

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

  const extraShareActions = (
    <div className="cp-html-export-box">
      <button
        type="button"
        className="soft-button"
        onClick={() => void handleExportHtml()}
        disabled={exportingHtml || !checkpoint}
      >
        <FileCode2 size={16} strokeWidth={1.5} aria-hidden="true" />
        {exportingHtml ? "Bundling HTML…" : "Export Interactive HTML"}
      </button>
      <div className="cp-html-options">
        <label>
          <input
            type="checkbox"
            checked={redactQuotes}
            onChange={(e) => setRedactQuotes(e.target.checked)}
          />
          Redact message quotes
        </label>
        <label>
          <input
            type="checkbox"
            checked={redactWords}
            onChange={(e) => setRedactWords(e.target.checked)}
          />
          Hide top words &amp; domains
        </label>
      </div>
      {exportHtmlError ? (
        <p className="console-error" role="alert">
          {exportHtmlError}
        </p>
      ) : null}
    </div>
  );

  return (
    <CheckpointViewer
      mode="live"
      item={item}
      checkpoint={checkpoint}
      availableYears={checkpoint?.available_years ?? []}
      authorOptions={authorOptions}
      selectedYear={selectedYear}
      selectedAuthor={selectedAuthor}
      onYearChange={setSelectedYear}
      onAuthorChange={setSelectedAuthor}
      singleAuthorExport={singleAuthorExport}
      checkpointLoading={checkpointLoading}
      checkpointError={checkpointError}
      exportId={exportId}
      header={<ExportHeader item={item} active="checkpoint" />}
      extraShareActions={extraShareActions}
    />
  );
}
