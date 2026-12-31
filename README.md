# Workflow Hygiene (`agy-workflow-hygiene`)

Token-efficiency rules (`R1–R8`), 1× default-agent quota guard, fast `SessionStart` workspace snapshot (with automatic `agy-fast` deduplication), anti-amnesia post-compaction ledger with pinned invariants, live `PostInvocation` loop circuit breaker & opt-in verification gate, Herdr clean-boundary auto-compact hook, `/agy-doctor` environment auditor, and multi-surface session auditor for **Google Antigravity** (Ubuntu CLI `agy`, Windows IDE / App, and Windows + Ubuntu WSL).

Zero runtime dependencies. Pure Node.js ESM (`>= 20`), zero custom `agents/*.md` (100% 1× standard quota).

## What Is Included

| Component | Path | Purpose |
| --- | --- | --- |
| **Always-on Rules** | `rules/AGENTS.md` | `R1–R8`: reactive wakeup, bounded CLI output, two-stage verification, allowlisted `read_file` + snapshot-first reads, batching, code-graph first, compaction thresholds, and **R8 1× quota + `>150K` image cache guard**. |
| **Lifecycle Hooks** | `hooks.json` → `scripts/session-start-snapshot.mjs`, `scripts/plan-mode-pre-guard.mjs`, `scripts/post-tool-compress.mjs`, `scripts/herdr-compact-hook.mjs`, `scripts/post-invocation-guard.mjs` | `SessionStart`: fast `<=1.5 KiB` workspace snapshot (git branch/status, 2-level tree, entrypoints; auto-skips if enabled `agy-fast` is installed unless forced). `PreToolUse` (narrowly scoped to `matcher: "enter_plan_mode"` — **0 ms** overhead on `run_command`/`edit_file`/`read_file`): asks for confirmation BEFORE `enter_plan_mode` executes at `>= 150K` active tokens to prevent prompt-cache busts (always exits `0` with explicit `{"decision":"allow"}` fail-open). `PostToolUse` (`run_command\|call_mcp_tool\|mcp_.*`): zero-MCP output compressor via native `overwriteResult` (`agy >= 1.5.21`, fail-open `{}` on older versions) that folds `>6 KiB` command and MCP outputs (JSON/MCP text envelopes, diffs, grep/rg digests, Markdown, and logs with error/warning diagnostics) while spilling full logs to bounded `PLUGIN_DATA/spills/`. `PreInvocation`: incremental-cursor Post-Compaction Ledger with pinned invariants (`.agy-invariants.md` / `AGENTS.md`), pre-checkpoint edited file list, recent working-set `read_file` spans, last verification status, soft `360K` boundary signal, and 85% Herdr TUI Context Guard. `PostInvocation`: state-gated loop circuit breaker (1 nudge at 5×, terminate at 8×), reactive wakeup polling guard (consecutive & window-level polls pointing to `NotificationTimeoutSeconds`), mid-wave `codescene` guard, and opt-in bounded post-write verification gate (`max 1` `force_continue` per edit epoch). `Stop`: clean-boundary `/compact` dispatch in Herdr (with optional cache-aware idle delay and compact hygiene instructions). Default install adds **0 ms** `PreToolUse` overhead on `run_command`, `edit_file`, and `read_file`. |
| **Opt-In Command Guard** | `scripts/run-command-guard.mjs` | Zero-latency by default; opt-in global `PreToolUse` (`matcher: "run_command"`) conservative allowlist rewriter (`gh run watch --compact`, `cargo deny -L error`, `rg --max-count 80`, `grep -m 80`, `docker compose pull -q`) always emitting explicit `{"decision":"allow"}` + optional double-opt-in `rtk` delegation (`AGY_WORKFLOW_HYGIENE_RTK=1`). |
| **Skill: `agy-doctor`** | `skills/agy-doctor/` | Offline Antigravity environment diagnostics: detects 4× custom-agent quota traps (`#1890`), `20,000`-token `defaultRulesBudget` exhaustion (`#202731`), duplicate plugin roots (`#1937`), `PreToolUse` `{}` deny bugs, non-portable hook commands, and MCP Turn-1 schema bloat. |
| **Skill: `token-audit`** | `skills/token-audit/` | Cross-platform transcript auditor across CLI (`antigravity-cli`), IDE (`antigravity-ide`), and Desktop App (`antigravity`) brain dirs, including Root vs. Subagent spend, Turn-1 baseline & MCP footprint, genuine single-tool turns, non-checkpoint cache-break culprits, bounded-autonomy loop signals, `spill_rereads`, `>150K` image reads, and 4× custom-agent detection. |
| **Skill: `compact-seam`** | `skills/compact-seam/` | Schedules or cancels deferred `/compact` or `/compact <next step>` at a clean milestone seam inside Herdr. |

