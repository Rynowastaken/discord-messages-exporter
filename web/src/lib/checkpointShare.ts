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
    cloned.superlatives = cloned.superlatives.map((award) => ({
      ...award,
      winner: sanitizeAuthor(award.winner),
    }));
  }
  if (cloned.dynamics) {
    cloned.dynamics = {
      ...cloned.dynamics,
      conversation_starters: cloned.dynamics.conversation_starters.map(
        (entry) => ({
          ...entry,
          author: sanitizeAuthor(entry.author),
        })
      ),
      conversation_closers: cloned.dynamics.conversation_closers.map(
        (entry) => ({
          ...entry,
          author: sanitizeAuthor(entry.author),
        })
      ),
      silence_breakers: cloned.dynamics.silence_breakers.map((entry) => ({
        ...entry,
        author: sanitizeAuthor(entry.author),
      })),
      fastest_responders: cloned.dynamics.fastest_responders.map((entry) => ({
        ...entry,
        author: sanitizeAuthor(entry.author),
      })),
      ping_pong_pairs: cloned.dynamics.ping_pong_pairs.map((pair) => ({
        ...pair,
        primary: sanitizeAuthor(pair.primary),
        partner: sanitizeAuthor(pair.partner),
      })),
      longest_monologue: cloned.dynamics.longest_monologue
        ? {
            ...cloned.dynamics.longest_monologue,
            author: sanitizeAuthor(cloned.dynamics.longest_monologue.author),
          }
        : null,
    };
  }
  if (cloned.social_extras) {
    cloned.social_extras = {
      ...cloned.social_extras,
      inseparable_duos: cloned.social_extras.inseparable_duos.map((pair) => ({
        ...pair,
        primary: sanitizeAuthor(pair.primary),
        partner: sanitizeAuthor(pair.partner),
      })),
      one_sided_crushes: cloned.social_extras.one_sided_crushes.map((pair) => ({
        ...pair,
        primary: sanitizeAuthor(pair.primary),
        partner: sanitizeAuthor(pair.partner),
      })),
      channel_cliques: cloned.social_extras.channel_cliques.map((clique) => ({
        ...clique,
        regulars: clique.regulars.map((a) => sanitizeAuthor(a)),
      })),
    };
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
