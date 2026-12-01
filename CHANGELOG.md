# Changelog

All notable changes to `agy-workflow-hygiene` are documented in this file.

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
