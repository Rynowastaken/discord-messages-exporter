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
