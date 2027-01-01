# Changelog

All notable changes to `agy-workflow-hygiene` are documented in this file.

## [2.28.0] - 2027-01-01

### Added
- **`herdr-core` (`hc`) SessionStart self-labeling (`scripts/hc-self-labels.mjs`, `scripts/session-start-snapshot.mjs`):**
  - Stamps local `hc` terminal labels (`agy.conv`, `agy.ver`, `agy.hooks`, `agy.plugins`) in a single fail-open, bounded (`450 ms`, `shell: false`) `hc label` invocation at root `SessionStart` before snapshot opt-outs or skips, skipping spawned subagents (`isSubagent`, `parentConversationId`, `parent_conversation_id`, and subagent transcripts) and validating `HC_TERMINAL_ID` and `agy.conv`.
  - Computes OS-independent, mtime-independent 12-hex SHA-256 digests over CRLF-normalized `hooks.json` and enabled `plugin.json` manifests shared with `/agy-doctor`.
- **Read-only `hc` drift and cross-platform freshness checks in `/agy-doctor` (`skills/agy-doctor/scripts/doctor-checks-hc.mjs`, `doctor.mjs`, `SKILL.md`):**
  - Compares `agent-mail.json` (`surface: "cli-hc"`) desired `bootResumeMode` and declared metadata against live `hc` terminals (`hc-registry-resume-drift` with conversation IDs redacted, `hc-registry-metadata-drift`), and compares live `agy.ver`, `agy.hooks`, and `agy.plugins` labels against installed disk versions and digests without `/proc` (`hc-session-stale-agy-version`, `hc-session-stale-hooks`, `hc-session-stale-plugins`).
  - Surfaces `summary.terminalBackend` (`hc`, `herdr`, or `unmanaged`) alongside `terminal-backend-unmanaged` (`INFO`) and `terminal-backend-herdr-deprecated` (`WARN`) while never emitting `agy.conv` values.

### Changed
- **Stage 1 public `cli-herdr` deprecation funnel (`scripts/herdr-legacy-adapter.mjs`, `scripts/herdr-dispatch.mjs`, `skills/compact-seam/`, `rules/AGENTS.md`):**
  - Quarantined legacy `herdr 0.9.5` dispatch helpers behind a lazily loaded `scripts/herdr-legacy-adapter.mjs` module that emits one bounded deprecation warning per process (naming pinned `workflow-hygiene` `2.26.x`, `agy-agent-mail` `1.10.x`, and `cli-hc` migration).
  - `resolveDispatchBackend` now returns `"unmanaged"` when neither `HC_TERMINAL_ID` nor explicit `HERDR_ENV`/`--backend herdr` is active (logging `backend=unmanaged` and never spawning `herdr`).
  - Updated `rules/AGENTS.md` `R7` and `skills/compact-seam/SKILL.md` to lead with `herdr-core` (`HC_TERMINAL_ID`) while documenting legacy `HERDR_ENV` support until the next major release.

## [2.27.0] - 2027-01-01

### Added
- **Compound Engineering `3.43.0` & plugin manifest-path checks in `/agy-doctor` (`skills/agy-doctor/scripts/doctor-checks-ce.mjs`, `doctor-checks-core.mjs`, `doctor.mjs`):**
  - Added `ce-retired-skill-ref` (`WARN`) to detect references to retired CE 3.43 skills (`ce-commit`, `ce-worktree`, `ce-compound-refresh`, `ce-promote`, `ce-test-xcode`) in workspace and global instruction files (`AGENTS.md`, `CLAUDE.md`, `.agents/rules/*.md`, `~/.gemini/config/rules/*.md`) without false-positiving on `/ce-commit-push-pr` or `/ce-compound refresh`, mapping each to its replacement.
  - Added `ce-retired-config-keys` (`WARN`) covering all 17 retired CE 3.43 keys (`packs`, `work_engine_*`, `work_delegate*`, `ce_promote_spiral_optout`, `plan_use_fable`, `brainstorm_use_fable`, `fable_nudge`, `pr_branding`) when active (uncommented) in `.compound-engineering/config.yaml` or `config.local.yaml`.
  - Added `plugin-manifest-missing-path` (`WARN`) to verify relative component paths declared in installed `plugin.json` manifests (`logo`, `hooks`, `mcpServers`, `skills`, `agents`, `commands`) resolve inside the plugin root and exist on disk while ignoring inline hook objects and URLs.
- **CE `3.43.0` cross-model & subagent tier alignment (`rules/AGENTS.md` `R8`):** Aligned Antigravity review subagent tiers (`inherit`/`flash`/`flash_lite`) and CE 3.43 Antigravity `acpx` peer defaults (`gemini-4-neon` / `gemini-helium` at `high`, base model IDs without effort suffixes `#2280`).

## [2.26.1] - 2026-12-31

### Fixed
- **Autonomous slash-command detection & multi-wave `[auto-resume]` continuity (`scripts/herdr-metrics.mjs`, `scripts/herdr-compact-hook.mjs`):**
  - Added `isAutonomousCommandInput` alongside `isGoOrderInput` to detect explicit autonomous invocations (`/repo-next auto`, `/<plugin>:repo-next auto`, `/lfg`, `/<plugin>:lfg`, `/goal`, `/<plugin>:goal`), preserving `active_auto_task` and `active_auto_command` across `CHECKPOINT` boundaries (`METRICS_CURSOR_VERSION: 4`).
  - Added anti-infinite-loop termination guards: clears `active_auto_task` on explicit terminal completion markers (EN/RU), `[DELIVERED]`/`[BLOCKED]` closure replies, or clean completion with `unfinished_steps_count === 0` and no pending-wave/choice-menu markers in the final response, while still preserving `[auto-resume]` through both threshold and `seam-decision` compaction when pending `update_steps` or an unfinished wave remains (respecting `isZeroProgressAutoResume`, `DEFAULT_MAX_AUTO_RESUMES`, and `loop-judge` `enforce`).
  - Updated `formatAutoResumeSuffix` so autonomous slash commands receive dedicated autonomous continuation wording (never mislabeling `/repo-next auto`, `/lfg`, or `/goal` as `[GO]`).

