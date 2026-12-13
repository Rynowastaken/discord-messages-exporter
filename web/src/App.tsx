import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import useJobs from "./hooks/useJobs";
import { useHashRoute } from "./hooks/useHashRoute";
import { api, isActive } from "./api";
import TopBar from "./components/TopBar";
import TitleBar from "./components/TitleBar";
import ArchiveBackdrop from "./components/ArchiveBackdrop";
import ScrollEdgeBlur from "./components/ScrollEdgeBlur";
import { applyAppearance } from "./lib/appearance";
import { usesCustomTitleBar } from "./lib/desktop";
import type { Identity, StartPayload, TokenStatus } from "./types";

const ConsolePage = lazy(() => import("./pages/ConsolePage"));
const DashboardPage = lazy(() => import("./pages/DashboardPage"));
const ExplorerPage = lazy(() => import("./pages/ExplorerPage"));
const InsightsPage = lazy(() => import("./pages/InsightsPage"));
const MessagesPage = lazy(() => import("./pages/MessagesPage"));
const CheckpointPage = lazy(() => import("./pages/CheckpointPage"));
const TokenPrompt = lazy(() => import("./components/TokenPrompt"));

export default function App() {
  const route = useHashRoute();
  const jobsState = useJobs({ pollSelectedJob: route.name === "export" });
  const [sessionToken, setSessionToken] = useState("");
  const [sessionIsBot, setSessionIsBot] = useState(false);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);
  const [tokenPromptOpen, setTokenPromptOpen] = useState(false);
  const [tokenPromptShown, setTokenPromptShown] = useState(false);
  const identityRequest = useRef(0);
  const activeJob = jobsState.jobs.find((item) => isActive(item.status));
  const section =
    route.name === "dashboard"
      ? "dashboard"
      : route.name === "export"
        ? "export"
        : "explorer";
  const customTitleBar = usesCustomTitleBar();

  useEffect(() => {
    const titles: Record<string, string> = {
      dashboard: "Dashboard",
      export: "Export",
      explorer: "Explorer",
      messages: "Messages",
      insights: "Insights",
      checkpoint: "Checkpoint",
    };
    document.title = `${titles[route.name] ?? "Console"} · Discord Messages Exporter`;
  }, [route.name]);

  useEffect(() => {
    api
      .settings()
      .then((data) => {
        applyAppearance(data.settings.appearance, data.settings.background_url);
      })
      .catch(() => {
        // The stylesheet's default palette is already applied.
      });
  }, []);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "auto" });
  }, [route.name, "exportId" in route ? route.exportId : ""]);

  const fetchIdentity = useCallback(
    async (
      token?: string,
      isBot?: boolean,
      options: { reportError?: boolean } = {}
    ): Promise<Identity> => {
      const { reportError = true } = options;
      const requestId = ++identityRequest.current;
      setIdentityLoading(true);
      try {
        const data = await api.me(
          token ? { token, is_bot: Boolean(isBot) } : {}
        );
        if (requestId === identityRequest.current) {
          setIdentity(data.user);
          setIdentityError(null);
        }
        return data.user;
      } catch (err) {
        if (requestId === identityRequest.current && reportError) {
          setIdentityError(
            err instanceof Error ? err.message : String(err)
          );
        }
        throw err;
      } finally {
        if (requestId === identityRequest.current) setIdentityLoading(false);
      }
    },
    []
  );

  // A server token is shared by everyone using this console; verify it once
  // when the status poll first reports it. It takes precedence over any token
  // left in session state.
  useEffect(() => {
    if (jobsState.serverToken) {
      setSessionToken("");
      setSessionIsBot(false);
      fetchIdentity().catch(() => {});
    }
  }, [jobsState.serverToken, fetchIdentity]);

  // Prompt once on the first page load when there is no usable credential.
  useEffect(() => {
    if (jobsState.loading || tokenPromptShown || sessionToken) return;
    if (!jobsState.serverToken) {
      setTokenPromptOpen(true);
      setTokenPromptShown(true);
    }
  }, [jobsState.loading, jobsState.serverToken, sessionToken, tokenPromptShown]);

  // A saved keychain token that Discord rejects gets replaced, not retried.
  useEffect(() => {
    if (
      identityError &&
      identityError.toLowerCase().includes("rejected") &&
      !identityLoading &&
      jobsState.tokenSource === "stored" &&
      !tokenPromptShown
    ) {
      setTokenPromptOpen(true);
      setTokenPromptShown(true);
    }
  }, [
    identityError,
    identityLoading,
    jobsState.tokenSource,
    tokenPromptShown,
  ]);

  // With no server token and no session token there is no identity to show.
  useEffect(() => {
    if (!jobsState.serverToken && !sessionToken) {
      identityRequest.current += 1;
      setIdentity(null);
      setIdentityError(null);
      setIdentityLoading(false);
    }
  }, [jobsState.serverToken, sessionToken]);

  const handleToken = useCallback(
    async (token: string, isBot: boolean): Promise<Identity | null> => {
      const trimmed = String(token || "").trim();
      if (!trimmed) {
        identityRequest.current += 1;
        setSessionToken("");
        setSessionIsBot(false);
        setIdentityError(null);
        setIdentity(null);
        if (jobsState.serverToken) {
          await fetchIdentity().catch(() => {});
        } else {
          setIdentityLoading(false);
        }
        return null;
      }
      const user = await fetchIdentity(trimmed, isBot, {
        reportError: false,
      });
      setSessionToken(trimmed);
      setSessionIsBot(Boolean(isBot));
      return user;
    },
    [fetchIdentity, jobsState.serverToken]
  );

  async function handleStart(payload: StartPayload) {
    setSessionToken(payload.token ?? "");
    setSessionIsBot(Boolean(payload.is_bot));
    return jobsState.startJob(payload);
  }

  async function handleTokenConnected(status: TokenStatus) {
    if (status.configured && status.user) {
      setIdentity(status.user);
      setIdentityError(null);
      setSessionToken("");
      setSessionIsBot(false);
      setTokenPromptOpen(false);
    } else if (!status.configured) {
      setIdentity(null);
      setIdentityError(null);
      setSessionToken("");
      setSessionIsBot(false);
    }
    await jobsState.refresh();
  }

  return (
    <div className={`app${customTitleBar ? " app--custom-titlebar" : ""}`}>
      {customTitleBar ? <TitleBar /> : null}
      <a className="skip-link" href="#content">
        Skip to content
      </a>
      <div className="app-backdrop" aria-hidden="true" />
      <ArchiveBackdrop />
      <div className="shell">
        <TopBar
          section={section}
          exportId={"exportId" in route ? route.exportId : undefined}
          tokenSet={jobsState.serverToken || Boolean(sessionToken)}
          onTokenClick={() => setTokenPromptOpen(true)}
        />

        <div className="page">
          <main id="content" tabIndex={-1}>
            <Suspense
              fallback={
                <div className="module-empty" role="status">
                  <p>Loading view…</p>
                </div>
              }
            >
              {route.name === "dashboard" ? (
                <DashboardPage
                  jobsState={jobsState}
                  identity={identity}
                  identityError={identityError}
                  identityLoading={identityLoading}
                />
              ) : null}

              {route.name === "export" ? (
                <ConsolePage
                  jobsState={jobsState}
                  activeJob={activeJob}
                  sessionToken={sessionToken}
                  sessionIsBot={sessionIsBot}
                  identity={identity}
                  identityError={identityError}
                  identityLoading={identityLoading}
                  onStart={handleStart}
                  onToken={handleToken}
                  onRequestToken={() => setTokenPromptOpen(true)}
                />
              ) : null}

              {route.name === "explorer" ? <ExplorerPage /> : null}

              {route.name === "messages" ? (
                <MessagesPage
                  key={route.exportId}
                  exportId={route.exportId}
                  initialQuery={route.query}
                />
              ) : null}

              {route.name === "insights" ? (
                <InsightsPage key={route.exportId} exportId={route.exportId} />
              ) : null}

              {route.name === "checkpoint" ? (
                <CheckpointPage
                  key={route.exportId}
                  exportId={route.exportId}
                  initialYear={route.year}
                  initialAuthor={route.author}
                />
              ) : null}
            </Suspense>
          </main>
        </div>
      </div>
      <ScrollEdgeBlur />
      {tokenPromptOpen ? (
        <Suspense fallback={null}>
          <TokenPrompt
            open={tokenPromptOpen}
            onClose={() => setTokenPromptOpen(false)}
            onConnected={(status) => {
              void handleTokenConnected(status);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
