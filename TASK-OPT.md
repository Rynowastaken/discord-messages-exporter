# Optimization round — discord-messages-exporter
Read the whole codebase first: src/ (api, crawl, assemble, attachments, export-file, cli, tui), web/ (server.ts 3187 lines, exports.ts 3078 lines SQLite index, React frontend web/src), tests/.
Goal: performance + robustness optimizations WITHOUT behavior/API changes. No new features, no UI redesign.
Live baseline (server, real export: 648,836 messages, 556MB JSON, SQLite indexed, Node 26, web server port 8790):
- GET /api/exports 2ms
- GET /api/exports/:id/messages?limit=50 89ms
- GET messages?q=hello&limit=50 249ms
Focus areas to audit and fix where real:
1. Crawl/API (src/api.ts, src/crawl.ts): request concurrency, rate-limit handling (429 global cooldown vs per-route), retry/backoff, page size, redundant requests, memory (streaming vs holding all messages), resume/checkpoint overhead.
2. Assemble/export-file: JSON serialization of huge exports (streaming writer?), memory spikes, attachment download concurrency/dedup.
3. Web index/query (web/exports.ts): SQLite schema/indexes, FTS usage for search, query plans for messages/facets/insights/checkpoint aggregations, N+1 queries, repeated JSON.parse, caching of facets/stats, index build speed/memory for 650k+ messages.
4. Web server (web/server.ts): blocking sync fs/DB calls on request path, response compression, static asset caching, large payload serialization.
5. Frontend bundle/render: code-splitting heavy pages (CheckpointViewer, Insights, Messages), list virtualization, memoization hot paths. Only if measurable.
6. Correctness risks found while optimizing: silent data loss, resume correctness, token handling (never log/expose token; token.enc/token.key on server must stay untouched).
Constraints: keep export JSON format compatible, keep CLI/TUI/web APIs compatible, tests must pass (npm test), typecheck clean. Prefer small targeted diffs over rewrites; justify each with expected impact. Flag anything needing a format migration separately, do not do it silently.
Output: complete changed files as 檔案：path blocks + a summary table (change, why, expected impact, risk) + 需要實際跑起來確認的地方 (benchmarks to run on server with the 648k export: endpoint timings before/after, crawl dry-run, index rebuild time/memory).
Use subagents in parallel per area.

## Addendum: Checkpoint statistics are boring — make them interesting
Owner feedback: "make the checkpoint more interesting, the statistics are plain boring af."
Current checkpoint (web/exports.ts queryCheckpoint + web/src/components/CheckpointViewer.tsx slides + archetype): totals, active days, messages/day, avg length, top authors, top words/reactions, code/media ratios, sparkline, RelationMap.
Add genuinely interesting, story-driven stats computable from the SQLite index (respect year/author filters, cache, host timezone; must stay fast on 648k messages; degrade gracefully on tiny exports). Ideas to pick the best from / improve on:
- Conversation dynamics: reply chains (longest thread, most-replied message, reply rate), conversation starters (who starts bursts after silence), monologue streaks (longest solo run), duo chemistry (top reply pairs / mutual reply ratio), ghosting (messages with zero replies/reactions %).
- Time stories: peak minute/hour/day records ("busiest 10 minutes ever"), night-owl vs early-bird split, longest active streak + longest silence, comeback message after longest gap, hourly personality per top author.
- Content gems: most-reacted message, most-quoted/replied, longest message, shortest-message author, emoji fingerprint per author, vocabulary richness (unique words), catchphrase detection (repeated phrases), question-asker rate, link/media/code personality.
- Social graph: RelationMap upgrades (centrality, bridges between clusters, most-mentioned, mention reciprocity), channel migration (where activity moved over time), first-message / oldest-member moments, anniversary highlights ("on this day").
- Wrapped-style presentation: superlative cards with evidence excerpts, comparisons ("enough messages to fill N novels / typed for X hours"), year-over-year deltas, percentile ranks for focus author ("top 1% night owl").
Keep existing slides/API backward compatible (additive fields), HTML export + PNG card must include new highlights. Every new stat needs a test with fixture data. No fake/estimated numbers presented as exact.