## [2.26.0] - 2026-12-31

### Added
- **Opt-in semantic multi-turn loop judge (`scripts/loop-decision.mjs`, `scripts/post-invocation-guard.mjs`, `scripts/herdr-dispatch.mjs`, `scripts/host-decision-config.mjs`):**
  - Evaluates suspicious multi-turn windows (`>= 6` distinct planner turns with `>= 4` same-file edit turns without passing verification, `>= 3` error turns, or `>= 6` turns on `<= 2` targets) using a 3-question `gemini-decision-2` batch (`stuck_in_loop`, `loop_kind`, `intervention`) with `404`/`429` cascade to `gemini-decision-1` and fail-open fallback.
  - Groups calls by distinct planner turn (`step_index`) and excludes `read_file` error strings so single-turn parallel tool batches never false-positive.
  - Defaults strictly `off` (`loopJudge.enabled: true` in `~/.gemini/config/decision.json` or `AGY_LOOP_JUDGE=shadow|nudge|enforce|on`): `shadow` logs to `state/loop-judge.log`, `nudge`/`on` injects one corrective nudge per window, and `enforce` uses two-phase escalation (nudge first, `terminationBehavior: "terminate"` only `>= 2` turns later without recovery) and strips `[auto-resume]` to plain `/compact` in `herdr-dispatch.mjs` when stuck.

## [2.25.0] - 2026-12-31

### Fixed
- **Multi-compaction `[auto-resume]` reliability (`scripts/herdr-compact-hook.mjs`, `scripts/herdr-metrics.mjs`):**
  - Fixed `||` short-circuit in `syncStopMetricsState` so `resetAutoResumeStreakOnFreshTurn` always runs when a fresh non-`/compact` user turn arrives even when the transcript cursor advanced, preventing `auto_resume_streak` from staying stuck at `1`.
  - Replaced the blind `isAutoResumeCompactInput` ban in `resolveAutoResumeSuffix` with a zero-progress guard (`isAutoResumeCompactInput(last_user_text) && planner_turns_since_checkpoint <= 1`) and raised `DEFAULT_MAX_AUTO_RESUMES` (`1 -> 3`, `MAX_AUTO_RESUMES_CAP` `3 -> 5`) so multi-compaction `[GO]` runs continue cleanly while still halting zero-progress loops.
  - Preserved `active_go_task` across `CHECKPOINT` in `applyCheckpointMetric` (`METRICS_CURSOR_VERSION: 3`), resetting it only on `[DELIVERED]`/`[BLOCKED]` closure calls, a new non-`[GO]` user turn, or `update_steps` transitioning pending steps from `>0` to `0`.
- **`hc` `blocked` & `Approve plan` dispatch guard (`scripts/herdr-dispatch.mjs`):** Immediately aborts `hc` compaction when `status.state === "blocked"` (without waiting 15s) and adds `"Approve plan"` to `OVERLAY_MARKERS`.
- **Hook timeout headroom (`hooks.json`):** Raised `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, and `PostInvocation` hook `timeout` from `5s` to `10s` while keeping internal JS watchdogs at `4.5s` so Node cold-start under CPU load fails open cleanly instead of hitting `provider.go` 5s kills.

### Added
- **`agy 1.6.4–1.6.7` & App `2.43` diagnostics (`skills/agy-doctor/`, `rules/AGENTS.md`):** Added `bg-task-log-bloat` (`>= 50 MiB` CLI/task log check), `cli-mcp-oauth-dcr-failed` (scans newest `cli-*.log`), and `git-fsmonitor-plugin-install` (`#2973`), and updated `R8` for `#2989` (`gemini-helium-xhigh` cache drop), local subagent depth `5`, plugin hook caching (`#2787`), Workspace Trust / hook review pause, `model.id`/`model.quota_bucket`, and `agy conversations clean --hidden --agent`.

## [2.24.0] - 2026-12-30

### Added
- **`herdr-core` (`$HC_TERMINAL_ID`) auto-`/compact` & `compact-seam` parity (`scripts/herdr-compact-hook.mjs`, `scripts/herdr-dispatch.mjs`, `skills/compact-seam/scripts/request-compact.mjs`):**
  - When `HC_TERMINAL_ID` is set and `HERDR_PANE_ID` is absent, enables `PreInvocation` context guards, `Stop` threshold/explicit auto-`/compact`, and `request-compact.mjs` via `herdr-core` (`HC_BIN_PATH`, falling back to `hc`).
  - Verifies OSC 7501 idle readiness via `hc get <id> --json` (`status.app === "antigravity"`, `status.state` in `["idle", "done"]`, with `hc wait --timeout 15` fallback), checks empty prompt safety via `hc read --lines 30 <id>` + `isPromptReadyAndEmpty`, and dispatches via `hc send <id> <cmd>` (`shell: false`).
  - Keeps existing `herdr 0.9.5` (`HERDR_ENV=1` + `HERDR_PANE_ID`) flow 100% intact.

