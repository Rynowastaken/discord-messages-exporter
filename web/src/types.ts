export type ExportMode = "author" | "channel" | "server";

export type JobStatus =
  | "queued"
  | "resolving"
  | "running"
  | "stopping"
  | "stopped"
  | "done"
  | "partial"
  | "failed"
  | "empty";

export interface Identity {
  id?: string;
  username: string;
  global_name?: string | null;
  bot: boolean;
  avatar?: string | null;
}

export interface Fields {
  mode: ExportMode;
  channel: string;
  author: string;
  server: string;
  since: string;
  until: string;
  ranges: number | string;
  workers: number | string;
  rate: number | string;
  include_attachments: boolean;
  download_attachments: boolean;
  check_total: boolean;
  is_bot: boolean;
}

export interface JobConfig {
  mode: ExportMode;
  channel: string;
  author: string;
  server: string;
  since?: string;
  until?: string;
  ranges: number;
  workers: number;
  rate: number;
  include_attachments: boolean;
  download_attachments: boolean;
  check_total: boolean;
  is_bot?: boolean;
  output_dir?: string;
}

export interface JobStats {
  ranges_total?: number;
  ranges_done?: number;
  pages?: number;
  messages_scanned?: number;
  messages_matched?: number;
  rate_limited?: number;
  elapsed?: number;
  pages_per_second?: number;
  errors?: number;
  channels_total?: number;
  channels_done?: number;
}

export interface RangeInfo {
  index: number;
  lo: number;
  hi: number;
  pages: number;
  matched: number;
  share?: number;
}

export interface ThroughputSample {
  t: number;
  pages: number;
}

export interface ThroughputPoint {
  minute: number;
  pages: number;
}

export interface ChannelProgress {
  id: string;
  name: string;
  status: string;
  ranges_total: number;
  ranges_done: number;
  pages: number;
  matched: number;
  scanned: number;
}

export interface AssemblyInfo {
  total: number;
  wrong_author: number;
  attachments: number;
  size_bytes: number;
  oldest_timestamp: string | null;
  newest_timestamp: string | null;
  duplicate_ids: number;
}

export interface JobOutput {
  download_url: string;
  download_name?: string;
  size_bytes: number;
}

export interface GuildRef {
  id: string;
  name?: string | null;
}

export interface AuthorRef {
  id?: string;
  username?: string | null;
  global_name?: string | null;
}

export interface LookupInfo {
  total_results?: number | null;
  first_timestamp?: string | null;
  first_id?: string | null;
  last_timestamp?: string | null;
  last_id?: string | null;
  note?: string | null;
}

export interface Job {
  id: string;
  status: JobStatus;
  stage: string;
  mode?: ExportMode;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  config: JobConfig;
  token_source?: string;
  channel?: GuildRef | null;
  guild?: GuildRef | null;
  author?: AuthorRef | null;
  channels?: ChannelProgress[];
  info?: LookupInfo | null;
  stats?: JobStats;
  eta_seconds?: number | null;
  assembly?: AssemblyInfo | null;
  attachment_download?: AttachmentDownloadInfo | null;
  attachment_error?: string | null;
  saved_to?: string | null;
  save_error?: string | null;
  error?: string | null;
  errors?: string[];
  token_death?: boolean;
  interrupted_reason?: string | null;
  no_access_channels?: number;
  output?: JobOutput | null;
  ranges?: RangeInfo[];
  throughput?: ThroughputSample[];
}

export interface StatusResponse {
  ok: boolean;
  version?: string;
  server_token: boolean;
  server_token_is_bot: boolean;
  token_source?: "env" | "stored" | "none";
  token_storage?: "os-keychain" | "encrypted-file" | "memory";
  jobs: Job[];
}

export interface UpdateAsset {
  name: string;
  url: string;
  size: number;
}

export interface UpdateInfo {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string | null;
  published_at: string | null;
  assets: UpdateAsset[];
  checked_at: string;
  repository: string;
  error: string | null;
}

export interface UpdateResponse {
  update: UpdateInfo;
  version: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  entries: DirectoryEntry[];
  truncated: boolean;
  error: string | null;
}

export interface DirectoryListingResponse {
  listing: DirectoryListing;
}

export type ColorScheme =
  | "content"
  | "expressive"
  | "fidelity"
  | "monochrome"
  | "neutral"
  | "tonalSpot"
  | "vibrant"
  | "rainbow"
  | "fruitSalad";

