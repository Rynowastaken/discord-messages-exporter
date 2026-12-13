import type { CheckpointAuthor, CheckpointData, ExportMode } from "../types";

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

function sanitizeAuthor<T extends CheckpointAuthor>(author: T): T {
  return {
    ...author,
    avatar_url: safeAvatarUrl(author.avatar_url),
  };
}

function sanitizeAvatarsDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAvatarsDeep(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      if (key === "avatar_url") {
        copy[key] = typeof val === "string" ? safeAvatarUrl(val) : null;
      } else {
        copy[key] = sanitizeAvatarsDeep(val);
      }
    }
    return copy as T;
  }
  return value;
}

export function sanitizeCheckpointData(
  data: CheckpointData,
  options: SanitizeOptions = {}
): CheckpointData {
  const cloned = structuredClone(data);
  if (cloned.focus_author) {
    cloned.focus_author = sanitizeAuthor(cloned.focus_author);
  }
  cloned.top_authors_rich = cloned.top_authors_rich.map((a) =>
    sanitizeAuthor(a)
  );
  if (cloned.top_sidekick) {
    cloned.top_sidekick = {
      ...cloned.top_sidekick,
      primary: sanitizeAuthor(cloned.top_sidekick.primary),
      partner: sanitizeAuthor(cloned.top_sidekick.partner),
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
  if (cloned.superlatives) {
    cloned.superlatives = sanitizeAvatarsDeep(cloned.superlatives);
  }
  if (cloned.dynamics) {
    cloned.dynamics = sanitizeAvatarsDeep(cloned.dynamics);
  }
  if (cloned.social_extras) {
    cloned.social_extras = sanitizeAvatarsDeep(cloned.social_extras);
  }
  if (cloned.narrative_arcs) {
    cloned.narrative_arcs = sanitizeAvatarsDeep(cloned.narrative_arcs);
  }
  if (cloned.records_board) {
    cloned.records_board = sanitizeAvatarsDeep(cloned.records_board);
  }
  if (cloned.language) {
    cloned.language = sanitizeAvatarsDeep(cloned.language);
  }
  if (cloned.rituals) {
    cloned.rituals = sanitizeAvatarsDeep(cloned.rituals);
  }
  if (cloned.memory_gems) {
    cloned.memory_gems = sanitizeAvatarsDeep(cloned.memory_gems);
  }
  if (cloned.focus_deep_dive) {
    cloned.focus_deep_dive = sanitizeAvatarsDeep(cloned.focus_deep_dive);
  }

  if (options.redactHighlights) {
    cloned.highlights = { longest: null, first: null, last: null };
    cloned.stats.longest_message = null;
    cloned.stats.first_message = null;
    cloned.stats.last_message = null;
    if (cloned.content_gems) {
      cloned.content_gems = {
        ...cloned.content_gems,
        most_reacted: null,
      };
    }
    if (cloned.extras) {
      cloned.extras = {
        ...cloned.extras,
        milestones: [],
      };
    }
    if (cloned.memory_gems) {
      cloned.memory_gems = [];
    }
    if (cloned.narrative_arcs) {
      cloned.narrative_arcs = {
        ...cloned.narrative_arcs,
        returning_legends: cloned.narrative_arcs.returning_legends.map(
          (legend) => ({
            ...legend,
            comeback_message: null,
          })
        ),
      };
    }
    if (cloned.language) {
      cloned.language = {
        ...cloned.language,
        copypastas: [],
      };
    }
    if (cloned.focus_deep_dive) {
      cloned.focus_deep_dive = {
        ...cloned.focus_deep_dive,
        personal_records: {
          ...cloned.focus_deep_dive.personal_records,
          most_reacted: null,
          longest_message: null,
        },
      };
    }
  }

  if (options.redactWordsAndDomains) {
    cloned.stats.top_words = [];
    cloned.stats.top_domains = [];
    if (cloned.content_gems) {
      cloned.content_gems = {
        ...cloned.content_gems,
        distinctive_words: [],
      };
    }
    if (cloned.language) {
      cloned.language = {
        ...cloned.language,
        inside_jokes: [],
        copypastas: [],
      };
    }
    if (cloned.focus_deep_dive) {
      cloned.focus_deep_dive = {
        ...cloned.focus_deep_dive,
        vocabulary_fingerprint: [],
      };
    }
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

export function shareViewKey(
  year: number | null | undefined,
  authorId?: string
): string {
  return `${year ?? "all"}:${authorId || "*"}`;
}