## [2.23.0] - 2026-12-30

### Added
- **Format-aware chunk-boundary folding & outward-expanding diagnostic excerpts (`scripts/compress-chunks.mjs`, `scripts/compress-formats.mjs`):**
  - Hierarchical Markdown heading breadcrumbs (`# H1 > ## H2 > ### H3`) in `[Markdown outline (...)]` while skipping fenced code blocks.
  - Per-hunk unified diff folding (`@@ ... @@ (+X/-Y)` with bounded per-hunk samples and omitted hunk counts) so multi-hunk diffs preserve structure without starving sibling files.
  - Timestamp/level structured log-block tally (`[Omitted log blocks: ERROR=..., WARN=..., INFO=...]`) and line-aligned outward-expanding diagnostic excerpts that retain stack traces, compiler pointers, and continuation frames around middle error/warning anchors while merging overlapping windows.
  - Strict char and UTF-8 byte clamping (`< 6 KiB` at default `DEFAULT_MAX_CHARS = 6000`) preserving the spill pointer header, plus single-split fast classification keeping `<= 2 MiB` payloads well below `20 ms` synchronous CPU with `0` MCP tools and `0` npm dependencies.
  - Clean-room Node `>= 20` ESM implementation (chunk-boundary folding and outward line-aligned excerpt expansion conceptually inspired by `Domush/antigravity-plugin-context-mode`, MIT).

## [2.22.0] - 2026-12-30

### Fixed
- **Herdr auto-compact pane detection & guaranteed worker lifecycle logging (`scripts/herdr-dispatch.mjs`):** Widened visible pane read window (`DISPATCH_READ_LINES` `18 -> 30`) to reduce `prompt_box_not_found` aborts on tall/wrapped panes and wrapped dispatch execution in error-capturing handlers so every spawned worker emits a terminal `dispatch.log` record (`worker_error=...` on uncaught exceptions).
- **Atomic log rotation (`scripts/herdr-metrics.mjs`):** Switched `trimLogIfOversized` from non-atomic `fs.writeFileSync` to `writeFileAtomic`.
- **Decision 2 parity & Biome VCS ignore (`scripts/host-decision-config.mjs`, `scripts/seam-decision.mjs`, `biome.json`):** Aligned `timeoutMs` lower bound (`300..30000`), added `AKIA`/`ASIA`, URL credentials, and `TYPESAFE_API_KEY` redaction, and enabled Biome VCS ignore + `!!**/.repowise`.

## [2.21.0] - 2026-12-28

### Added
- **Loop-proof post-auto-`/compact` continuation in Herdr (`scripts/herdr-metrics.mjs`, `scripts/herdr-compact-hook.mjs`):**
  - Tracks unfinished `update_steps` (`in_progress`/`pending` count + up to 3 titles) and active `[GO]` tasks (cleared on `[DELIVERED]`/`[BLOCKED]` replies, new non-`[GO]` turns, or `CHECKPOINT`) inside incremental `readTranscriptMetrics` (`cursor_version: 2`).
  - When threshold or seam auto-`/compact` triggers during unfinished in-flight work, appends a deterministic `[auto-resume]` continuation prompt (`/compact [auto-resume] Continue ...`) so `agy` CLI immediately resumes from the compacted ledger instead of stalling idle at `>`.
  - Strict anti-loop guard: genuinely finished turns still receive bare `/compact`; consecutive auto-resumes are capped by `AGY_HERDR_MAX_AUTO_RESUMES` (default `1`, max `3`, reset on the next non-`/compact` user turn), refuse to chain on `[auto-resume]` turns, and can be disabled via `AGY_HERDR_AUTO_RESUME=off`.
- **Long-lived `agy` CLI worker RSS/swap diagnostics in `/agy-doctor` (`skills/agy-doctor/scripts/doctor-checks-procs.mjs`, `doctor.mjs`):**
  - Inspects running `agy` CLI workers (excluding `language_server` and `herdr`), reports RSS, Linux `VmSwap`, workspace basename, and uptime, emits `WARN` (`worker-high-rss`) above `AGY_DOCTOR_RSS_WARN_MIB` (default `2560` MiB / `2.5 GiB`), and adds a compact `workerProcesses` summary to text and JSON doctor output.

## [2.20.0] - 2026-12-25

### Added
- **Preemptive `PreToolUse` `enter_plan_mode` cache-warmth guard (`scripts/plan-mode-pre-guard.mjs`, `hooks.json`):** Scoped strictly to `matcher: "enter_plan_mode"` (`0 ms` overhead on `run_command`, `edit_file`, `read_file`, and all other tools). Inspects latest active tokens from `transcriptPath` (or persisted conversation state) and emits `{ decision: "ask", reason }` at `>= 150K` tokens (`AGY_PLAN_MODE_CACHE_THRESHOLD`) BEFORE `enter_plan_mode` executes and busts the prompt cache prefix (always exits `0` with explicit `{ decision: "allow" }` fail-open).
- **Structured `grep`/`rg` digest, MCP text-envelope JSON unwrapping, and warning-fallback diagnostics (`scripts/compress-formats.mjs`):**
  - Detects `file:line:text` `rg`/`grep` outputs (`kind === "grep"`) and folds them into a per-file match count + sample digest (`[Grep digest: N matches across M file(s)]`).
  - Unwraps MCP `[{ type: "text", text: "<json>" }]` / `{ content: [...] }` envelopes inside `compressJsonPayload()` and prioritizes common analysis keys (`findings`, `issues`, `warnings`, `results`, `items`, `matches`, `files`, `score`, `health`).
  - Falls back to deduplicated `warning:` / `warning[...]` lines in `collectDiagnosticLines()` when a log spill (such as `cargo clippy`) has zero error lines.
