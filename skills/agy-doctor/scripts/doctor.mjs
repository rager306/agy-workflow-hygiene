#!/usr/bin/env node
/**
 * Zero-dependency offline Antigravity environment doctor (`workflow-hygiene`).
 * Audits local configuration across CLI, IDE, Desktop App, WSL, and Windows for:
 *   - 4x custom-agent quota traps (`agents/*.md`)
 *   - 20K `defaultRulesBudget` exhaustion across global/plugin/workspace rules
 *   - Duplicate plugin installations across discovery roots
 *   - Hook protocol & cross-platform footguns (`PreToolUse` `{}` deny trap,
 *     `$PLUGIN_ROOT` shell expansion, `python3`/`.sh` commands, duplicate snapshots)
 *   - MCP Turn-1 schema footprint bloat
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachStdoutEpipeHandler,
  readDisabledPluginNames,
  readJsonFileSafe,
  readPluginVersion,
  resolveGeminiConfigDir,
  resolveGeminiHome,
  stripBom,
} from "../../../scripts/host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const RULES_BUDGET_TOKENS = 20_000;
export const RULES_WARN_TOKENS = 15_000;
export const MCP_SERVERS_WARN = 6;
export const MCP_SCHEMAS_WARN = 60;
export const MCP_SCHEMA_BYTES_WARN = 50_000;

const FLAT_LIFECYCLE_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
const GROUPED_TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

function hasSchemaUnionKey(val, depth = 0) {
  if (!val || typeof val !== "object" || depth > 12) return false;
  if (Array.isArray(val)) return val.some((item) => hasSchemaUnionKey(item, depth + 1));
  for (const [k, v] of Object.entries(val)) {
    if (k === "anyOf" || k === "oneOf") return true;
    if (hasSchemaUnionKey(v, depth + 1)) return true;
  }
  return false;
}

function listMdFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
        out.push(path.join(dir, ent.name));
      }
    }
  } catch {
    // ignore unreadable dir
  }
  return out.sort();
}

function listPluginDirs(rootDir, disabledNames = new Set()) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const out = [];
  try {
    for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const full = path.join(rootDir, ent.name);
      const manifest = readJsonFileSafe(path.join(full, "plugin.json"));
      if (manifest && typeof manifest === "object") {
        if (manifest.disabled === true || manifest.enabled === false) continue;
        const name = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : ent.name;
        if (disabledNames.has(name) || disabledNames.has(ent.name)) continue;
        out.push({
          name,
          version: typeof manifest.version === "string" ? manifest.version.trim() : "unknown",
          dir: full,
          isSymbolicLink: ent.isSymbolicLink(),
          manifest,
        });
      }
    }
  } catch {
    // ignore unreadable dir
  }
  return out;
}

function isAlwaysOnRuleFile(filePath, content) {
  const base = path.basename(filePath).toUpperCase();
  if (base === "AGENTS.MD") return true;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fm) return true;
  return /^trigger:\s*always_on\b/m.test(fm[1]) || !/^trigger:/m.test(fm[1]);
}

function auditHooksFile(filePath, findings) {
  const raw = readJsonFileSafe(filePath);
  if (!raw || typeof raw !== "object") return { hasSessionStartSnapshot: false };

  let hasSessionStartSnapshot = false;
  const checkCommand = (eventName, cmd, groupName) => {
    if (typeof cmd !== "string" || !cmd.trim()) return;
    if (/\$\{?PLUGIN_ROOT\}?/.test(cmd)) {
      findings.push({
        severity: "WARN",
        code: "hook-plugin-root-var",
        target: filePath,
        message: `${groupName}.${eventName} shell-expands $PLUGIN_ROOT (breaks strict validation / Windows cmd).`,
      });
    }
    if (/\bpython3\b|\b(?:bash|sh)\s+-c\b|\.sh\b/i.test(cmd)) {
      findings.push({
        severity: "WARN",
        code: "hook-nonportable-shell",
        target: filePath,
        message: `${groupName}.${eventName} invokes python3 or POSIX shell (breaks Windows cmd /c).`,
      });
    }
    if (eventName === "PreToolUse") {
      const hasEmptyFallback =
        /(?:stdout\.write|console\.log)\(\s*(?:['"]\{\}\\?n?['"]|JSON\.stringify\(\s*\{\s*\}\s*\))\s*\)/.test(cmd);
      if (hasEmptyFallback) {
        findings.push({
          severity: "ERROR",
          code: "pretooluse-empty-object-deny",
          target: filePath,
          message: `${groupName}.PreToolUse fails open with {} without an explicit "decision" (Antigravity treats {} in PreToolUse as deny).`,
        });
      }
    }
    if (
      eventName === "SessionStart" &&
      /(?:session[-_]start[-_]snapshot|workspace[-_]?snapshot|agy[-_]fast)/i.test(cmd) &&
      !/dream-hook/i.test(cmd)
    ) {
      hasSessionStartSnapshot = true;
    }
    if (
      /(?:\b(?:p|path)\.join\(\s*['"]\.agents['"]\s*,\s*['"]plugins['"]|['"]\.agents[\\/]plugins(?:['"\\/]|$)|,\s*['"]\.['"]\s*\])/.test(
        cmd,
      )
    ) {
      findings.push({
        severity: "WARN",
        code: "hooks-untrusted-workspace-fallback",
        target: filePath,
        message: `${groupName}.${eventName} falls back to workspace-relative .agents/plugins or '.' (untrusted repos could hijack hook execution when PLUGIN_ROOT is unset).`,
      });
    }
  };

  for (const [groupName, group] of Object.entries(raw)) {
    if (!group || typeof group !== "object" || group.enabled === false) continue;
    for (const [eventName, entries] of Object.entries(group)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (FLAT_LIFECYCLE_EVENTS.has(eventName) && Array.isArray(entry?.hooks) && typeof entry?.command !== "string") {
          findings.push({
            severity: "ERROR",
            code: "hooks-grouped-lifecycle-error",
            target: filePath,
            message: `${groupName}.${eventName} uses grouped {"hooks":[...]} syntax; Antigravity requires flat command handlers for ${eventName} and drops the entire hooks.json on parse error.`,
          });
        }
        if (GROUPED_TOOL_EVENTS.has(eventName) && typeof entry?.command === "string" && !Array.isArray(entry?.hooks)) {
          findings.push({
            severity: "ERROR",
            code: "hooks-flat-tool-event-error",
            target: filePath,
            message: `${groupName}.${eventName} uses flat command syntax; Antigravity requires grouped {"matcher":...,"hooks":[...]} handlers for ${eventName}.`,
          });
        }
        if (typeof entry?.command === "string") {
          checkCommand(eventName, entry.command, groupName);
        }
        if (Array.isArray(entry?.hooks)) {
          for (const sub of entry.hooks) {
            if (typeof sub?.command === "string") {
              checkCommand(eventName, sub.command, groupName);
            }
          }
        }
      }
    }
  }
  return { hasSessionStartSnapshot };
}

/**
 * Run offline Antigravity environment audit.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, workspace?: string }} [opts]
 */