export interface AppearanceSettings {
  scheme: ColorScheme;
  colorfulness: number;
  brightness: number;
  background_brightness: number;
  background_blur: number;
}

export interface AppSettings {
  output_dir: string;
  appearance: AppearanceSettings;
  background_url: string | null;
  background_type: string | null;
}

export interface AppSettingsResponse {
  settings: AppSettings;
}

export interface TokenStatus {
  configured: boolean;
  source: "env" | "stored" | "none";
  is_bot: boolean;
  storage: "os-keychain" | "encrypted-file" | "memory";
  remembered?: boolean;
  user?: Identity;
}

export interface JobResponse {
  job: Job;
}

export interface IdentityResponse {
  user: Identity;
}

export interface GuildOption {
  id: string;
  name: string;
  icon_url?: string | null;
}

export interface ChannelOption {
  id: string;
  name: string;
}

export interface UserOption {
  id: string;
  username: string;
  global_name?: string | null;
  nick?: string | null;
  bot: boolean;
  avatar_url?: string | null;
}

export interface GuildsResponse {
  guilds: GuildOption[];
}

export interface ChannelsResponse {
  channels: ChannelOption[];
}

export interface AuthorsResponse {
  authors: UserOption[];
}

export interface MembersResponse {
  members: UserOption[];
}

export interface InfoResponse {
  mode?: ExportMode;
  channel?: GuildRef;
  guild?: GuildRef;
  author?: AuthorRef;
  info?: LookupInfo;
  channels?: ChannelOption[];
  channel_count?: number;
}

export interface InfoRequest {
  mode?: ExportMode;
  channel?: string;
  author?: string;
  server?: string;
  token?: string;
  is_bot?: boolean;
}

export interface BrowsePayload {
  kind: "guilds" | "channels" | "authors" | "members";
  server?: string;
  channel?: string;
  query?: string;
  token?: string;
  is_bot?: boolean;
}

export interface BrowseResponse {
  guilds?: GuildOption[];
  channels?: ChannelOption[];
  authors?: UserOption[];
  members?: UserOption[];
}

export interface AttachmentDownloadInfo {
  total: number;
  downloaded: number;
  skipped: number;
  failed: number;
  bytes: number;
  complete: boolean;
}

export interface StartPayload {
  mode: ExportMode;
  channel?: string;
  author?: string;
  server?: string;
  since?: string;
  until?: string;
  ranges?: number;
  workers?: number;
  rate?: number;
  include_attachments?: boolean;
  download_attachments?: boolean;
  check_total?: boolean;
  is_bot?: boolean;
  token?: string;
}

export interface ChartRun {
  id: string;
  tint?: "primary" | "accent" | null;
  author_username?: string;
  label?: string;
  status?: string;
  ranges: RangeInfo[];
  ranges_total: number;
  ranges_done: number;
  pages: number;
  pages_in_workdir: number;
  elapsed: number;
  rate_limited?: number | null;
  configured?: {
    workers?: number | null;
    rate?: number | null;
  };
  throughput: ThroughputPoint[];
  throughput_peak?: number;
  throughput_avg?: number;
}

export interface SelectOption {
  value: string;
  label: string;
  avatar?: {
    src?: string | null;
    name?: string;
    round?: boolean;
  } | null;
}

// --------------------------------------------------------------- explorer

export type ExportKind = "job" | "import";
export type ExportStatus = "unindexed" | "indexing" | "ready" | "failed";

export interface ExportMetadata {
  mode?: ExportMode;
  channel?: { id?: string; name?: string | null };
  guild?: { id?: string; name?: string | null };
  target_user_id?: string | null;
  target_username?: string | null;
  author?: {
    id?: string;
    name?: string | null;
    global_name?: string | null;
  } | null;
  ordering?: string;
  attachments_note?: string;
  channels?: Array<{ id?: string; name?: string; status?: string }>;
  window?: { since?: string | null; until?: string | null };
  crawl?: Record<string, unknown>;
}

export interface ExportSummary {
  id: string;
  kind: ExportKind;
  name: string;
  status: ExportStatus;
  progress: number;
  indexed: number;
  message_count: number | null;
  size_bytes: number;
  created_at: string;
  modified_at: string;
  metadata: ExportMetadata | null;
  error: string | null;
  has_attachments: boolean;
}

export interface FacetValue {
  id: string;
  name: string;
  count: number;
}

export type MessageContentKind =
  | "text"
  | "media"
  | "images"
  | "videos"
  | "audio"
  | "files"
  | "code"
  | "links"
  | "stickers";

