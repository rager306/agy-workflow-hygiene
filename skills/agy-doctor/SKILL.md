---
name: agy-doctor
description: >-
  Offline environment diagnostics for Google Antigravity (CLI, IDE, App, WSL):
  checks 4x custom-agent quota traps, 20K defaultRulesBudget usage, duplicate
  plugin installs, PreToolUse empty-object deny bugs, non-portable hook commands,
  and MCP Turn-1 schema bloat. Use when the user asks to diagnose Antigravity
  setup, plugins, hooks, quota leaks, or Turn-1 context bloat.
compatibility: Zero-dependency Node.js >= 20 ESM. Works on Ubuntu CLI, Windows Antigravity IDE/App, and WSL.
---

# AGY Environment Doctor (`/agy-doctor`)

Run a fast, offline, read-only audit of the local Antigravity configuration across Linux CLI, Windows IDE/App, and WSL.

## What It Checks

1. **Custom-Agent Quota & Model-Override Traps (`#1890` / `#2716`)**: Detects custom `agents/*.md` files in installed plugins, `~/.agents/agents/`, or `<workspace>/.agents/agents/` (`4x` quota on `1.5.17–1.5.31`, reverted to `1x` in `1.5.32`; frontmatter `model:` still silently overrides `invoke_subagent(Model=...)` on `>= 1.5.32`).
2. **20,000-Token `defaultRulesBudget` (`#202731`)**: Sums all active `always_on` rules across `~/.gemini/config/AGENTS.md`, `~/.gemini/config/rules/`, plugin `rules/`, and workspace `AGENTS.md` / `.agents/rules/`, warning above 15,000 tokens and flagging errors above 20,000 tokens.
3. **Duplicate Plugin Discovery (`#1937`)**: Flags plugins installed in more than one discovery root (`~/.gemini/config/plugins`, surface-specific `plugins/`, or `.agents/plugins/`).
4. **Hook Protocol & Cross-Platform Safety**:
   - Flags `PreToolUse` fail-open handlers that emit `{}` without an explicit `"decision"` (Antigravity treats `{}` in `PreToolUse` as `deny`).
   - Flags grouped `{"hooks":[...]}` entries inside flat lifecycle events (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) or flat handlers inside `PreToolUse`/`PostToolUse` (schema mismatch drops the entire `hooks.json`).
   - Flags shell-expanded `$PLUGIN_ROOT` / `${PLUGIN_ROOT}` and `python3`/`.sh` commands that fail on Windows `cmd /c`.
5. **MCP Turn-1 Footprint, `1.6.4` Skill-Before-MCP Eviction & Cache Hygiene**: Counts enabled and `"disabled": true` MCP servers (`#2446`/`#2614`/`#2608`), cached tool schemas and total byte size (`>50 KiB` risk), combined Turn-1 `skills-eviction-before-mcp-risk` (`agy >= 1.6.4` evicts skills before MCP tools), `anyOf`/`oneOf` schema-coercion advisories (`mcp-schema-anyof-oneof`), orphaned cache directories under `<appDataDir>/mcp/`, and `/swarm` plugin-hook isolation advisories (`#2739`).
6. **App/Hub Summary Store Health**: Flags empty or unreadable `~/.gemini/antigravity/{agyhub_summaries_proto.pb,conversation_summaries.db}` files (`hub-db-corrupt-or-empty`) that can trigger Antigravity Hub crash loops.
7. **Long-Lived Worker RSS / Swap Growth & Host Runtime Signals**: Inspects running `agy` CLI worker processes (`ps` + Linux `/proc/<pid>/{status,cwd}`) and warns (`worker-high-rss`) above `AGY_DOCTOR_RSS_WARN_MIB` (default `2560` MiB / `2.5 GiB`); also scans recent CLI/task logs for runaway `>= 50 MiB` log files (`bg-task-log-bloat`), failing OAuth DCR MCP servers (`cli-mcp-oauth-dcr-failed`), OAuth 429 churn, and `git core.fsmonitor = true` (`git-fsmonitor-plugin-install`, `#2973`).
8. **Compound Engineering 3.43+ & Manifest-Path Hygiene**: Flags references to retired CE 3.43 skills (`ce-commit`, `ce-worktree`, `ce-compound-refresh`, `ce-promote`, `ce-test-xcode`) in workspace/global instruction files (`ce-retired-skill-ref`), active retired keys (`packs`, `work_engine_*`, `ce_promote_spiral_optout`) in `.compound-engineering/config*.yaml` (`ce-retired-config-keys`), and missing relative component paths declared in installed `plugin.json` manifests (`plugin-manifest-missing-path`).
9. **`herdr-core` (`hc`) Registry Drift, Cross-Platform Session Freshness & Terminal Backend**: Compares `~/.gemini/config/agent-mail.json` (`surface: "cli-hc"`) desired `bootResumeMode` and declared metadata against live `hc` terminals (`hc-registry-resume-drift`, `hc-registry-metadata-drift` with conversation IDs redacted), checks live `agy.ver`, `agy.hooks`, and `agy.plugins` labels against installed disk versions and content digests without `/proc` (`hc-session-stale-agy-version`, `hc-session-stale-hooks`, `hc-session-stale-plugins`), and reports the active terminal backend (`hc`, deprecated `herdr`, or `unmanaged`).

## Run

Locate `<plugin-root>` (`~/.gemini/config/plugins/workflow-hygiene` on Linux/WSL, `%USERPROFILE%\.gemini\config\plugins\workflow-hygiene` on Windows, or `.agents/plugins/workflow-hygiene` when installed workspace-locally), then run:

```bash
node <plugin-root>/skills/agy-doctor/scripts/doctor.mjs "$(pwd)"
# or explicitly:
node <plugin-root>/skills/agy-doctor/scripts/doctor.mjs --workspace "$(pwd)"
```

Flags:
- `[workspace-dir]` / `--workspace <dir>` / `--cwd <dir>`: Workspace root to include in rule, agent, and hook checks (defaults to current working directory).
- `--json`: Emit machine-readable JSON summary and findings.
- `--strict`: Exit `1` if any `ERROR` finding is present (default exit `0`).
- `--with-usage`: Also query `agy usage --json` (`agy >= 1.5.22`, fail-open) to display remaining 5h/weekly quota pools.

## Interpreting Output

- Fix `ERROR` items first (`pretooluse-empty-object-deny`, `rules-budget-exceeded`).
- For `custom-agent-4x-quota`, remove custom `agents/*.md` and use built-in `self`/`research` subagents with `rules/` and `skills/`.
- For `mcp-turn1-footprint` or `skills-eviction-before-mcp-risk`, remove unused global MCP servers via `agy mcp remove <name>` (preferred over `disable` per `#2614`) and set `disable-model-invocation: true` on unused skills.