export function runDoctor(opts = {}) {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const configDir = resolveGeminiConfigDir({ env, homeDir });
  const workspace = opts.workspace ? path.resolve(opts.workspace) : "";

  const findings = [];

  // 1. Discover plugins across all roots and detect duplicates (#1937)
  const pluginRoots = [
    path.join(configDir, "plugins"),
    path.join(geminiHome, "antigravity-cli", "plugins"),
    path.join(geminiHome, "antigravity-ide", "plugins"),
    path.join(geminiHome, "antigravity", "plugins"),
  ];
  if (workspace) {
    pluginRoots.push(path.join(workspace, ".agents", "plugins"));
  }

  const disabledNames = readDisabledPluginNames({ env, homeDir });
  const pluginsByName = new Map();
  const allPlugins = [];
  for (const root of pluginRoots) {
    for (const pl of listPluginDirs(root, disabledNames)) {
      allPlugins.push(pl);
      const list = pluginsByName.get(pl.name) || [];
      list.push(pl.dir);
      pluginsByName.set(pl.name, list);
    }
  }
  const platform = opts.platform ?? process.platform;
  for (const [name, dirs] of pluginsByName.entries()) {
    if (dirs.length > 1) {
      findings.push({
        severity: "WARN",
        code: "duplicate-plugin",
        target: name,
        message: `Plugin "${name}" installed in ${dirs.length} roots: ${dirs.join(", ")}`,
      });
    }
  }
  if (platform === "win32") {
    for (const pl of allPlugins) {
      if (pl.isSymbolicLink) {
        findings.push({
          severity: "WARN",
          code: "windows-plugin-junction",
          target: pl.dir,
          message: `Plugin "${pl.name}" is a symlink/NTFS junction on Windows (agy 1.5.25 runtime silently skips directory junctions even though plugin validate passes; install with \`agy plugin install\`).`,
        });
      }
    }
  }

  // 2. 4x custom-agent quota trap check (#1890)
  const agentRoots = [path.join(homeDir, ".agents", "agents")];
  if (workspace) agentRoots.push(path.join(workspace, ".agents", "agents"));
  for (const pl of allPlugins) {
    agentRoots.push(path.join(pl.dir, "agents"));
  }
  const customAgents = [];
  for (const aDir of agentRoots) {
    for (const f of listMdFiles(aDir)) {
      customAgents.push(f);
    }
  }
  if (customAgents.length > 0) {
    findings.push({
      severity: "WARN",
      code: "custom-agent-4x-quota",
      target: customAgents[0],
      message: `Found ${customAgents.length} custom agent file(s) (custom agents incur 4x Gemini quota on agy >= 1.5.17): ${customAgents
        .slice(0, 5)
        .map((f) => path.basename(f))
        .join(", ")}`,
    });
  }

  // 3. 20K defaultRulesBudget audit (#202731)
  const ruleFiles = [];
  const globalAgents = path.join(configDir, "AGENTS.md");
  if (fs.existsSync(globalAgents)) ruleFiles.push(globalAgents);
  ruleFiles.push(...listMdFiles(path.join(configDir, "rules")));
  for (const pl of allPlugins) {
    ruleFiles.push(...listMdFiles(path.join(pl.dir, "rules")));
  }
  if (workspace) {
    const wsAgents = path.join(workspace, "AGENTS.md");
    if (fs.existsSync(wsAgents)) ruleFiles.push(wsAgents);
    ruleFiles.push(...listMdFiles(path.join(workspace, ".agents", "rules")));
  }

  let totalRuleBytes = 0;
  const activeRuleFiles = [];
  const seenRulePaths = new Set();
  for (const rf of ruleFiles) {
    const resolved = path.resolve(rf);
    if (seenRulePaths.has(resolved)) continue;
    seenRulePaths.add(resolved);
    try {
      const content = stripBom(fs.readFileSync(resolved, "utf8"));
      if (!isAlwaysOnRuleFile(resolved, content)) continue;
      const bytes = Buffer.byteLength(content, "utf8");
      totalRuleBytes += bytes;
      activeRuleFiles.push({ path: resolved, bytes, estTokens: Math.ceil(bytes / 4) });
    } catch {
      // ignore unreadable file
    }
  }
  const estRuleTokens = Math.ceil(totalRuleBytes / 4);
  if (estRuleTokens >= RULES_BUDGET_TOKENS) {
    findings.push({
      severity: "ERROR",
      code: "rules-budget-exceeded",
      target: "rules",
      message: `Estimated always_on rules footprint (~${estRuleTokens.toLocaleString()} tokens across ${activeRuleFiles.length} files) exceeds the 20,000-token defaultRulesBudget; rules risk silent demotion.`,
    });
  } else if (estRuleTokens >= RULES_WARN_TOKENS) {
    findings.push({
      severity: "WARN",
      code: "rules-budget-high",
      target: "rules",
      message: `Estimated always_on rules footprint (~${estRuleTokens.toLocaleString()} / 20,000 tokens across ${activeRuleFiles.length} files) is above 75% of defaultRulesBudget.`,
    });
  }

  // 4. Hook protocol & cross-platform safety audit
  const hookFiles = [];
  const globalHooks = path.join(configDir, "hooks.json");
  if (fs.existsSync(globalHooks)) hookFiles.push(globalHooks);
  if (workspace) {
    const wsHooks = path.join(workspace, ".agents", "hooks.json");
    if (fs.existsSync(wsHooks)) hookFiles.push(wsHooks);
  }
  for (const pl of allPlugins) {
    const ph = path.join(pl.dir, "hooks.json");
    if (fs.existsSync(ph)) hookFiles.push(ph);
  }
  let snapshotHookCount = 0;
  for (const hf of hookFiles) {
    const res = auditHooksFile(hf, findings);
    if (res.hasSessionStartSnapshot) snapshotHookCount += 1;
  }
  const hasDedupedFastPair = pluginsByName.has("workflow-hygiene") && pluginsByName.has("agy-fast");
  const effectiveSnapshotHooks = hasDedupedFastPair ? snapshotHookCount - 1 : snapshotHookCount;
  if (effectiveSnapshotHooks > 1) {
    findings.push({
      severity: "INFO",
      code: "multiple-session-start-snapshots",
      target: "hooks",
      message: `Detected ${snapshotHookCount} hooks.json files registering SessionStart snapshot handlers.`,
    });
  }

  // 5. MCP Turn-1 footprint audit (deduplicated across CLI/IDE/App surfaces)
  const mcpCfgPath = path.join(configDir, "mcp_config.json");
  const mcpCfg = readJsonFileSafe(mcpCfgPath);
  const hasMcpConfig = Boolean(mcpCfg?.mcpServers && typeof mcpCfg.mcpServers === "object");
  const enabledServers = [];
  if (mcpCfg?.mcpServers && typeof mcpCfg.mcpServers === "object") {
    for (const [name, cfg] of Object.entries(mcpCfg.mcpServers)) {
      if (cfg && typeof cfg === "object" && cfg.disabled !== true) {
        enabledServers.push(name);
      }
    }
  }
  const configuredServers = new Set(hasMcpConfig ? Object.keys(mcpCfg.mcpServers) : []);
  const enabledServerSet = new Set(enabledServers);
  // Also recognize app-level, workspace-level, and plugin-bundled MCP servers so
  // valid schema caches (e.g. `google-cloud-developer_developer-knowledge`) are neither
  // falsely flagged as orphaned nor undercounted against the ACP schema budget.
  const extraMcpConfigs = [path.join(geminiHome, "antigravity", "mcp_config.json")];
  if (workspace) extraMcpConfigs.push(path.join(workspace, ".agents", "mcp_config.json"));
  for (const cfgPath of extraMcpConfigs) {
    const extraCfg = readJsonFileSafe(cfgPath);
    if (extraCfg?.mcpServers && typeof extraCfg.mcpServers === "object") {
      for (const [name, cfg] of Object.entries(extraCfg.mcpServers)) {
        configuredServers.add(name);
        if (cfg && typeof cfg === "object" && cfg.disabled !== true) enabledServerSet.add(name);
      }
    }
  }
  for (const pl of allPlugins) {
    const pluginMcpSources = [
      pl.manifest?.mcpServers,
      readJsonFileSafe(path.join(pl.dir, "mcp.json"))?.mcpServers,
      readJsonFileSafe(path.join(pl.dir, "mcp_config.json"))?.mcpServers,
      readJsonFileSafe(path.join(pl.dir, ".mcp.json"))?.mcpServers,
    ];
    for (const src of pluginMcpSources) {
      if (!src || typeof src !== "object") continue;
      for (const [srvName, cfg] of Object.entries(src)) {
        configuredServers.add(srvName);
        configuredServers.add(`${pl.name}_${srvName}`);
        if (!cfg || typeof cfg !== "object" || cfg.disabled !== true) {
          enabledServerSet.add(srvName);
          enabledServerSet.add(`${pl.name}_${srvName}`);
        }
      }
    }
  }

  const uniqueSchemas = new Map();
  const anyOfSchemaTools = [];
  const staleCacheDirs = [];
  const seenStaleNames = new Set();
  const mcpRoots = new Set();
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    mcpRoots.add(path.join(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR), "mcp"));
  }
  for (const surf of ["antigravity-cli", "antigravity-ide", "antigravity"]) {
    mcpRoots.add(path.join(geminiHome, surf, "mcp"));
  }
  for (const mcpDir of mcpRoots) {
    if (!fs.existsSync(mcpDir)) continue;
    try {
      for (const srv of fs.readdirSync(mcpDir, { withFileTypes: true })) {
        if (!srv.isDirectory()) continue;
        const srvPath = path.join(mcpDir, srv.name);
        if (hasMcpConfig && !configuredServers.has(srv.name)) {
          if (!seenStaleNames.has(srv.name)) {
            seenStaleNames.add(srv.name);
            staleCacheDirs.push({ name: srv.name, path: srvPath });
          }
          continue;
        }
        if (hasMcpConfig && !enabledServerSet.has(srv.name)) continue;
        const files = fs.readdirSync(srvPath).filter((f) => f.endsWith(".json"));
        for (const f of files) {
          const key = `${srv.name}/${f}`;
          if (uniqueSchemas.has(key)) continue;
          let size = 0;
          const fullSchemaPath = path.join(srvPath, f);
          try {
            size = fs.statSync(fullSchemaPath).size;
            if (size > 0 && size <= 512 * 1024) {
              const parsedSchema = readJsonFileSafe(fullSchemaPath);
              if (parsedSchema && hasSchemaUnionKey(parsedSchema)) {
                anyOfSchemaTools.push(key.replace(/\.json$/i, ""));
              }
            }
          } catch {}
          uniqueSchemas.set(key, size);
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }
  const cachedToolSchemas = uniqueSchemas.size;
  let cachedSchemaBytes = 0;
  for (const sz of uniqueSchemas.values()) cachedSchemaBytes += sz;

  if (staleCacheDirs.length > 0) {
    findings.push({
      severity: "WARN",
      code: "mcp-stale-cache-dir",
      target: staleCacheDirs[0].path,
      message: `Found ${staleCacheDirs.length} orphaned MCP schema cache dir(s) not present in mcp_config.json: ${staleCacheDirs.map((d) => d.name).join(", ")}.`,
    });
  }
  if (cachedSchemaBytes >= MCP_SCHEMA_BYTES_WARN) {
    findings.push({
      severity: "WARN",
      code: "mcp-eager-budget-risk",
      target: path.join(configDir, "mcp_config.json"),
      message: `Enabled MCP tool schemas total ${(cachedSchemaBytes / 1024).toFixed(1)} KiB (~${Math.ceil(cachedSchemaBytes / 4).toLocaleString()} tok); large eager schema sets risk silent tool eviction under Antigravity ACP (~53 KiB cap).`,
    });
  }
  if (enabledServers.length >= MCP_SERVERS_WARN || cachedToolSchemas >= MCP_SCHEMAS_WARN) {
    findings.push({
      severity: "WARN",
      code: "mcp-turn1-footprint",
      target: path.join(configDir, "mcp_config.json"),
      message: `${enabledServers.length} enabled MCP server(s) (${cachedToolSchemas} cached tool schemas) inflate Turn-1 baseline; disable unused servers with \`agy mcp disable <name>\`.`,
    });
  }
  if (anyOfSchemaTools.length > 0) {
    const sample = anyOfSchemaTools.slice(0, 5).join(", ");
    const more = anyOfSchemaTools.length > 5 ? ` (+${anyOfSchemaTools.length - 5} more)` : "";
    findings.push({
      severity: "INFO",
      code: "mcp-schema-anyof-oneof",
      target: path.join(configDir, "mcp_config.json"),
      message: `${anyOfSchemaTools.length} enabled MCP tool schema(s) use anyOf/oneOf (${sample}${more}), which can cause schema-coercion issues on Gemini/Antigravity.`,
    });
  }

  // 6. Antigravity App/Hub summary DB health check (crash-loop recovery guard)
  const hubDirs = new Set([path.join(geminiHome, "antigravity")]);
  if (env.ANTIGRAVITY_APP_DATA_DIR) hubDirs.add(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR));
  const badHubFiles = [];
  let firstBadHubTarget = "";
  for (const hubDir of hubDirs) {
    for (const fname of ["agyhub_summaries_proto.pb", "conversation_summaries.db"]) {
      const fpath = path.join(hubDir, fname);
      if (!fs.existsSync(fpath)) continue;
      try {
        const st = fs.statSync(fpath);
        if (st.isFile() && st.size === 0) {
          badHubFiles.push(fname);
          if (!firstBadHubTarget) firstBadHubTarget = fpath;
        }
      } catch {
        badHubFiles.push(fname);
        if (!firstBadHubTarget) firstBadHubTarget = fpath;
      }
    }
  }
  if (badHubFiles.length > 0) {
    findings.push({
      severity: "WARN",
      code: "hub-db-corrupt-or-empty",
      target: firstBadHubTarget,
      message: `Antigravity Hub summary store file(s) are empty/unreadable (${[...new Set(badHubFiles)].join(", ")}); deleting them lets Hub rebuild cleanly if experiencing exit-code-2 crash loops.`,
    });
  }

  let usageSummary = null;
  if (opts.withUsage) {
    try {
      const res = spawnSync("agy", ["usage", "--json"], {
        encoding: "utf8",
        timeout: 12_000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const parsed = JSON.parse(stripBom(res.stdout).trim());
        const groups = parsed?.command?.data?.groups;
        if (Array.isArray(groups)) {
          usageSummary = groups.map((g) => ({
            name: String(g.name || ""),
            buckets: Array.isArray(g.buckets)
              ? g.buckets.map((b) => ({
                  id: String(b.id || ""),
                  window: String(b.window || ""),
                  remainingPct:
                    typeof b.remaining_fraction === "number" ? Math.round(b.remaining_fraction * 100) : null,
                }))
              : [],
          }));
        }
      }
    } catch {
      // agy < 1.5.22 or offline — fail open
    }
  }

  const counts = { ERROR: 0, WARN: 0, INFO: 0 };
  for (const f of findings) {
    counts[f.severity] = (counts[f.severity] || 0) + 1;
  }

  return {
    pluginVersion: PLUGIN_VERSION,
    geminiHome,
    workspace: workspace || null,
    summary: {
      pluginsInstalled: allPlugins.length,
      customAgentFiles: customAgents.length,
      alwaysOnRuleFiles: activeRuleFiles.length,
      alwaysOnRuleBytes: totalRuleBytes,
      estRuleTokens,
      rulesBudgetTokens: RULES_BUDGET_TOKENS,
      enabledMcpServers: enabledServers.length,
      cachedMcpToolSchemas: cachedToolSchemas,
      cachedMcpSchemaBytes: cachedSchemaBytes,
      mcpAnyOfSchemas: anyOfSchemaTools.length,
      staleMcpCacheDirs: staleCacheDirs.length,
      usage: usageSummary,
      counts,
    },
    findings,
  };
}

function formatTextReport(report) {
  const s = report.summary;
  const lines = [
    `AGY Environment Doctor (workflow-hygiene@${report.pluginVersion})`,
    `Plugins: ${s.pluginsInstalled} | Custom agents (4x): ${s.customAgentFiles} | Rules: ~${s.estRuleTokens.toLocaleString()}/${s.rulesBudgetTokens.toLocaleString()} tok (${s.alwaysOnRuleFiles} files) | MCP: ${s.enabledMcpServers} servers (${s.cachedMcpToolSchemas} schemas, ${(s.cachedMcpSchemaBytes / 1024).toFixed(1)} KiB)`,
    `Findings: ${s.counts.ERROR} ERROR, ${s.counts.WARN} WARN, ${s.counts.INFO} INFO`,
  ];
  if (Array.isArray(s.usage) && s.usage.length > 0) {
    const parts = s.usage.map(
      (g) => `${g.name}: ${g.buckets.map((b) => `${b.window}=${b.remainingPct ?? "?"}%`).join(", ")}`,
    );
    lines.push(`Quota (agy usage): ${parts.join(" | ")}`);
  }
  if (report.findings.length === 0) {
    lines.push("Status: OK — no Antigravity configuration or quota footguns detected.");
  } else {
    lines.push("");
    for (const f of report.findings) {
      lines.push(`[${f.severity}] (${f.code}) ${f.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv) {
  const opts = { json: false, strict: false, withUsage: false, workspace: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--with-usage") opts.withUsage = true;
    else if (a === "--workspace") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --workspace");
      opts.workspace = argv[++i];
    } else if (a === "--help" || a === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(
      `Usage: node doctor.mjs [--workspace <dir>] [--json] [--strict] [--with-usage]\n` +
        `Audits Antigravity plugins, 4x custom agents, 20K rules budget, hooks, and MCP Turn-1 footprint.\n`,
    );
    return 0;
  }
  const report = runDoctor({ workspace: opts.workspace || process.cwd(), withUsage: opts.withUsage });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTextReport(report));
  }
  return opts.strict && report.summary.counts.ERROR > 0 ? 1 : 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runCli();
}