export interface ContentFacet {
  id: MessageContentKind;
  count: number;
}

export interface ExportFacets {
  authors: FacetValue[];
  channels: FacetValue[];
  content: ContentFacet[];
  first_timestamp: string | null;
  last_timestamp: string | null;
}

export interface ExplorerEmbed {
  type: string | null;
  title: string | null;
  description: string | null;
  url: string | null;
  provider: string | null;
  author: string | null;
  thumbnail_url: string | null;
  image_url: string | null;
  video_url: string | null;
}

export interface ExplorerSticker {
  id: string;
  name: string | null;
  format_type: number | null;
}

export interface ExplorerMention {
  id: string;
  name: string | null;
  avatar_url: string | null;
}

export interface ExplorerMessage {
  id: string;
  timestamp: string;
  author_id: string | null;
  author_name: string | null;
  author_global_name: string | null;
  author_avatar_url: string | null;
  author_bot: boolean;
  channel_id: string | null;
  channel_name: string | null;
  content: string;
  content_length: number;
  attachment_count: number;
  reaction_count: number;
  reactions: Array<{
    emoji: string;
    emoji_id: string | null;
    count: number;
  }>;
  embeds: ExplorerEmbed[];
  stickers: ExplorerSticker[];
  mentions: ExplorerMention[];
  reply_to_id: string | null;
  edited: boolean;
}