- **`agy 1.6.4` diagnostics in `/agy-doctor` (`skills/agy-doctor/scripts/`):**
  - Accepts a positional workspace path (`doctor.mjs <dir>`) alongside `--workspace` / `--cwd`.
  - Adds `skills-eviction-before-mcp-risk` (`WARN`) when combined active skills and MCP schema footprints risk silent skill eviction on `agy >= 1.6.4`.
  - Adds `swarm-skips-plugin-hooks` (`INFO`) noting upstream `#2739` (native `/swarm` skips installed plugin hooks/rules).
  - Updates `custom-agent-4x-quota` (`#1890` `1.5.32` parity + `#2716` frontmatter `model:` override) and disabled/unused MCP guidance (`#2614`/`#2608`, preferring `agy mcp remove <name>`).

### Changed
- **Stronger `PostInvocation` reactive polling guard (`scripts/post-invocation-guard.mjs`):** Tracks window-level standalone polling turns across intervening 0-tool wait turns (`>= 3`) in addition to consecutive streaks (`>= 2`), and directs agents to `NotificationTimeoutSeconds` on `run_command` (fixed in `agy 1.6.4`).
- **Updated `rules/AGENTS.md` (`R1`, `R2`, `R7`, `R8`):** Aligned with `agy 1.6.4` (`NotificationTimeoutSeconds`, per-file `rg --max-count` caveat, phase-aware compaction + `/btw` `>80K` warning, `#1890`/`#2716`, `#2695` explicit `model` in `/swarm`, `#2739`, `1.6.0` non-interactive subagents, and `#2614` `agy mcp remove`).

## [2.19.0] - 2026-12-22

### Added
- **High-context `enter_plan_mode` & mid-wave `codescene` polling guards (`scripts/post-invocation-guard.mjs`):**
  - Emits ONE cache-warmth nudge per episode when `enter_plan_mode` fires at `>= 150K` active tokens (`AGY_PLAN_MODE_GUARD`, `AGY_PLAN_MODE_CACHE_THRESHOLD`).
  - Emits ONE CodeHealth boundary nudge per edit window when `>= 3` mid-wave `codescene` (`code_health_score`/`code_health_review`) calls occur without an intervening `git add`/`git commit` boundary (`AGY_CODESCENE_POLL_GUARD`, `AGY_CODESCENE_POLL_THRESHOLD`), pointing to `repowise get_health` for iterative triage.
- **`repowise` conflict & ignore audits (`skills/agy-doctor/scripts/doctor-checks-runtime.mjs`):** Added `auditRepowiseIntegration()` detecting `repowise-distill-hook-conflict` (overlapping `.claude/settings*.json` `repowise distill` hooks), `repowise-unignored-dir` (`.repowise/` missing from `.gitignore` / `.git/info/exclude`), and `repowise-copilot-instructions-present`.
- **Enhanced `token-audit` diagnostics (`skills/token-audit/scripts/audit-transcript.mjs`, `audit-report.mjs`):** Tracks `planModeDrops` (cache-drop cost of `enter_plan_mode`/`exit_plan_mode`), `promptMotifs` (repeated root slash commands and `>= 60`-char prompts `>= 2x`), and flags `codescene` over-polling vs `codebase-memory-mcp` / `repowise`.
- **Updated `R6` & `R8` (`rules/AGENTS.md`):** Encoded three-way `codebase-memory-mcp` / `repowise` / `codescene` routing and high-context `enter_plan_mode` cache-cliff guidance.

### Fixed
- **`cli.log` path resolution in `/agy-doctor` (`skills/agy-doctor/scripts/doctor-checks-runtime.mjs`):** Probes `<geminiHome>/antigravity-cli/cli.log` first before falling back to legacy `logs/cli.log`, restoring live `cli-oauth-429-noise` detection.

## [2.18.0] - 2026-12-20

### Changed
- **Code Health decomposition of `host-compat`, `post-tool-compress`, and `agy-doctor`:**
  - Split `scripts/host-compat.mjs` into focused zero-dep ESM modules (`scripts/host-io.mjs`, `scripts/host-discovery.mjs`, `scripts/host-decision-config.mjs`) with a compatibility re-export barrel preserving all 28 named exports.
  - Split `scripts/post-tool-compress.mjs` into `scripts/compress-formats.mjs`, `scripts/compress-decision.mjs`, and thin hook entrypoint `scripts/post-tool-compress.mjs` preserving all 18 named exports and the `hooks.json` loader contract.
  - Split `skills/agy-doctor/scripts/doctor.mjs` into `skills/agy-doctor/scripts/doctor-checks-core.mjs`, `skills/agy-doctor/scripts/doctor-checks-runtime.mjs`, and thin CLI entrypoint `skills/agy-doctor/scripts/doctor.mjs` preserving all 13 named exports and CLI flags.

## [2.17.0] - 2026-12-20

### Changed
- **Code Health decomposition of `token-audit` (`skills/token-audit/scripts/`):** Split the 1,627-line `audit-sessions.mjs` monolith into focused zero-dep ESM modules (`audit-env.mjs`, `audit-transcript.mjs`, `audit-report.mjs`, and thin CLI entrypoint `audit-sessions.mjs`) while preserving 100% of public named exports and CLI flags.
- **Code Health decomposition of `herdr-compact-hook` (`scripts/`):** Split the 1,387-line `herdr-compact-hook.mjs` monolith into focused zero-dep ESM modules (`herdr-metrics.mjs`, `herdr-ledger.mjs`, `herdr-dispatch.mjs`, and thin orchestrator `herdr-compact-hook.mjs`) while preserving all named exports and the `hooks.json` loader contract.

