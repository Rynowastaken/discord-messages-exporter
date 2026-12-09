import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Moon, Sun } from "lucide-react";
import CheckpointViewer from "./components/CheckpointViewer";
import {
  shareViewKey,
  type CheckpointShareBundle,
} from "./lib/checkpointShare";
import { fmt } from "./lib/format";
import type { ExportSummary, SelectOption } from "./types";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/explorer.css";

function readBundle(): CheckpointShareBundle | null {
  const el = document.getElementById("checkpoint-data");
  if (!el?.textContent) return null;
  const raw = el.textContent.trim();
  if (!raw || raw === "__CHECKPOINT_BUNDLE_JSON__") return null;
  try {
    return JSON.parse(raw) as CheckpointShareBundle;
  } catch {
    return null;
  }
}

function SharedCheckpointApp() {
  const bundle = useMemo(() => readBundle(), []);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const attr = document.documentElement.getAttribute("data-theme");
    return attr === "dark" ? "dark" : "light";
  });
  const [selectedYear, setSelectedYear] = useState<number | null>(
    () => bundle?.default_year ?? null
  );
  const [selectedAuthor, setSelectedAuthor] = useState<string>("");

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
  };

  if (!bundle) {
    return (
      <main className="app-shell">
        <div className="module-empty" role="alert">
          <p className="console-error">
            No embedded Checkpoint bundle was found in this file.
          </p>
        </div>
      </main>
    );
  }

  const key = shareViewKey(selectedYear, selectedAuthor);
  const checkpoint =
    bundle.views[key] ??
    bundle.views[shareViewKey(selectedYear, "*")] ??
    Object.values(bundle.views)[0] ??
    null;

  const totalMessages = checkpoint?.scope_total ?? 0;
  const item: ExportSummary = {
    id: "shared",
    kind: "job",
    name: bundle.meta.title,
    status: "ready",
    progress: 1,
    indexed: totalMessages,
    message_count: totalMessages,
    size_bytes: 0,
    created_at: bundle.meta.exported_at,
    modified_at: bundle.meta.exported_at,
    metadata: { mode: bundle.meta.mode },
    error: null,
    has_attachments: false,
  };

  const wholeScopeLabel =
    bundle.meta.mode === "channel" ? "Whole channel" : "Whole server";
  const singleAuthorExport =
    bundle.meta.mode === "author" || bundle.authors.length <= 1;

  const authorOptions: SelectOption[] = [
    { value: "", label: wholeScopeLabel },
    ...bundle.authors.map((a) => ({
      value: a.id,
      label: `${a.name} (${fmt(a.count)})`,
    })),
  ];

  const header = (
    <header className="cp-shared-header">
      <div className="cp-shared-title">
        <span className="module-kicker">Discord Checkpoint</span>
        <h1>{bundle.meta.title}</h1>
      </div>
      <button
        type="button"
        className="soft-button"
        onClick={toggleTheme}
        aria-label="Toggle color theme"
      >
        {theme === "light" ? (
          <Moon size={15} strokeWidth={1.5} aria-hidden="true" />
        ) : (
          <Sun size={15} strokeWidth={1.5} aria-hidden="true" />
        )}
        {theme === "light" ? "Dark" : "Light"}
      </button>
    </header>
  );

  return (
    <main className="app-shell">
      <CheckpointViewer
        mode="shared"
        item={item}
        checkpoint={checkpoint}
        availableYears={bundle.available_years}
        authorOptions={authorOptions}
        selectedYear={selectedYear}
        selectedAuthor={selectedAuthor}
        onYearChange={setSelectedYear}
        onAuthorChange={(authorId) => setSelectedAuthor(authorId)}
        singleAuthorExport={singleAuthorExport}
        header={header}
      />
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

createRoot(root).render(
  <React.StrictMode>
    <SharedCheckpointApp />
  </React.StrictMode>
);
