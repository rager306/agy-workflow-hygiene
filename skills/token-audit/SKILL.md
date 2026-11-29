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
   - `--sessions N`: number of most recent conversations to analyze (default `10`).
   - `--surface cli|ide|app|all`: restrict scan to a specific Antigravity surface (default `all`).
   - `--brain-dir PATH`: override transcript root explicitly.
   - `--conversation ID`: audit a single conversation ID (also reports Q1–Q4 `avg cache_read/turn` quartiles and checkpoint count).

2. Compare the measured metrics against the targets from `rules/AGENTS.md` (R1–R8):
   - Single-tool exploratory turns: target `< 15%`.
   - Zero-tool wait/status turns & standalone `schedule` / `manage_task(status)` / MCP `index_repository(status)` polls: target minimal (`manage_task(status) == 0` within timeout).
   - Context growth (`avg cache_read/turn`): avoid premature `/compact` below `~250K`; inside Herdr `Stop` auto-compact triggers at `360K` (85% warning at `~306K`) or on clean milestone seams via `compact-seam`; outside Herdr trigger `/compact` or handoff at `~300K–360K`.
   - Oversized command outputs (`>10 KiB`): check for uncompacted `codex exec`, bare `gh run watch`, raw indexer progress bars, unfiltered JSON harness reports, or noisy `cargo deny`.
   - Premature full-gate failures: check `just gate` failure rate vs fast scoped inner checks.
   - `edit_file` target mismatches: target `< 2%` (watch for stale post-format edits).
   - `codebase-memory-mcp` adoption vs shell `grep`/`rg` (including in review/research subagents).
   - 4× custom-agent quota exposure & multimodal cache hygiene (R8): target `define_subagent == 0`, `custom invoke_subagent == 0` (only built-in `self`, `research`, `image-generator` stay at 1× quota), `high_ctx(>150K)_images == 0`, and high Prompt Cache Hit Rate (`>= 90%`).

3. Report concrete numbers and only propose new rules if a recurring waste class is not already covered by `rules/AGENTS.md` (R1–R8).
