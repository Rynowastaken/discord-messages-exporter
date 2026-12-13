import type {
  AppSettingsResponse,
  AppearanceSettings,
  DirectoryListingResponse,
  UpdateResponse,
  BrowsePayload,
  BrowseResponse,
  ExportCheckpointResponse,
  ExportDetailResponse,
  ExportFilters,
  ExportStatsResponse,
  ExportSummary,
  ExportsResponse,
  IdentityResponse,
  InfoRequest,
  InfoResponse,
  JobResponse,
  JobStatus,
  MessagePage,
  TokenStatus,
  StartPayload,
  StatusResponse,
} from "./types";

const ACTIVE = new Set<JobStatus>([
  "queued",
  "resolving",
  "running",
  "stopping",
]);
const TERMINAL = new Set<JobStatus>([
  "done",
  "partial",
  "failed",
  "stopped",
  "empty",
]);

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error ||
      (typeof DOMException !== "undefined" && err instanceof DOMException)) &&
    err.name === "AbortError"
  );
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  timeoutMs = 60000
): Promise<T> {
  const { signal: externalSignal, headers, ...restOptions } = options;
  if (externalSignal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const response = await fetch(path, {
      ...restOptions,
      headers: {
        "Content-Type": "application/json",
        ...(headers ?? {}),
      },
      signal: controller.signal,
    });
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    if (!response.ok) {
      throw new ApiError(
        data.error || `HTTP ${response.status}`,
        response.status
      );
    }
    return data as T;
  } catch (err) {
    if (isAbortError(err)) {
      if (externalSignal?.aborted && !timedOut) {
        throw err;
      }
      throw new Error("The request timed out. Check the server and try again.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export const api = {
  status: () => request<StatusResponse>("/api/status"),
  settings: () => request<AppSettingsResponse>("/api/settings"),
  directories: (path = "") =>
    request<DirectoryListingResponse>(
      `/api/fs${path ? `?path=${encodeURIComponent(path)}` : ""}`
    ),
  update: (refresh = false) =>
    request<UpdateResponse>(`/api/update${refresh ? "?refresh=1" : ""}`),
  saveSettings: (settings: {
    output_dir: string;
    appearance?: AppearanceSettings;
    background_data_url?: string | null;
  }) =>
    request<AppSettingsResponse>(
      "/api/settings",
      {
        method: "POST",
        body: JSON.stringify(settings),
      },
      120000
    ),
  tokenStatus: () => request<TokenStatus>("/api/token"),
  setToken: (token: string, isBot: boolean, remember: boolean) =>
    request<TokenStatus>("/api/token", {
      method: "POST",
      body: JSON.stringify({ token, is_bot: isBot, remember }),
    }),
  clearToken: () =>
    request<TokenStatus>("/api/token", { method: "DELETE" }),
  me: (payload: { token?: string; is_bot?: boolean } = {}) =>
    request<IdentityResponse>("/api/me", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  info: (payload: InfoRequest) =>
    request<InfoResponse>("/api/info", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  browse: (payload: BrowsePayload) =>
    request<BrowseResponse>("/api/browse", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  startJob: (payload: StartPayload) =>
    request<JobResponse>("/api/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getJob: (id: string) => request<JobResponse>(`/api/jobs/${id}`),
  stopJob: (id: string) =>
    request<JobResponse>(`/api/jobs/${id}/stop`, {
      method: "POST",
      body: "{}",
    }),
  resumeJob: (id: string, token: string, isBot: boolean) =>
    request<JobResponse>(`/api/jobs/${id}/resume`, {
      method: "POST",
      body: JSON.stringify(
        token ? { token, is_bot: Boolean(isBot) } : {}
      ),
    }),
  downloadUrl: (id: string) => `/api/jobs/${id}/download`,
  logsDownloadUrl: () => "/api/logs",

  exports: () => request<ExportsResponse>("/api/exports"),
  exportDetail: (id: string, signal?: AbortSignal) =>
    request<ExportDetailResponse>(`/api/exports/${encodeURIComponent(id)}`, {
      signal,
    }),
  exportMessages: (
    id: string,
    filters: ExportFilters,
    offset: number,
    limit: number,
    order: "asc" | "desc",
    signal?: AbortSignal
  ) =>
    request<MessagePage>(
      `/api/exports/${encodeURIComponent(id)}/messages?${filtersQuery(
        filters,
        { offset, limit, order }
      )}`,
      { signal }
    ),
  exportMessage: (id: string, messageId: string, signal?: AbortSignal) =>
    request<{ message: Record<string, unknown>; export: unknown }>(
      `/api/exports/${encodeURIComponent(id)}/messages/${encodeURIComponent(
        messageId
      )}`,
      { signal }
    ),
  exportStats: (id: string, filters: ExportFilters, signal?: AbortSignal) =>
    request<ExportStatsResponse>(
      `/api/exports/${encodeURIComponent(id)}/stats?${filtersQuery(filters)}`,
      { signal }
    ),
  exportCheckpoint: (
    id: string,
    options: { year?: number | null; author?: string; signal?: AbortSignal } = {},
    signal?: AbortSignal
  ) => {
    const params = new URLSearchParams();
    if (options.year !== undefined && options.year !== null) {
      params.set("year", String(options.year));
    }
    if (options.author) {
      params.set("author", options.author);
    }
    const qs = params.toString();
    return request<ExportCheckpointResponse>(
      `/api/exports/${encodeURIComponent(id)}/checkpoint${qs ? `?${qs}` : ""}`,
      { signal: signal ?? options.signal }
    );
  },
  exportCheckpointHtml: async (
    id: string,
    options: {
      includeAllYears?: boolean;
      topAuthorsLimit?: number;
      redactHighlights?: boolean;
      redactWordsAndDomains?: boolean;
    } = {}
  ): Promise<Blob> => {
    const response = await fetch(
      `/api/exports/${encodeURIComponent(id)}/checkpoint/export-html`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
      }
    );
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new ApiError(
        payload.error || `HTTP ${response.status}`,
        response.status
      );
    }
    return response.blob();
  },
  importExport: (file: File) =>
    request<{ export: ExportSummary }>(
      "/api/exports/import",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Filename": encodeURIComponent(file.name),
        },
        body: file,
      },
      10 * 60 * 1000
    ),
  reindexExport: (id: string) =>
    request<{ export: ExportSummary }>(
      `/api/exports/${encodeURIComponent(id)}/reindex`,
      { method: "POST", body: "{}" }
    ),
  deleteExport: (id: string) =>
    request<{ ok: boolean }>(`/api/exports/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  exportDownloadUrl: (id: string) =>
    `/api/exports/${encodeURIComponent(id)}/download`,
};

function filtersQuery(
  filters: ExportFilters,
  extra: Record<string, string | number> = {}
): string {
  const params = new URLSearchParams();
  for (const key of ["q", "author", "channel", "from", "to"] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  if (filters.weekday !== undefined) {
    params.set("weekday", String(filters.weekday));
  }
  if (filters.hour !== undefined) {
    params.set("hour", String(filters.hour));
  }
  if (filters.content) {
    params.set("content", filters.content);
  }
  for (const [key, value] of Object.entries(extra)) {
    params.set(key, String(value));
  }
  return params.toString();
}

export function isActive(status: JobStatus): boolean {
  return ACTIVE.has(status);
}

export function isTerminal(status: JobStatus): boolean {
  return TERMINAL.has(status);
}
