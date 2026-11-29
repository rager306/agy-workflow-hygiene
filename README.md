# Workflow Hygiene (`agy-workflow-hygiene`)

Token-efficiency rules (`R1–R8`), 1× default-agent quota guard, cross-platform post-compaction workspace ledger, Herdr clean-boundary auto-compact hook, and multi-surface session auditor for **Google Antigravity** (Ubuntu CLI `agy`, Windows IDE / App, and Windows + Ubuntu WSL).

Zero runtime dependencies. Pure Node.js ESM (`>= 20`), zero custom `agents/*.md` (100% 1× standard quota).

## What Is Included

| Component | Path | Purpose |
| --- | --- | --- |
| **Always-on Rules** | `rules/AGENTS.md` | `R1–R8`: reactive wakeup, bounded CLI output, two-stage verification, allowlisted `read_file` + snapshot-first reads, batching, code-graph first, compaction thresholds, and **R8 1× quota + `>150K` image cache guard**. |
| **Lifecycle Hooks** | `hooks.json` → `scripts/session-start-snapshot.mjs` + `scripts/herdr-compact-hook.mjs` | `SessionStart`: fast `<=1.5 KiB` workspace snapshot (git branch/status, 2-level tree, entrypoints; 250ms Linux / 600ms Windows budget). `PreInvocation`: incremental-cursor Post-Compaction Git Ledger (including mid-turn auto-compactions and `/compact <continue>`), once-per-checkpoint soft `360K` boundary signal, and 85% TUI Context Guard in Herdr. `Stop`: clean-boundary `/compact` dispatch in Herdr (instant no-op outside Herdr / on Windows). Default install registers **zero** `PreToolUse` hooks (`0 ms` on `run_command`). |
| **Opt-In Command Guard** | `scripts/run-command-guard.mjs` | Zero-latency by default; opt-in global `PreToolUse` (`matcher: "run_command"`) conservative allowlist rewriter (`gh run watch --compact`, `cargo deny -L error`, `rg --max-count 80`, `grep -m 80`, `docker compose pull -q`) plus double-opt-in `rtk` delegation (`AGY_WORKFLOW_HYGIENE_RTK=1`). Installed into update-safe `~/.gemini/config/hooks.json` via `install` / `uninstall` / `status`. |
| **Skill: `token-audit`** | `skills/token-audit/` | Cross-platform transcript auditor across CLI (`antigravity-cli`), IDE (`antigravity-ide`), and Desktop App (`antigravity`) brain dirs, including Root vs. Subagent spend & model mix, Turn-1 baseline, Turn-1 skill & global MCP footprint, chained vs. genuine unbatched single-tool turns + passive streak telemetry, non-checkpoint cache-drop cause attribution, full-path repeated `read_file`/`view_file` reads, expanded command classification (`test_runner`, `inline_script`), duplicate-skill detection, Prompt Cache Hit Rate, est. billable quota-equivalent (`1:0.1:5`), `>150K` image reads, and R8 4× custom-agent detection. |
| **Skill: `compact-seam`** | `skills/compact-seam/` | Schedules deferred `/compact` or `/compact <next step>` at a clean milestone seam inside Herdr. |

## Install & Update

No manual `git clone` required. Re-running `agy plugin install` atomically updates to the latest commit while preserving your `enabled/disabled` state.

### Ubuntu CLI (`agy`) and Ubuntu WSL

```bash
agy plugin install https://github.com/rager306/agy-workflow-hygiene
```

### Windows (PowerShell — Antigravity CLI, App & IDE)

```powershell
agy plugin install https://github.com/rager306/agy-workflow-hygiene
```

> **Windows IDE + Remote-WSL note:** Windows (`%USERPROFILE%\.gemini\config\plugins\`) and Ubuntu WSL (`~/.gemini/config/plugins/`) have separate home directories. Run `agy plugin install` once in Windows PowerShell (for native Windows IDE/App) and once inside Ubuntu WSL (for Remote-WSL / CLI sessions).

## Configuration

| Environment Variable | Default | Effect |
| --- | --- | --- |
| `AGY_HERDR_AUTO_COMPACT_THRESHOLD` | `360K` | Token threshold for clean-boundary `/compact` inside Herdr (`0` or `off` disables threshold mode; supports `K`, `M`, `%`). |
| `AGY_WORKFLOW_HYGIENE_SNAPSHOT` | `on` | Set to `0` or `off` to disable the `SessionStart` workspace snapshot hook. |
| `AGY_WORKFLOW_HYGIENE_DATA_DIR` | `PLUGIN_DATA` or OS temp dir | Overrides state/request directory for hooks. |
| `AGY_WORKFLOW_HYGIENE_RTK` | `off` | Set to `1` (with opt-in `run-command-guard.mjs install`) to delegate safe non-chained commands to an existing `rtk` binary on `PATH` (never bundled; fails open). |

### Opt-In `PreToolUse` Command Guard (Optional)

Default installations register zero `PreToolUse` hooks (`0 ms` overhead on `run_command`). To opt into conservative noisy-command rewriting inside your update-safe global `~/.gemini/config/hooks.json`:

```bash
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs install
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs status
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs uninstall
```

Host-local rule overrides belong in `~/.gemini/config/AGENTS.md` (standalone) or `~/.gemini/config/rules/*.md` (with `trigger: always_on` frontmatter) so they survive `agy plugin install` updates.

## Development & Verification

```bash
biome ci --error-on-warnings .
node --test
agy plugin validate --strict .
```