### Documentation
- Documented `--limit N` and `--top N` session-cap aliases in `skills/token-audit/SKILL.md`.

## [2.16.0] - 2026-12-19

### Added
- **Reactive Wakeup Polling Guard (`scripts/post-invocation-guard.mjs`):** Detects consecutive polling-only turns (`manage_task(Action="status")`, `call_mcp_tool` `index_status`/`agent_run_status`/`datalake_job_status`, and matching eager `mcp_*` status tools) even across varying task IDs, emitting ONE concise `R1` directive per polling episode at `>= 2` consecutive turns (`AGY_POLL_NUDGE_THRESHOLD`, kill-switch `AGY_POLL_GUARD=0|off`) without terminating or disrupting turns that batch real work alongside status checks.
- **Ergonomic `--limit` and `--top` aliases in `token-audit` (`skills/token-audit/scripts/audit-sessions.mjs`):** Accepted alongside `--sessions` and `--max-sessions`.

### Changed
- **Code Health decomposition (`scripts/post-invocation-guard.mjs`, `scripts/media-gate.mjs`):** Extracted single-responsibility helpers for trajectory window parsing, streak detection, guard evaluation, and multimodal decision routing to eliminate deep nesting and high cyclomatic complexity.

## [2.15.0] - 2026-12-19

### Added
- **Opt-in multimodal inspection gate (`scripts/media-gate.mjs`):** Deterministically routes `>= 150K`-token sessions (`R8` multimodal TTFT cliff), bulk (`>= 3` images), and large (`>= 1.5 MiB`) image reads to a read-only `research` subagent (`0ms / $0`), with optional gray-zone `gemini-decision-2 -> gemini-decision-1` classification (`AGY_MEDIA_GATE_DECISION=on` or `decision.json` `mediaGate.enabled`) and spread-aware low-confidence (`< 0.72`) fail-safe delegation.
- **`--cwd` alias in `agy-doctor` (`skills/agy-doctor/scripts/doctor.mjs`):** Accepts `--cwd <dir>` and `--cwd=<dir>` alongside `--workspace <dir>` for ergonomic parity with other Antigravity CLI scripts.

## [2.14.0] - 2026-12-19

### Added
- **Deterministic pre-checkpoint constraint rescue (`rescuePreCheckpointConstraints` in `scripts/herdr-compact-hook.mjs`):** Before emitting `[Post-Compaction State Ledger]`, scans the pre-checkpoint transcript window (no LLM calls) for explicit bans (`never`/`нельзя`/etc.), numeric limits/ports/modes, and user commitments omitted by the `CHECKPOINT` summary, appending up to 4 redacted exact constraints (`<= 420` chars) so critical rules and numbers survive compaction.
- **`gemini-decision-2 -> gemini-decision-1` cascade on `404`/`429` (`scripts/seam-decision.mjs`, `scripts/post-tool-compress.mjs`):** Automatically retries once on `gemini-decision-1` within remaining deadline headroom when `gemini-decision-2` returns HTTP `404` or `429`.
- **Spread-aware low-confidence survival guard (`scripts/post-tool-compress.mjs`):** Fail-safe keeps uncertain borderline middle blocks (`confidence < 0.72` and `p >= 0.35`, tagged `uncertain`) instead of dropping potentially actionable diagnostics.

## [2.13.0] - 2026-12-18

### Added
- **Optional `apiKeyEnvFile` fallback in shared `decision.json` (`scripts/host-compat.mjs`, `skills/agy-doctor/scripts/doctor.mjs`):** `loadSharedDecisionConfig()` now supports an optional non-secret `"apiKeyEnvFile"` path (absolute or `~/...`, never relative, `<= 64 KiB`, safe no-eval `.env`/`export KEY=...` parser) as a fallback when `process.env[apiKeyEnv]` is unset — allowing `gemini-decision-2` hooks inside long-lived Herdr daemons, IDE hosts, or non-login launchers to resolve `GEMINI_API_KEY` without storing literal keys in `decision.json`. Explicit process env vars always take precedence.
- **`/agy-doctor` `apiKeyEnvFile` audits (`skills/agy-doctor/scripts/doctor.mjs`):** Added `decision-config-envfile-invalid`, `decision-config-envfile-missing`, and Unix `decision-config-envfile-perms` (warns when permissions exceed `0600`) checks alongside `decision-config-missing-env`.

## [2.12.1] - 2026-12-18

### Fixed
- **Full `decision.json` sub-block parity in `host-compat.mjs` and `/agy-doctor`:** Exposed `guardrailsGrayZone` and `mailWatcher` in `loadSharedDecisionConfig()` and checked them in `doctor.mjs` `decisionAnyEnabled`, so `decision-config-missing-env` detects missing `GEMINI_API_KEY` across all five plugin sub-blocks.
- **Deadline-headroom clamping in `post-tool-compress.mjs`:** `runCli()` passes `deadlineAt` to `handlePostToolUseAsync()` so the optional `gemini-decision-2` middle-block filter clamps its timeout inside remaining hook headroom (or skips cleanly when `< 400ms` remain), guaranteeing deterministic compression always completes before the `4.5s` watchdog.
- **`token-audit` `agy-guardrails@0.4.0` `decisionGate` breakdown:** `scanGuardrailsAudit()` and text reports now surface `decisionGate` counts (`downgraded_allow`, `escalated_deny`, etc.) recorded by `agy-guardrails >= 0.4.0`.

