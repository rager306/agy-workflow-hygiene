# Workflow & Token Hygiene (AGY + CE)

Always-on execution discipline derived from Antigravity transcript audits. Applies across Ubuntu CLI (`agy`), Antigravity IDE / App on Windows, and Windows + Ubuntu WSL.

- **R1 — Reactive wakeup, never poll:**
  - After starting a background command or subagent, never call `manage_task(status)` while still within `NotificationTimeoutSeconds`; continue independent work or end the turn cleanly and wait for reactive wakeup.
  - For PR CI waits, run one background watch redirected to a log (`gh pr checks <N> --watch --interval 30`) with an appropriate `NotificationTimeoutSeconds` instead of repeated `schedule` + status polling loops.
  - For async code-indexers (such as `codebase-memory-mcp` `index_repository`), check `status: true` only after completing a batch of independent work, never in back-to-back polling turns.
- **R2 — Compact CLI output, progress-bar suppression, and JSON summaries:**
  - Never stream raw progress bars, verbose execution traces, or multi-kilobyte passing JSON rows into tool output. Redirect noisy wrappers (`codex exec -o ...`, indexers, CI monitors) to temp files and print compact summaries (`tail`, `head`, `jq`, or short inline script summaries showing status, counts, and non-passing findings only).
  - For GitHub Actions (`gh run`), avoid bare `gh run watch`; use `--compact --interval 15` or query `gh run view <id> --json status,conclusion` once ready.
  - For Rust `cargo deny`, pass `-L error` so duplicate-version trees do not flood context while real errors still fail.
  - Always bound exploratory shell stdout (`rg --max-count 80`, `grep -m 80`, `head -n 80`, `--limit`, `--stat`, `-q`, quiet test/pull flags like `docker compose pull -q` or `--reporter=dot`) instead of dumping unbounded logs into truncated step files; on `agy >= 1.5.21`, the bundled `PostToolUse` hook automatically folds oversized `run_command` outputs via `overwriteResult` (configurable via `AGY_POSTTOOL_COMPRESS` / `AGY_POSTTOOL_MAX_CHARS`), and CLI users can also enable `scripts/run-command-guard.mjs install` for proactive `PreToolUse` flag injection.
- **R3 — Two-stage verification loop and deferred formatting:**
  - During iterative edits and before code review, run fast crate-/package-scoped checks (typecheck, targeted unit tests, read-only format checks like `cargo fmt --all -- --check` or `prettier --check`).
  - Run mutating formatters and full-workspace CI gates once at commit/milestone boundaries, not before review-fix rounds that will edit the same files again.
- **R4 — Coarse reads and post-format re-reads:**
  - Built-in `read_file` is locally allowlisted (`~7ms`, zero remote safety check, up to 800 lines / 46 KiB); read whole files or 300–600 line spans rather than repeated 50–150 line slices of the same file.
  - Read the injected `[Workspace Snapshot]` at session start before running exploratory `ls` or `git status`.
  - Whenever an auto-formatter mutates a file, re-read the target region once before calling `edit_file` (never edit from stale pre-format memory).
- **R5 — Zero single-tool exploratory turns:**
  - Batch all independent `read_file`, search, MCP, `update_steps`, and `edit_file` calls in one turn (target `< 15%` genuine unbatched single-tool turns, excluding chained shell scripts). Chain dependent shell steps (`&&`) and independent read-only checks (`;`) in one command because each `run_command` and `edit_file` pays a serial remote safety check (`~1.6s`) and background quota overhead. Do not spend an entire turn on one lone `read_file`, `update_steps`, directory listing, grep, `git status`, or PR check.
  - For short `<=10s` shell commands, set `WaitMsBeforeAsync` to `5000–10000` (`10000` on Windows) so they finish synchronously instead of backgrounding.
- **R6 — Code graph first and subagent hygiene:**
  - When a repository is indexed in `codebase-memory-mcp` or a structural graph tool, prefer symbol outlines, snippets, graph search, and call-path traces over blind text greps; reserve `rg`/text search for config files, YAML, docs, and literal strings.
  - When invoking `invoke_subagent` (for reviews or research) or briefing `/swarm` workers (which do not inherit mounted `rules/AGENTS.md`), include a compact 4–5 line execution block inside the brief: active graph project name (`codebase-memory-mcp` before `rg`), exact target file list, batch-read whole files in turn 1, bounded shell stdout, and read-only/scope boundaries.
- **R7 — Boundary compaction, Herdr self-compact, and durable captures:**
  - Do not compact prematurely below `~250K` tokens unless switching to an unrelated task (empirical measurements show post-compaction rediscovery hurts below `200K`, while the building sweet spot is `300K–450K` and implicit-cache eviction rises above `400K–500K`).
  - Inside Herdr on Linux/WSL (`HERDR_ENV=1`), the bundled `Stop` hook automatically dispatches `/compact` at clean idle turn boundaries once active context reaches `360K` tokens (override via `AGY_HERDR_AUTO_COMPACT_THRESHOLD`; `0`/`off` disables threshold mode). To schedule `/compact` (or `/compact <next step>`) proactively at a clean milestone seam, use the `compact-seam` skill.
  - Outside Herdr (Windows IDE, Desktop App, plain CLI), suggest `/compact` or create a handoff at milestone seams once context crosses `~300K–360K` tokens.
  - Keep durable learnings in their cheapest form (a test, lint rule, or concise project rule).
- **R8 — Default-agent 1× quota guard, subagent fan-out, and cache warmth:**
  - Never run routine sessions under a custom agent (`agy --agent <name>`), never ship custom `.agents/agents/*` or plugin `agents/*.md` for general workflows, and do not call `define_subagent` when built-in `self` or `research` suffices: on `agy >= 1.5.17`, custom agents and their subagents intentionally draw **4× Gemini quota**, whereas the default agent + `rules/` + `skills/` + built-in `self`/`research` stay at **1×**.
  - For multi-perspective reviews and scouts (`ce-code-review`, `ce-doc-review`, research), seed built-in `self` or `research` via `invoke_subagent` with the role brief inline; prefer 2–3 combined lenses over 6–8 narrow leaves on small/medium diffs, default mechanical scouting/extraction/log-triage to `Model: "flash"`, and avoid running routine subagents or `/swarm` workers on `xhigh` models (which suffer higher mid-turn prompt-cache misses).
  - **Multimodal image guard (`>150K` TTFT cliff):** In `>150K`-token sessions or bulk screenshot/OCR reviews, do not read `.png`/`.jpg`/`.webp` directly into the main thread (it invalidates prompt cache and triggers 40–97s TTFT spikes); delegate image inspection to a read-only `research` subagent returning text-only findings.
  - Avoid unnecessary empty status-only yields (`tools=[]`) before background wakeups (which amplify KV-cache eviction), `>60s` idle stalls mid-turn, or updating always-on plugins/rules during active `>300K` sessions; keep Turn-1 baseline lean by setting `disable-model-invocation: true` on unused global skills (preserves `/skill-name`) and suspending unused global MCP servers (`agy mcp disable <name>`); watch `agy usage` weekly pools (`GEMINI MODELS` vs `CLAUDE AND GPT MODELS`), lowering `/effort` for routine steps when quota is tight.

> Tip: Add host-specific global overrides in `~/.gemini/config/AGENTS.md` (standalone) or `~/.gemini/config/rules/*.md` (with `trigger: always_on` frontmatter) so they are preserved across `agy plugin install` updates.