export interface MessagePage {
  messages: ExplorerMessage[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
  export: ExportSummary;
}

export interface ExportStats {
  scope: "all" | "filtered";
  timezone: string;
  timezone_label: string;
  total: number;
  authors: number;
  channels: number;
  first_timestamp: string | null;
  last_timestamp: string | null;
  active_days: number;
  attachments: number;
  reactions: number;
  edited: number;
  replies: number;
  average_length: number;
  median_length: number;
  messages_per_active_day: number;
  night_share: number;
  reply_rate: number;
  edit_rate: number;
  attachment_rate: number;
  link_rate: number;
  longest_streak_days: number;
  busiest_day: { day: string; count: number } | null;
  busiest_hour: { weekday: number; hour: number; count: number } | null;
  longest_gap: { seconds: number; from: string; to: string } | null;
  longest_message: {
    id: string;
    author_name: string;
    length: number;
    content: string;
  } | null;
  first_message: {
    id: string;
    timestamp: string;
    author_name: string;
    content: string;
  } | null;
  last_message: {
    id: string;
    timestamp: string;
    author_name: string;
    content: string;
  } | null;
  activity: Array<{ day: string; count: number }>;
  clock: Array<{ weekday: number; hour: number; count: number }>;
  top_authors: FacetValue[];
  top_channels: FacetValue[];
  attachment_types: Array<{ type: string; count: number }>;
  top_reactions: Array<{ emoji: string; emoji_id: string | null; count: number }>;
  top_domains: Array<{ domain: string; count: number }>;
  top_words: Array<{ word: string; count: number }>;
  length_buckets: Array<{ label: string; count: number }>;
}

export interface ExportFilters {
  q?: string;
  author?: string;
  channel?: string;
  from?: string;
  to?: string;
  weekday?: number;
  hour?: number;
  content?: MessageContentKind;
}

export interface ExportsResponse {
  exports: ExportSummary[];
}

export interface ExportDetailResponse {
  export: ExportSummary;
  facets: ExportFacets | null;
}

export interface ExportStatsResponse {
  stats: ExportStats;
  export: ExportSummary;
}

export interface CheckpointAuthor {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  count: number;
  share: number;
}

export interface CheckpointFocusAuthor extends CheckpointAuthor {
  rank: number | null;
}

export interface CheckpointSidekick {
  mode: "duo" | "sidekick";
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  sent: number;
  received: number;
  total: number;
}

export type CheckpointArchetypeId =
  | "night-owl"
  | "code-crafter"
  | "link-curator"
  | "media-vault"
  | "thread-starter"
  | "essayist"
  | "town-square"
  | "steady-signal";

export type CheckpointArchetypeIcon =
  | "Moon"
  | "Code2"
  | "Link2"
  | "Image"
  | "Reply"
  | "FileText"
  | "MessagesSquare"
  | "Activity";

export interface CheckpointArchetype {
  id: CheckpointArchetypeId;
  title: string;
  icon: CheckpointArchetypeIcon;
  evidence: string;
  metric_key:
    | "night_share"
    | "code_rate"
    | "link_rate"
    | "attachment_rate"
    | "reply_rate"
    | "average_length"
    | "authors"
    | "messages_per_active_day";
  metric_value: number;
}

export interface CheckpointHighlightMessage {
  id: string;
  timestamp: string;
  author_id: string | null;
  author_name: string;
  length: number;
  content: string;
}

export interface CheckpointHighlights {
  longest: CheckpointHighlightMessage | null;
  first: CheckpointHighlightMessage | null;
  last: CheckpointHighlightMessage | null;
}

export interface CheckpointMonthlyPoint {
  month: string;
  count: number;
}

export interface CheckpointRelationNode {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  messages: number;
  replies_sent: number;
  replies_received: number;
  is_focus?: boolean;
}

export interface CheckpointRelationEdge {
  source: string;
  target: string;
  count: number;
}

export interface CheckpointRelationGraph {
  mode: "server" | "author";
  nodes: CheckpointRelationNode[];
  edges: CheckpointRelationEdge[];
  total_replies: number;
}

export type CheckpointSuperlativeId =
  | "night-owl"
  | "early-bird"
  | "novelist"
  | "one-word-sniper"
  | "question-machine"
  | "caps-shouter"
  | "reaction-magnet"
  | "link-curator"
  | "media-hoarder"
  | "ghost-reviver"
  | "edit-perfectionist"
  | "sticker-goblin";

export interface CheckpointSuperlative {
  id: CheckpointSuperlativeId;
  title: string;
  tagline: string;
  winner: CheckpointAuthor;
  metric_label: string;
  metric_value: number;
  sample_size: number;
}

export interface CheckpointPingPongPair {
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  exchanges: number;
  median_reply_sec: number;
}

export interface CheckpointMonologueRecord {
  author: CheckpointAuthor;
  channel_id: string | null;
  channel_name: string | null;
  streak_count: number;
  started_at: string;
  ended_at: string;
}

export interface CheckpointSilenceBreaker {
  author: CheckpointAuthor;
  revivals: number;
  longest_gap_sec: number;
}

export interface CheckpointDynamics {
  conversation_starters: Array<{ author: CheckpointAuthor; count: number }>;
  conversation_closers: Array<{ author: CheckpointAuthor; count: number }>;
  silence_breakers: CheckpointSilenceBreaker[];
  fastest_responders: Array<{
    author: CheckpointAuthor;
    median_reply_sec: number;
    replies: number;
  }>;
  ping_pong_pairs: CheckpointPingPongPair[];
  longest_monologue: CheckpointMonologueRecord | null;
  avg_burst_length: number;
}

export interface CheckpointPeakHourRecord {
  hour_bucket: string;
  count: number;
  top_channel: string | null;
}

export interface CheckpointTimeRecords {
  midnight_to_5am_count: number;
  midnight_to_5am_share: number;
  weekend_share: number;
  weekday_share: number;
  weekend_persona: "weekend-warrior" | "weekday-grinder" | "always-on";
  peak_single_hour: CheckpointPeakHourRecord | null;
  peak_single_day_vs_avg: number;
  active_day_coverage: number;
  longest_streak_range: { start: string; end: string; days: number } | null;
}

export interface CheckpointReactedMessage extends CheckpointHighlightMessage {
  reaction_count: number;
  top_reactions: Array<{
    emoji: string;
    emoji_id: string | null;
    count: number;
  }>;
}

export interface CheckpointDistinctiveWord {
  word: string;
  count: number;
  lift: number;
}

export interface CheckpointLaughSignature {
  style:
    | "lol-lmao"
    | "haha"
    | "cjk-laugh"
    | "emoji-laugh"
    | "skull-dead"
    | "stoic";
  label: string;
  count: number;
  rate: number;
}

export interface CheckpointContentGems {
  most_reacted: CheckpointReactedMessage | null;
  distinctive_words: CheckpointDistinctiveWord[];
  laugh_signature: CheckpointLaughSignature | null;
  question_rate: number;
  caps_rate: number;
  one_word_rate: number;
  double_text_rate: number;
}

export interface CheckpointMutualPair {
  primary: CheckpointAuthor;
  partner: CheckpointAuthor;
  sent: number;
  received: number;
  total: number;
  reciprocity: number;
}

export interface CheckpointChannelClique {
  channel_id: string;
  channel_name: string;
  total_messages: number;
  regulars: CheckpointAuthor[];
  concentration: number;
}

export interface CheckpointSocialExtras {
  inseparable_duos: CheckpointMutualPair[];
  one_sided_crushes: CheckpointMutualPair[];
  channel_cliques: CheckpointChannelClique[];
}

export interface CheckpointExtras {
  chronotype: {
    id:
      | "dawn-patrol"
      | "daywalker"
      | "sunset-crew"
      | "midnight-goblin"
      | "vampire-shift";
    title: string;
    peak_window: string;
    hourly_24: number[];
  };
  chat_dna: {
    verbosity: number;
    nocturnal: number;
    social: number;
    expressive: number;
    multimedia: number;
  };
  cursed_hours: {
    most_chaotic_minute_pace: number;
    ghost_town_hour: number;
    sleep_window: string;
  };
  milestones: Array<{
    threshold: number;
    message: CheckpointHighlightMessage;
  }>;
}

export type CheckpointEraTone =
  | "genesis"
  | "boom"
  | "peak"
  | "steady"
  | "quiet"
  | "resurgence";

export interface CheckpointEra {
  id: string;
  name: string;
  tone: CheckpointEraTone;
  start_month: string;
  end_month: string;
  months: number;
  total_messages: number;
  avg_per_month: number;
  vs_overall_avg: number;
}

export type CheckpointChannelStatus =
  | "rising"
  | "steady"
  | "fading"
  | "dormant"
  | "single-month";

export interface CheckpointChannelLifecycle {
  channel_id: string;
  channel_name: string;
  total_messages: number;
  birth_month: string;
  peak_month: string;
  peak_count: number;
  last_month: string;
  active_months: number;
  status: CheckpointChannelStatus;
}

export interface CheckpointAuthorCohort {
  year: number;
  count: number;
  notable_members: CheckpointAuthor[];
}

export interface CheckpointReturningLegend {
  author: CheckpointAuthor;
  absence_days: number;
  last_before_day: string;
  returned_day: string;
  comeback_message: CheckpointHighlightMessage | null;
}

export interface CheckpointNarrativeArcs {
  eras: CheckpointEra[];
  channel_lifecycle: CheckpointChannelLifecycle[];
  cohorts: CheckpointAuthorCohort[];
  newcomers_count: number;
  departed_veterans: Array<{
    author: CheckpointAuthor;
    last_seen_day: string;
    archive_messages: number;
  }>;
  returning_legends: CheckpointReturningLegend[];
}

export type CheckpointRecordCategory =
  | "busiest-day"
  | "busiest-hour"
  | "most-chaotic-minute"
  | "longest-message"
  | "most-reacted"
  | "longest-monologue"
  | "biggest-revival"
  | "longest-streak";

export interface CheckpointRecordEntry {
  category: CheckpointRecordCategory;
  title: string;
  value: number;
  value_label: string;
  date: string | null;
  holder: CheckpointAuthor | null;
  message_id: string | null;
  broken_in_scope?: boolean;
}

export interface CheckpointClosestRace {
  category: string;
  title: string;
  first: CheckpointAuthor;
  second: CheckpointAuthor;
  first_value: number;
  second_value: number;
  margin: number;
  margin_pct: number;
  unit_label: string;
}

export interface CheckpointRecordsBoard {
  records: CheckpointRecordEntry[];
  records_broken_count: number;
  closest_races: CheckpointClosestRace[];
}

export interface CheckpointInsideJoke {
  phrase: string;
  count: number;
  distinct_authors: number;
  top_authors: CheckpointAuthor[];
  first_seen: string;
}

export interface CheckpointCopypasta {
  snippet: string;
  length: number;
  count: number;
  distinct_authors: number;
  first_seen: string;
  first_author: CheckpointAuthor | null;
}

export interface CheckpointQuestionAnswerLatency {
  answered_questions: number;
  median_sec: number;
  p25_sec: number;
  p75_sec: number;
  fastest_sec: number | null;
  fastest_responder: CheckpointAuthor | null;
}

export interface CheckpointSentimentMonth {
  month: string;
  messages: number;
  exclamation_rate: number;
  caps_rate: number;
  laugh_rate: number;
}

export interface CheckpointCodeSwitchStats {
  text_messages: number;
  cjk_only_count: number;
  latin_only_count: number;
  mixed_count: number;
  other_count: number;
  code_switch_rate: number;
  cjk_share: number;
  latin_share: number;
}

export interface CheckpointLanguage {
  inside_jokes: CheckpointInsideJoke[];
  copypastas: CheckpointCopypasta[];
  question_answer_latency: CheckpointQuestionAnswerLatency | null;
  sentiment_monthly: CheckpointSentimentMonth[];
  code_switch: CheckpointCodeSwitchStats;
}

export interface CheckpointGreetingRitual {
  morning_count: number;
  night_count: number;
  morning_champions: Array<{
    author: CheckpointAuthor;
    count: number;
    avg_hour: number;
  }>;
  night_champions: Array<{
    author: CheckpointAuthor;
    count: number;
    avg_hour: number;
  }>;
  first_of_day_champion: { author: CheckpointAuthor; days_won: number } | null;
  last_of_day_champion: { author: CheckpointAuthor; days_won: number } | null;
}

export interface CheckpointWeeklyRitualHour {
  weekday: number;
  weekday_label: string;
  hour: number;
  count: number;
  share: number;
}

export interface CheckpointAuthorStreak {
  author: CheckpointAuthor;
  days: number;
  start: string;
  end: string;
}

export interface CheckpointAlwaysOnline {
  author: CheckpointAuthor;
  distinct_hours: number;
  active_days: number;
  active_hours_total: number;
  hours_per_active_day: number;
}

export interface CheckpointRituals {
  daily_greetings: CheckpointGreetingRitual;
  weekly_ritual_hour: CheckpointWeeklyRitualHour | null;
  author_streaks: CheckpointAuthorStreak[];
  always_online: CheckpointAlwaysOnline[];
}

export interface CheckpointCalendarHeatmap {
  start_day: string | null;
  end_day: string | null;
  max_count: number;
  total_days: number;
  days: Array<[string, number]>;
}

export type CheckpointMemoryGemReason =
  | "most-reacted"
  | "on-this-day"
  | "comeback"
  | "peak-moment"
  | "long-gem"
  | "notable-quote";

export interface CheckpointMemoryGem {
  reason: CheckpointMemoryGemReason;
  label: string;
  message: CheckpointHighlightMessage;
  reaction_count: number;
  channel_name: string | null;
}

export interface CheckpointAuthorPercentiles {
  eligible_authors: number;
  messages: number;
  active_days: number;
  night_owl_ratio: number;
  avg_length: number;
  reply_rate: number;
  reactions_received: number;
}

export interface CheckpointFocusDeepDive {
  author: CheckpointFocusAuthor;
  percentiles: CheckpointAuthorPercentiles | null;
  personal_records: {
    busiest_day: { day: string; count: number } | null;
    peak_hour: CheckpointPeakHourRecord | null;
    longest_streak: { start: string; end: string; days: number } | null;
    longest_monologue: CheckpointMonologueRecord | null;
    most_reacted: CheckpointReactedMessage | null;
    longest_message: CheckpointHighlightMessage | null;
    first_seen: string | null;
    last_seen: string | null;
  };
  signature_hours: Array<{ hour: number; count: number; share: number }>;
  hourly_24: number[];
  top_partners: CheckpointMutualPair[];
  vocabulary_fingerprint: Array<{
    word: string;
    count: number;
    author_rate: number;
    server_rate: number;
    lift: number;
  }>;
}

export interface CheckpointData {
  year: number | null;
  available_years: number[];
  scope_total: number;
  author_share: number | null;
  focus_author: CheckpointFocusAuthor | null;
  stats: ExportStats;
  code_messages: number;
  code_rate: number;
  media_messages: number;
  media_rate: number;
  top_authors_rich: CheckpointAuthor[];
  top_sidekick: CheckpointSidekick | null;
  relation_graph: CheckpointRelationGraph;
  monthly_series: CheckpointMonthlyPoint[];
  highlights: CheckpointHighlights;
  archetype: CheckpointArchetype | null;
  superlatives?: CheckpointSuperlative[];
  dynamics?: CheckpointDynamics;
  time_records?: CheckpointTimeRecords;
  content_gems?: CheckpointContentGems;
  social_extras?: CheckpointSocialExtras;
  extras?: CheckpointExtras;
  narrative_arcs?: CheckpointNarrativeArcs;
  records_board?: CheckpointRecordsBoard;
  language?: CheckpointLanguage;
  rituals?: CheckpointRituals;
  calendar_heatmap?: CheckpointCalendarHeatmap;
  memory_gems?: CheckpointMemoryGem[];
  focus_deep_dive?: CheckpointFocusDeepDive | null;
}

export interface ExportCheckpointResponse {
  checkpoint: CheckpointData;
  export: ExportSummary;
}