## Round 2: Checkpoint can do more + detail/facets perf
Owner: "Could do more I think" after round 1 (superlatives/dynamics/time_records/content_gems/social_extras/extras landed, live on 648k export).
Push further, still additive + tested + fast (cached checkpoint 2ms, first compute <60s on 648k; keep first compute from regressing badly, prefer index-friendly SQL / precompute at index time if needed and flag it).
More directions (pick best, brainstorm more of your own, ranked fun-per-cost):
- Narrative arcs: era detection (activity regimes/changepoints with names), growth story, channel birth/death, author arrivals/departures ("class of 2024"), returning legends after long absence.
- Records board: all-time leaderboard across categories with holders + dates, records broken this year, closest races (near-ties).
- Language: slang adoption curve (first use -> spread of a term), inside-joke candidates (rare phrases repeated by many), copypasta detection, question->answer latency, sentiment-ish proxies WITHOUT ML (exclamation/caps/laugh rates over time), bilingual/code-switch rate.
- Rituals: daily greeting patterns (早安/晚安 first/last of day), birthday/anniversary spikes, weekly ritual hour, streaks per author, "always online" presence proxy.
- Visual/story presentation: timeline scrubber with annotations, author journey cards, duo card, heatmap calendar year view, shareable single-stat cards, comparison mode (author vs author, year vs year), random memory ("on this day" / random gem button).
- Focus-author deep dive: percentile ranks across every metric, personal records, signature hours, top partners, vocabulary fingerprint vs server average.
Also fix: GET /api/exports/:id (detail+facets) was 614ms baseline and 696ms after round 1 on 648k export — profile queryFacets, cache/index it down.
Output same format: 檔案：path complete blocks + summary + future ideas ranked + 需要實際跑起來確認的地方. Use subagents.

## Round 3: adaptive limiter FAILED live — fix stall cascade
Live test job 27fd8aac7086 (server mode 51 channels rate10 workers8): partial, 42/51 channels failed, 422s, 1284 pages, rate_limited=5, errors=20, 3.04pps. Stalls: pages frozen 530 t106-242s, bursts then frozen 1284 t315-end, channels mass-failed "1 range(s) failed" incl ranges_done=0/pages=0 channels. Baseline fixed rate10 completed 661329 msgs 146 hits 4.61pps.
Diagnose root cause in src/api.ts adaptive limiter (global cooldown deadlock? cooldown never released / retry budget / cold-start probe serialization / bucket remaining=0 wait with reset misparse / AIMD floor). Fix so: no stall > Retry-After+small epsilon, 429 never fails a range/channel by itself, cooldown release guaranteed (finally/timer), progress watchdog. Add regression tests simulating global 429 + bucket exhaustion + many workers/channels. Target complete export, rate_limited <<146, pps >=4.3.

## Round 4: hit rate limits far less (2026-12-15)
Live evidence: baseline rate 10/8 workers = 146 HTTP 429 in 30.8 min; Round 2 adaptive = 5 hits but stalls (fixed Round 3, unproven live). Account received platform-manipulation enforcement, so NO live user-token test and NO evasion/fingerprint spoofing/stealth. Goal: respectful pacing that rarely triggers 429 at all.
- Learn per-route bucket limits from response headers (X-RateLimit-*) and stay under them proactively, not reactively.
- Conservative cold start, slow ramp-up only after sustained success, fast multiplicative backoff on 429/403, long global cooldown honoring Retry-After.
- Cap concurrency adaptively; fewer workers when limits are tight; jitter to avoid synchronized bursts.
- Prefer lower default rate with near-zero 429 over max pages/s; report expected tradeoff (pps vs hits).
- Mocked tests simulating bucket headers + 429s proving near-zero hits and no stalls > Retry-After+epsilon; typecheck + full tests must pass.

## Round 5: live-test evidence + bot-token path (2026-12-15)
Round 4 live test (rate 3, workers 4): 0 rate-limit hits entire run; 378 pages/6ch at 5.4min, 902 pages/51,989 msgs/9ch at 10.5min, ~1.1-1.6 pps (below 2.2-2.9 expected). At ~11.8min token invalidated mid-crawl (platform-manipulation enforcement again), 42 channels failed, partial 9/51. Conclusion: pacing fixed 429s; user-token automation itself is detected. NO evasion/stealth/fingerprint/detection-avoidance work.
Tasks:
1. Diagnose why pps only 1.1-1.6 vs expected 2.2-2.9 (cold-start ramp too slow? bucket headroom? empty ranges? concurrency cap?) and tune offline with mocked tests only.
2. Make bot-token mode first-class: setup docs, permission/intent checklist, guild/channel discovery limits, what bot cannot see (DMs, no-access channels), graceful partial reporting.
3. Resume/checkpoint across token death: persist per-channel/range progress so a killed run resumes instead of restarting; manifest + dedup.
4. Clear in-app warning when is_bot=false about enforcement risk + strike history, recommend bot token.
Typecheck + full tests must pass. No live Discord calls.