## [2.12.0] - 2026-12-18

### Added
- **Shared `~/.gemini/config/decision.json` loader (`scripts/host-compat.mjs`):** Added `loadSharedDecisionConfig()` (with `~/.omp/agent/decision.json` fallback and literal `apiKey` rejection) so `seam-decision.mjs` and `post-tool-compress.mjs` share model, thresholds, and `apiKeyEnv` across CLI, Herdr, and Hub without shell-rc drift.
- **3-question `gemini-decision-2` milestone-seam batch (`scripts/seam-decision.mjs`, `scripts/herdr-compact-hook.mjs`):** Switched default model to `gemini-decision-2` and upgraded `evaluateSeamDecision()` to evaluate `clean_seam` (`noul`), `compaction_urgency` (`score`), and `active_phase` (`choice`) in one zero-output-token prefill pass, vetoing premature compaction when `active_phase === "debugging_error"`.
- **Opt-in `PostToolUse` Decision-2 middle-block survival filter (`scripts/post-tool-compress.mjs`):** When `AGY_POSTTOOL_DECISION_FILTER=on` (or `postToolFilter.enabled: true` in `decision.json`) and an API key is present, `> 12 KiB` log outputs score up to 20 redacted middle blocks via `gemini-decision-2` (`<= 2.5s` timeout, fail-open) to preserve actionable middle context and cut `spill_rereads`.
- **`token-audit` `agy-guardrails` telemetry integration & `browser` subagent fix (`skills/token-audit/scripts/audit-sessions.mjs`):** Added `"browser"` to `BUILTIN_SUBAGENTS` (stops misclassifying built-in browser subagents as `custom(4x-risk)`) and added `scanGuardrailsAudit()` to report `agy-guardrails` `audit.jsonl` / `last-seen.json` telemetry alongside token metrics.
- **`agy 1.5.32` / Hub `2.41.1` checks in `/agy-doctor` (`skills/agy-doctor/scripts/doctor.mjs`):** Added `UserPromptSubmit` flat-lifecycle support, `mdm-admin-settings` detection, `cli-oauth-429-noise` scan of `cli.log`, and `decision-config-literal-key` / `decision-config-missing-env` audits.

## [2.11.0] - 2026-12-11

### Added
- **Opt-in `gemini-decision-1` gray-zone milestone-seam detector (`scripts/seam-decision.mjs`, `scripts/herdr-compact-hook.mjs`):** When explicitly enabled via `AGY_HERDR_SEAM_DECISION=on` and `GEMINI_API_KEY` is present, Herdr `Stop` spawns the detached `dispatch` worker with `--seam-check 1` inside the gray zone (`AGY_HERDR_SEAM_MIN_TOKENS` default `250K` up to `AGY_HERDR_AUTO_COMPACT_THRESHOLD` default `360K`). The detached worker redacts the recent transcript tail, queries `POST /v1beta/decisions` (`gemini-decision-1`, `0` output tokens, `4s` timeout) for `clean_seam`, holds compaction mid-debug (`p < AGY_HERDR_SEAM_THRESHOLD`, default `0.85`), and compacts proactively on clean milestone seams before `>400K` KV-cache eviction. Always fails open to the normal `360K` threshold on error, timeout, or missing key.

## [2.10.0] - 2026-12-10

### Added
- **Eager `mcp_.*` `PostToolUse` compression (`hooks.json`, `scripts/post-tool-compress.mjs`):** Extended `PostToolUse` matcher and allowlist to `run_command|call_mcp_tool|mcp_.*` so oversized eager MCP tool results are compressed before entering context and counted in `token-audit`.
- **Herdr cache-aware delayed compaction & 7-rule instructions (`scripts/herdr-compact-hook.mjs`, `skills/compact-seam/`):** Added opt-in `AGY_HERDR_COMPACT_DELAY_SEC` (cancels if a new user turn arrives; bypassed immediately at `AGY_HERDR_HARD_CEILING`, default `650K`), opt-in `AGY_HERDR_COMPACT_INSTRUCTIONS` (`on` or custom single-line text), and `request-compact.mjs --instructions` to mitigate `#2407` compaction boilerplate duplication.
- **6 new `/agy-doctor` checks (`skills/agy-doctor/scripts/doctor.mjs`):** Added `~/.agents/skills` duplicate/bloat scan (`1.5.16`/`v2.36+`), `"disabled": true` MCP server warning (`#2446`/`#1088`), `1.5.26` lazy-ACP qualification for `mcp-eager-budget-risk`, `1.5.25`/`v2.39`/`#2427` nuance for `PreToolUse {}`, `24,000`-byte per-file rule cap, 64-char `mcp_<plugin>_<server>_<tool>` limit (`1.5.25`), dot-dir/`__pycache__` plugin validation warning (`1.5.28`), and `>= 50 MiB` Hub DB bloat warning (`#2430`).
- **Compaction Quality Report & surface breakdown in `token-audit` (`skills/token-audit/scripts/audit-sessions.mjs`):** Raised `--days` session cap from `500` to `5,000`, added `--max-sessions 0` (unlimited) and explicit `truncated` reporting, added `--surface ide` fallback to Desktop 2.0 `antigravity/brain`, added Compaction Quality metrics (`avg before -> after`, `low_saving >50%`, `premature <=300s`, `dormant >=24h`), and added multi-surface breakdown (CLI vs App model switches, `edit_file` error rate, single-tool %).

