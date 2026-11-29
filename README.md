# Workflow Hygiene (`agy-workflow-hygiene`)

Token-efficiency rules (`R1–R8`), 1× default-agent quota guard, cross-platform post-compaction workspace ledger, Herdr clean-boundary auto-compact hook, and multi-surface session auditor for **Google Antigravity** (Ubuntu CLI `agy`, Windows IDE / App, and Windows + Ubuntu WSL).

Zero runtime dependencies. Pure Node.js ESM (`>= 20`), zero custom `agents/*.md` (100% 1× standard quota).

## What Is Included

| Component | Path | Purpose |
| --- | --- | --- |
| **Always-on Rules** | `rules/AGENTS.md` | `R1–R8`: reactive wakeup, bounded CLI output, two-stage verification, coarse reads, batching, code-graph first, compaction thresholds, and **R8 1× quota guard** (never trigger the 4× custom-agent multiplier). |
| **Lifecycle Hook** | `hooks.json` → `scripts/herdr-compact-hook.mjs` | `PreInvocation`: deterministic Post-Compaction Git Ledger across Ubuntu, Windows, and WSL + 85% TUI Context Guard in Herdr. `Stop`: clean-boundary `/compact` dispatch in Herdr (instant no-op outside Herdr / on Windows). |
| **Skill: `token-audit`** | `skills/token-audit/` | Cross-platform transcript auditor across CLI (`antigravity-cli`), IDE (`antigravity-ide`), and Desktop App (`antigravity`) brain dirs, including R8 4× custom-agent detection. |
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
| `AGY_WORKFLOW_HYGIENE_DATA_DIR` | `PLUGIN_DATA` or OS temp dir | Overrides state/request directory for hooks. |

Host-local rule overrides can be placed in `rules/AGENTS.local.md` (with `trigger: always_on` frontmatter; gitignored).

## Development & Verification

```bash
node --test
agy plugin validate --strict .
```
