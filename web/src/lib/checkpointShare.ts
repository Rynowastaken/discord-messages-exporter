import type { CheckpointData, ExportMode } from "../types";

export interface SharedArchiveMeta {
  title: string;
  mode: ExportMode;
  exported_at: string;
}

export interface SharedAuthorOption {
  id: string;
  name: string;
  count: number;
}

export interface CheckpointShareBundle {
  schema_version: 1;
  meta: SharedArchiveMeta;
  default_year: number | null;
  available_years: number[];
  authors: SharedAuthorOption[];
  /** Key format: `${year ?? "all"}:${authorId || "*"}` */
  views: Record<string, CheckpointData>;
}

export interface SanitizeOptions {
  redactHighlights?: boolean;
  redactWordsAndDomains?: boolean;
}

function safeAvatarUrl(url: string | null): string | null {
  if (!url) return null;
  return url.startsWith("https://cdn.discordapp.com/") ? url : null;
}

export function sanitizeCheckpointData(
  data: CheckpointData,
  options: SanitizeOptions = {}
): CheckpointData {
  const cloned = structuredClone(data);
  if (cloned.focus_author) {
    cloned.focus_author = {
      ...cloned.focus_author,
      avatar_url: safeAvatarUrl(cloned.focus_author.avatar_url),
    };
  }
  cloned.top_authors_rich = cloned.top_authors_rich.map((a) => ({
    ...a,
    avatar_url: safeAvatarUrl(a.avatar_url),
  }));
  if (cloned.top_sidekick) {
    cloned.top_sidekick = {
      ...cloned.top_sidekick,
      primary: {
        ...cloned.top_sidekick.primary,
        avatar_url: safeAvatarUrl(cloned.top_sidekick.primary.avatar_url),
      },
      partner: {
        ...cloned.top_sidekick.partner,
        avatar_url: safeAvatarUrl(cloned.top_sidekick.partner.avatar_url),
      },
    };
  }
  if (cloned.relation_graph) {
    cloned.relation_graph = {
      ...cloned.relation_graph,
      nodes: cloned.relation_graph.nodes.map((n) => ({
        ...n,
        avatar_url: safeAvatarUrl(n.avatar_url),
      })),
    };
  }
  if (options.redactHighlights) {
    cloned.highlights = { longest: null, first: null, last: null };
    cloned.stats.longest_message = null;
    cloned.stats.first_message = null;
    cloned.stats.last_message = null;
  }
  if (options.redactWordsAndDomains) {
    cloned.stats.top_words = [];
    cloned.stats.top_domains = [];
  }
  return cloned;
}

export function escapeJsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function shareViewKey(year: number | null | undefined, authorId?: string): string {
  return `${year ?? "all"}:${authorId || "*"}`;
}