### Fixed
- **Docs & Rules sync (`rules/AGENTS.md`, `README.md`):** Added YAML `description:` frontmatter to `rules/AGENTS.md` (`agy >= 1.5.23`), refined `R5`/`R8` guidance (`#1886`, `#2421`, `#2430`, `1.5.28` `usageIndicators`), and fixed `README.md` drift (`6000` chars + `run_command|call_mcp_tool|mcp_.*`).

## [2.9.0] - 2026-12-08

### Fixed
- **`SYSTEM_SDK` subagent transcript detection (`agy >= 1.5.25`):** Updated `isSubagentTranscript()` in `scripts/host-compat.mjs` to recognize `source: "SYSTEM_SDK"` alongside `"SYSTEM"` on line 0 of subagent and `/swarm` transcripts (eliminates false Herdr `Stop` dispatches against subagents and fixes `Root vs Subagent` classification in `token-audit`).
- **Herdr `Agent(` status banner & attribution integrity (`herdr-compact-hook.mjs`):** Added `Agent(` to `STATUS_BANNER_RE` so active subagent status lines are not mistaken for unsent user drafts, and added explicit non-authorizing context framing to `[Post-Compaction State Ledger]`.
- **`R8` Gemini 4 cache-prefix contract (`rules/AGENTS.md`):** Removed mid-session `/effort` lowering advice (Gemini 4 serializes `thinking_level` first in the prefix cache key, so changing `/effort` mid-session busts 100% of cached context); added `R1` caution against leaving unattended long builds/daemons inside metered sessions.
- **`run-command-guard.mjs` hardening:** Removed untrusted workspace `.agents/plugins/...` and `.` fallbacks from `buildGlobalHookCommand()`, migrated `pre-tool-use` stdin to `readBoundedStdinAsync()` + `installHookWatchdog()`, and added `# allow-raw` / `# allow-shell` inline bypass, `AGY_WORKFLOW_HYGIENE_COMMAND_GUARD=0` kill-switch, and `install --dry-run` + `.bak` backups.

### Added
- **Kind-aware `PostToolUse` distillation (`post-tool-compress.mjs`):** Added zero-dep structural compression for `json` (key/array skeleton preserving error/status fields), `diff` (per-file header + `+/-` counts + hunk heads), `markdown` (heading outline + head/tail), and fence-safe truncation across all kinds.
- **New `token-audit` telemetry (`audit-sessions.mjs`):** Added `idle_wakeup(>=25m)` cache-drain detection, `mid_session_model_switches` tracking, honest `PostToolUse` compression savings ledger (`compressed=N, saved X KiB`), and `process.exitCode` cleanup for safe `--json` piping.
- **New `/agy-doctor` checks (`doctor.mjs`):** Added `mcp-schema-anyof-oneof` (`INFO`, Gemini schema compatibility) and `hub-db-corrupt-or-empty` (`WARN`, detects 0-byte Hub summary DB files).

## [2.8.1] - 2026-12-07

### Added
- **Turn-efficiency rules (`rules/AGENTS.md` `R3–R5`):** Added large-file header prefetch (`>800`-line files you may edit), fix-all-reported-errors before re-running checks, no redundant re-reads of unchanged files or re-runs of already-passing tests/diffs without intervening edits, and compact single-command validation + status/diff bundling with batch-size awareness.
- **`token-audit` redundant work metrics (`audit-sessions.mjs`):** Added `redundant_unchanged` (re-reading an unmodified file/covered range inside the same post-compaction window, excluding edits, mutating shell commands, failed reads, and `>800`-line continuations) and `redundant_verify` (re-running an already-passing verification command with zero intervening edits).
- **Alternating 2-step loop breaker (`post-invocation-guard.mjs`):** Extended the `PostInvocation` loop circuit breaker to detect identical alternating `A <-> B` cycles (nudge once at `>=3` cycles, clean terminate at `>=4` cycles, deduped per episode with zero `metadata` on `injectSteps`).

## [2.8.0] - 2026-12-07