## Install & Update

No manual `git clone` required. Re-running `agy plugin install` atomically updates to the latest commit while preserving your `enabled/disabled` state.

```bash
agy plugin install https://github.com/rager306/agy-workflow-hygiene
```

> **Windows IDE + Remote-WSL note:** Windows (`%USERPROFILE%\.gemini\config\plugins\`) and Ubuntu WSL (`~/.gemini/config/plugins/`) have separate home directories. Run `agy plugin install` once in Windows PowerShell and once inside Ubuntu WSL; never symlink across `/mnt/c/`.

## Configuration

| Environment Variable | Default | Effect |
| --- | --- | --- |
| `AGY_HERDR_AUTO_COMPACT_THRESHOLD` | `360K` | Token threshold for clean-boundary `/compact` inside Herdr (`0` or `off` disables threshold mode; supports `K`, `M`, `%`). |
| `AGY_HERDR_AUTO_RESUME` / `AGY_HERDR_MAX_AUTO_RESUMES` | `on` / `1` | When Herdr auto-`/compact` fires mid-task (unfinished `update_steps` or active `[GO]` task before `[DELIVERED]`/`[BLOCKED]`), sends a bounded `[auto-resume]` continuation prompt so `agy` resumes instead of stalling idle at `>` (`0`/`off` disables; capped to `0..3` consecutive resumes and never fires on genuinely finished turns). |
| `AGY_DOCTOR_RSS_WARN_MIB` | `2560` | RSS warning threshold in MiB (`2.5 GiB`, `0`/`off` disables) for long-lived `agy` CLI worker diagnostics in `/agy-doctor`. |
| `AGY_HERDR_COMPACT_DELAY_SEC` | `0` | Optional cache-aware idle delay (seconds, e.g. `240`) before threshold `/compact` in Herdr; aborts if a new user turn arrives and is bypassed at `AGY_HERDR_HARD_CEILING`. |
| `AGY_HERDR_HARD_CEILING` | `650K` | Context token ceiling above which `AGY_HERDR_COMPACT_DELAY_SEC` is bypassed for immediate Herdr `/compact`. |
| `AGY_HERDR_COMPACT_INSTRUCTIONS` | `off` | Set to `on` (7-rule compact template) or custom single-line text to append compaction instructions to automatic Herdr `/compact`. |
| `AGY_HERDR_SEAM_DECISION` | `off` | Opt-in: set to `on` / `1` / `true` (or configure `~/.gemini/config/decision.json`, requires `GEMINI_API_KEY` in env or via optional `"apiKeyEnvFile": "~/.config/env/secrets.env"`) to evaluate clean milestone seams in the gray zone (`AGY_HERDR_SEAM_MIN_TOKENS`..threshold) inside the detached Herdr worker via a 3-question `gemini-decision-2` batch (`clean_seam`, `compaction_urgency`, `active_phase`; redacted tail, `0` output tokens, fail-open). |
| `AGY_HERDR_SEAM_MIN_TOKENS` / `AGY_HERDR_SEAM_THRESHOLD` | `250K` / `0.85` | Gray-zone floor and minimum `noul` probability required for proactive milestone-seam `/compact` when `AGY_HERDR_SEAM_DECISION=on`. |
| `AGY_POSTTOOL_DECISION_FILTER` | `off` | Opt-in: set to `on` / `1` (or `postToolFilter.enabled: true` in `decision.json`) to score omitted middle blocks on `> 12 KiB` log outputs via `gemini-decision-2` (`<= 2.5s` timeout, fail-open) to cut `spill_rereads`. |
| `AGY_MEDIA_GATE_DECISION` | `off` | Opt-in: set to `on` / `1` (or `mediaGate.enabled: true` in `decision.json`) for `scripts/media-gate.mjs` to classify gray-zone (`< 150K`, 1–2 small images) media reads via `gemini-decision-2` (`>= 150K` / bulk / large always delegate deterministically per `R8`). |
| `AGY_HERDR_CONTEXT_WINDOW` | `1048576` | Overrides context window size used to clamp default thresholds and mid-turn limits. |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE` | `512K` | Informs soft-boundary messages of a custom mid-turn compaction limit. |
| `AGY_WORKFLOW_HYGIENE_SNAPSHOT` | `on` | `0`/`off` disables `SessionStart` snapshot; `force` emits snapshot even when `agy-fast` is enabled. |
| `AGY_POSTTOOL_COMPRESS` | `on` | Set to `0`/`off` to disable zero-MCP `PostToolUse` `overwriteResult` compression on oversized `run_command`, `call_mcp_tool`, and eager `mcp_.*` outputs (`agy >= 1.5.21`). |
| `AGY_POSTTOOL_MAX_CHARS` | `6000` | Character threshold above which `PostToolUse` folds oversized tool outputs (below Antigravity's `10,240`-byte offload cliff) and spills full logs under `PLUGIN_DATA/spills/`. |
| `AGY_LOOP_GUARD` | `on` | Set to `0`/`off` to disable the `PostInvocation` loop circuit breaker. |
| `AGY_LOOP_JUDGE` | `off` | Opt-in semantic multi-turn loop judge via `gemini-decision-2` (`shadow` logs verdicts only; `nudge` / `on` injects 1 recovery directive; `enforce` escalates to `terminationBehavior: "terminate"` on persistent unrecovered loops and strips `[auto-resume]` in Herdr dispatch). Can also be enabled via `loopJudge` in `~/.gemini/config/decision.json`; only triggers after cheap multi-turn suspicion (parallel calls in 1 turn never trigger). |
| `AGY_LOOP_NUDGE_THRESHOLD` / `AGY_LOOP_TERMINATE_THRESHOLD` | `5` / `8` | Consecutive identical tool-call thresholds for 1-shot recovery nudge and automatic termination. |
| `AGY_POLL_GUARD` / `AGY_POLL_NUDGE_THRESHOLD` | `on` / `2` | Detects consecutive (`>= 2`) or repeated window-level (`>= 3`) status-polling-only turns (`manage_task(status)`, `index_status`, `agent_run_status`, `datalake_job_status`) and emits 1 concise `R1` directive pointing to `NotificationTimeoutSeconds` (`agy 1.6.4`) and reactive wakeup (set `0`/`off` to disable; never terminates). |
| `AGY_PLAN_MODE_GUARD` / `AGY_PLAN_MODE_CACHE_THRESHOLD` | `on` / `150000` | Guards high-context (`>= 150K`) `enter_plan_mode` calls via `PreToolUse` (`decision: "ask"` BEFORE the cache bust, explicit `"allow"` fail-open) plus `PostInvocation` fallback nudge (`R8`). |
| `AGY_CODESCENE_POLL_GUARD` / `AGY_CODESCENE_POLL_THRESHOLD` | `on` / `3` | Emits 1 CodeHealth boundary nudge when `>= 3` mid-wave `codescene` calls occur without an intervening `git add`/`git commit` boundary, pointing to `repowise get_health` for iterative triage. |
| `AGY_VERIFY_GATE` | `off` | Set to `1` (or create `.agy-verify-gate` in workspace root) to enable the bounded `PostInvocation` post-write verification gate (`max 1` nudge per edit epoch). |
| `AGY_WORKFLOW_HYGIENE_DATA_DIR` | `PLUGIN_DATA` or derived app data dir | Overrides writable state/request directory for hooks. |
| `AGY_WORKFLOW_HYGIENE_RTK` | `off` | Set to `1` (with opt-in `run-command-guard.mjs install`) to delegate safe non-chained commands to an existing `rtk` binary on `PATH`. |

### Pinned Invariants Across Compactions
Place project-wide hard rules in `.agy-invariants.md` (or a `## Invariants` section / `NEVER`/`MUST NOT` bullets in `AGENTS.md`). After any compaction `CHECKPOINT`, `PreInvocation` injects up to `1.2 KB` of pinned invariants along with git status, recently edited files, and the latest pre-checkpoint check result once per checkpoint.

### Opt-In `PreToolUse` Command Guard (Optional)

```bash
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs install
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs status
node ~/.gemini/config/plugins/workflow-hygiene/scripts/run-command-guard.mjs uninstall
```

Host-local rule overrides belong in `~/.gemini/config/AGENTS.md` or `~/.gemini/config/rules/*.md` (with `trigger: always_on` frontmatter) so they survive `agy plugin install` updates.

## Development & Verification

```bash
biome ci --error-on-warnings .
node --test
agy plugin validate .
# On agy >= 1.5, you can also fail on warnings with:
# agy plugin validate . --strict
```
