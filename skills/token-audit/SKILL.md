---
name: token-audit
description: >-
  Audit recent Antigravity (AGY) local session transcripts across CLI, IDE, and
  Desktop App to quantify token waste (single-tool turns, zero-tool wait turns,
  cache-read growth, repeated small reads, oversized command outputs, failed gate
  runs, background/timer polling, edit mismatches, grep vs codebase-memory-mcp
  ratio, and 4x custom-agent quota exposure). Use when the user asks to analyze
  session logs, measure token efficiency, or check whether workflow optimization
  rules are working.
compatibility: Requires Node.js >= 20 (zero external dependencies; works on Linux, Windows, and WSL).
---

# Token Audit

Run the bundled cross-platform script against local Antigravity transcripts to measure actual token usage, quota risks, and workflow friction.

## Procedure

1. Run the audit script relative to this skill directory (scans CLI, IDE, and Desktop App brain directories automatically):

   ```bash
   node scripts/audit-sessions.mjs --sessions 10
   ```

   Optional flags:
   - `--sessions N` / `--max-sessions N` / `--limit N` / `--top N`: number of most recent conversations to analyze (default `10`, or `5000` when `--days` is set; pass `0` for unlimited). Truncated scans print a `truncated` banner.
   - `--days N`: restrict scan to transcripts modified within the last `N` days (e.g. `--days 7`).
   - `--surface cli|ide|app|all`: restrict scan to a specific Antigravity surface (default `all`; `--surface ide` falls back to Desktop 2.0 `antigravity/brain` when `antigravity-ide/brain` is empty/absent).
   - `--brain-dir PATH`: override transcript root explicitly.
   - `--conversation ID`: audit a single conversation ID (also reports Q1–Q4 `avg cache_read/turn` quartiles and checkpoint count).
   - `--root-only`: exclude spawned subagent conversations from aggregate metrics.
   - `--json`: emit structured JSON output instead of Markdown summary.
   - `--no-skill-check`: skip scanning skill directories for duplicates and Turn-1 skill footprint.
   - `--no-mcp-check`: skip scanning global `mcp_config.json` for unused enabled MCP servers.

2. Compare the measured metrics against the targets from `rules/AGENTS.md` (R1–R8):
   - Root vs. Subagent spend & model mix: check that mechanical `research` scouting uses `flash` instead of running 100% of subagents on flagship models.
   - Turn-1 root baseline, skill footprint & global MCP servers: watch for bloated startup prompt baselines, `Duplicate skills == 0`, unused active user skills (convert to manual-only via `disable-model-invocation: true` so `/skill-name` still works at 0 Turn-1 tokens), and unused enabled MCP servers (suspend via `agy mcp disable <name>`).
   - Non-checkpoint cache drops (`>25K` uncached_in with `<70%` cache retention): separate `<120s` mid-work invalidations from `>=120s` idle TTL decay, inspect cause attribution (`wakeup`, `user`, `tool`, `other`), watch `idle_wakeup(>=25m)` (30-minute unattended wakeup cache-miss drains) and `mid_session_model_switches` (model/effort swaps without a checkpoint), and review `Top cache-break culprits` (`<cid>:<step>`, gap, prior/current tools) to pinpoint what broke the cached prefix.
   - Loop signals (bounded-autonomy): check `streaks(>=3)` / `critical(>=6)` consecutive identical tool+arg calls to catch stalled retry loops.
   - Genuine unbatched single-tool turns (excluding R5-compliant chained `run_command` scripts): target `< 15%` and watch passive `>=3` consecutive streak telemetry (`streaks(>=3)`, `max`).
   - Zero-tool wait/status turns & standalone `schedule` / `manage_task(status)` / MCP `index_repository(status)` polls: target minimal (`manage_task(status) == 0` within timeout).
   - Context growth (`avg cache_read/turn`) & Compaction Quality Report: avoid premature `/compact` below `~250K`, watch `Compaction quality` (`avg before -> after`, `low_saving(>50%)`, `premature(<=300s)`, `dormant(>=24h)`) and `Surface breakdown` (CLI vs App model switches, `edit_file` error rates, and single-tool %). Inside Herdr `Stop` auto-compact triggers at `360K` (85% warning at `~306K`, soft boundary signal at `360K`) or on clean milestone seams via `compact-seam`; outside Herdr trigger `/compact` or handoff at `~300K–360K`.
   - Oversized command outputs (`>10 KiB`), `spill_rereads`, and `PostToolUse compressed` savings: check spilled `output.txt` files, extra turns spent re-reading `.system_generated/steps/*/output.txt`, and measured `PostToolUse` compressor savings (`saved X KiB / ~Y tok`, parsed from `[Compressed by workflow-hygiene@...]` headers).
   - Premature full-gate failures & redundant verification reruns: check `just gate` failure rate vs fast scoped inner checks, and watch `redundant_verify` (already-passing test/lint commands re-run with zero intervening edits).
   - `edit_file` target mismatches: target `< 2%` (watch for stale post-format edits).
   - Repeated `read_file` (tracked by full path), `redundant_unchanged` re-reads (same unchanged file/span re-read inside the same post-compaction window), and small slices (`<=150L`): read whole files (or top-of-file headers + 300–600 line spans on `>800`-line files) instead of repeated narrow windows.
   - `codebase-memory-mcp` adoption vs shell `grep`/`rg` (including in review/research subagents).
   - 4× custom-agent quota exposure & multimodal cache hygiene (R8): target `define_subagent == 0`, `custom invoke_subagent == 0` (only built-in `self`, `research`, `image-generator` stay at 1× quota), `high_ctx(>150K)_images == 0`, and high Prompt Cache Hit Rate (`>= 90%`).

3. Report concrete numbers and only propose new rules if a recurring waste class is not already covered by `rules/AGENTS.md` (R1–R8).