### Fixed
- **Go protobuf panic on `agy >= 1.5.25`:** Removed `metadata: { user_markdown }` from `injectSteps[].systemMessage` in `session-start-snapshot.mjs`, `herdr-compact-hook.mjs`, and `post-invocation-guard.mjs` (previously caused `type mismatch: cannot convert string to message` panics that silently dropped `SessionStart` snapshots and `PreInvocation` ledgers).
- **Herdr `Stop` auto-compact Swarm banner false-positive:** Updated `isPromptReadyAndEmpty()` in `herdr-compact-hook.mjs` to skip Antigravity's `● Swarm(...)` status banner frame when inspecting the prompt box while still aborting on genuine unsent user drafts.
- **`PostToolUse` compressor activation below 10 KiB cliff:** Lowered `DEFAULT_MAX_CHARS` from `12,000` to `6,000` (below Antigravity's `10,240`-byte offload cliff), widened `PostToolUse` matcher to `run_command|call_mcp_tool`, and added trusted `.gemini/**/output.txt` offload summarization so omitted middle diagnostic lines surface directly without extra `spill_rereads` turns.
- **`/agy-doctor` accuracy & quota display:** Deduplicated `mcp-stale-cache-dir` across CLI/App surfaces, recognized plugin-bundled and workspace/app MCP configs (`google-cloud-developer_developer-knowledge` no longer flagged as orphaned), raised `--with-usage` timeout to `12s`, and added Windows NTFS junction (`#2289`) and untrusted workspace hook fallback checks.

### Security & Hardening
- Removed workspace-relative `.agents/plugins/workflow-hygiene` and `.` fallbacks from `hooks.json` inline ESM loaders to prevent untrusted repositories from hijacking hook execution when `PLUGIN_ROOT` is unset.
- Added `readBoundedStdin()` (`2 MiB` cap) and `unref()`'d Windows/POSIX `installHookWatchdog()` in `host-compat.mjs` across all lifecycle hooks.
- Tightened `rules/AGENTS.md` (`R2`, `R4`, `R8`): ban `xhigh` on routine subagents and `/swarm` workers, pin `/swarm` monitor to `flash`, kill finished workers/monitor on `[done]`, eliminate empty pre-wakeup yields, and prefer locally allowlisted parallel `read_file` over micro-MCP calls.

## [2.7.0] - 2026-12-03

### Added
- Zero-MCP `PostToolUse` output compressor (`scripts/post-tool-compress.mjs` + `hooks.json` `PostToolUse` on `run_command`) using Antigravity's native `overwriteResult` (`agy >= 1.5.21`, fail-open `{}` on older versions) to fold oversized command outputs (head + diagnostic/error lines + tail) while spilling full logs to bounded `PLUGIN_DATA/spills/`.
- Working-set `read_file` line-span recovery (`Recent working-set spans`) in `scripts/herdr-compact-hook.mjs` post-compaction ledger to cut post-compaction file re-reads.
- New `/agy-doctor` checks: `hooks-grouped-lifecycle-error` / `hooks-flat-tool-event-error` (detects `hooks.json` schema errors that drop all hooks), `mcp-stale-cache-dir` (orphaned MCP cache folders), `mcp-eager-budget-risk` (`>50 KiB` schema sets), and opt-in `--with-usage` (`agy usage --json` on `agy >= 1.5.22`).
- Added `--days N`, `--json`, `--help`, fail-closed CLI flag validation, per-MCP call summary, and subagent `xhigh` cache-risk reporting to `skills/token-audit/scripts/audit-sessions.mjs`.
- Updated `rules/AGENTS.md` (`R2`, `R6`, `R8`) with `/swarm` brief hygiene, `xhigh` subagent caution, and empty-yield wakeup cache protection.

## [2.6.2] - 2026-12-01

### Fixed
- Converted `skills/agy-doctor/SKILL.md` `description` to a YAML folded block scalar (`>-`) so strict YAML parsers (including `agy` CLI `1.3.5` on Windows) do not silently drop the skill on unquoted `: `.
- Added strict YAML frontmatter scalar regression checks to `tests/manifests.test.mjs`.
- Updated `README.md` validation command to portable `agy plugin validate .` with an `agy >= 1.5` note for `--strict`.

## [2.6.1] - 2026-12-01

### Fixed
- Fixed live Antigravity `transcript.jsonl` schema parsing in `post-invocation-guard.mjs` and `herdr-compact-hook.mjs` via shared `parseTranscriptToolArgs` in `host-compat.mjs` (unwraps JSON-encoded string values inside `tc.args` alongside `tc.arguments` fallback, eliminating false-positive loop terminations and enabling live Verification Gate & pre-checkpoint recovery).
- Replaced `tc.id`/`ev.tool_call_id` matching in `extractPreCheckpointContext` with a FIFO pending-call queue matching live `PLANNER_RESPONSE` -> `GENERIC` order and case-insensitive Windows workspace prefix stripping.
- Fixed `/agy-doctor` false-positive `multiple-session-start-snapshots` on `agy-dream`, filtered out disabled plugins across `doctor.mjs` and `isPluginInstalled`, and included `ANTIGRAVITY_APP_DATA_DIR/mcp` in MCP schema scanning.
- Added `attachStdoutEpipeHandler()`, `--help`, and fail-closed CLI option parsing to `skills/compact-seam/scripts/request-compact.mjs`.
- Updated `README.md`, `skills/agy-doctor/SKILL.md`, and `skills/token-audit/SKILL.md` (`--root-only`) to match v2.6.x features.

## [2.6.0] - 2026-12-01

### Added
- Anti-amnesia post-compaction ledger in `scripts/herdr-compact-hook.mjs` injecting pinned invariants (`.agy-invariants.md` / `AGENTS.md`), pre-checkpoint edited file list, and last check outcome once per `CHECKPOINT`.
- Live `PostInvocation` loop circuit breaker (`5x` recovery nudge, `8x` `terminationBehavior: "terminate"`) and opt-in bounded post-write verification gate (`AGY_VERIFY_GATE=1` / `.agy-verify-gate`) in `scripts/post-invocation-guard.mjs`.
- Offline `/agy-doctor` diagnostics skill (`skills/agy-doctor/`) auditing 4x custom agents, 20K `defaultRulesBudget`, duplicate plugins, `PreToolUse` `{}` deny traps, non-portable hooks, and MCP Turn-1 footprint.
- Automatic `SessionStart` snapshot deduplication when `agy-fast` is enabled (`AGY_WORKFLOW_HYGIENE_SNAPSHOT=force` to override).

### Fixed
- Updated `scripts/run-command-guard.mjs` passthroughs and fail-open fallbacks to emit explicit `{"decision":"allow"}` instead of `{}` (Antigravity treats `{}` from `PreToolUse` as `deny`).

## [2.5.0] - 2026-11-30

### Added
- Unified `resolveDataDirs` across `PLUGIN_DATA` and `ANTIGRAVITY_APP_DATA_DIR/plugin_data/<name>`.
- Added `cacheDrops.offenders`, `loopSignals`, and `spillRereads` to `skills/token-audit/scripts/audit-sessions.mjs`.
