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

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachStdoutEpipeHandler,
  readPluginVersion,
  resolveGeminiConfigDir,
  resolveGeminiHome,
} from "../../../scripts/host-compat.mjs";
import { auditCompoundEngineering } from "./doctor-checks-ce.mjs";
import {
  auditAlwaysOnRules,
  auditCustomAgents,
  auditHooks,
  auditPlugins,
  auditSkills,
  RULE_FILE_MAX_BYTES,
  RULES_BUDGET_TOKENS,
  RULES_WARN_TOKENS,
  SKILLS_WARN_ACTIVE,
  SKILLS_WARN_CHARS,
} from "./doctor-checks-core.mjs";
import { auditHcTerminalsAndBackend } from "./doctor-checks-hc.mjs";
import { auditWorkerProcesses, WORKER_RSS_WARN_MIB_DEFAULT, WORKER_UPTIME_INFO_HOURS } from "./doctor-checks-procs.mjs";
import {
  auditCustomizationBudgetRisk,
  auditDecisionConfig,
  auditHostSignals,
  auditHubDb,
  auditMcpFootprint,
  auditRepowiseIntegration,
  BG_TASK_LOG_BLOAT_BYTES,
  collectUsageSummary,
  HUB_DB_BLOAT_BYTES,
  MCP_SCHEMA_BYTES_WARN,
  MCP_SCHEMAS_WARN,
  MCP_SERVERS_WARN,
  MCP_TOOL_NAME_MAX_CHARS,
} from "./doctor-checks-runtime.mjs";

export {
  BG_TASK_LOG_BLOAT_BYTES,
  HUB_DB_BLOAT_BYTES,
  MCP_SCHEMA_BYTES_WARN,
  MCP_SCHEMAS_WARN,
  MCP_SERVERS_WARN,
  MCP_TOOL_NAME_MAX_CHARS,
  RULE_FILE_MAX_BYTES,
  RULES_BUDGET_TOKENS,
  RULES_WARN_TOKENS,
  SKILLS_WARN_ACTIVE,
  SKILLS_WARN_CHARS,
  WORKER_RSS_WARN_MIB_DEFAULT,
  WORKER_UPTIME_INFO_HOURS,
};

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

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
  const ctx = {
    env,
    homeDir,
    geminiHome,
    configDir,
    workspace,
    platform: opts.platform ?? process.platform,
    opts,
  };

  const findings = [];
  const { allPlugins, pluginsByName } = auditPlugins(ctx, findings);
  const customAgents = auditCustomAgents(ctx, allPlugins, findings);
  const rules = auditAlwaysOnRules(ctx, allPlugins, findings);
  const { skillState, duplicateSkills } = auditSkills(ctx, allPlugins, findings);
  auditHooks(ctx, allPlugins, pluginsByName, findings);
  const mcp = auditMcpFootprint(ctx, allPlugins, findings);
  auditCustomizationBudgetRisk(ctx, skillState, mcp, findings);
  auditHubDb(ctx, findings);
  auditHostSignals(ctx, findings);
  auditRepowiseIntegration(ctx, findings);
  auditCompoundEngineering(ctx, findings);
  auditDecisionConfig(ctx, findings);
  const hcAudit = auditHcTerminalsAndBackend(ctx, findings);
  const workerProcesses = auditWorkerProcesses(ctx, findings);
  const usageSummary = collectUsageSummary(Boolean(opts.withUsage));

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
      alwaysOnRuleFiles: rules.activeRuleFiles.length,
      alwaysOnRuleBytes: rules.totalRuleBytes,
      estRuleTokens: rules.estRuleTokens,
      rulesBudgetTokens: RULES_BUDGET_TOKENS,
      enabledMcpServers: mcp.enabledMcpServers,
      disabledMcpServers: mcp.disabledMcpServers,
      activeSkills: skillState.activeCount,
      duplicateSkills: duplicateSkills.length,
      cachedMcpToolSchemas: mcp.cachedMcpToolSchemas,
      cachedMcpSchemaBytes: mcp.cachedMcpSchemaBytes,
      mcpAnyOfSchemas: mcp.mcpAnyOfSchemas,
      staleMcpCacheDirs: mcp.staleMcpCacheDirs,
      terminalBackend: hcAudit.terminalBackend,
      hcTerminals: hcAudit.hcTerminals,
      workerProcesses,
      usage: usageSummary,
      counts,
    },
    findings,
  };
}

function formatHcNote(hc) {
  return hc?.live > 0 ? ` | hc live: ${hc.live} (labeled: ${hc.labeled}, stale: ${hc.stale}, drift: ${hc.drift})` : "";
}

function formatTerminalBackendLine(s) {
  return s.terminalBackend ? `Terminal backend: ${s.terminalBackend}${formatHcNote(s.hcTerminals)}` : "";
}

function formatRssMiB(rssMiB) {
  return rssMiB >= 1024 ? `${(rssMiB / 1024).toFixed(2)} GiB` : `${rssMiB} MiB`;
}

function formatWorkerProcessesLine(wp) {
  if (!wp || wp.count <= 0) return "";
  const warnNote = wp.highRssCount > 0 ? ` (${wp.highRssCount} >= ${(wp.warnThresholdMiB / 1024).toFixed(1)} GiB)` : "";
  return `Workers (agy): ${wp.count} proc(s), max RSS ${formatRssMiB(wp.maxRssMiB)}${warnNote}`;
}

function formatUsageGroup(g) {
  return `${g.name}: ${g.buckets.map((b) => `${b.window}=${b.remainingPct ?? "?"}%`).join(", ")}`;
}

function formatUsageLine(usage) {
  return Array.isArray(usage) && usage.length > 0
    ? `Quota (agy usage): ${usage.map(formatUsageGroup).join(" | ")}`
    : "";
}

function appendFindingLines(lines, findings) {
  if (findings.length === 0) {
    lines.push("Status: OK — no Antigravity configuration or quota footguns detected.");
    return;
  }
  lines.push("", ...findings.map((f) => `[${f.severity}] (${f.code}) ${f.message}`));
}

function buildSummaryHeaderLines(report) {
  const s = report.summary;
  const extras = [
    formatTerminalBackendLine(s),
    formatWorkerProcessesLine(s.workerProcesses),
    formatUsageLine(s.usage),
  ].filter(Boolean);
  return [
    `AGY Environment Doctor (workflow-hygiene@${report.pluginVersion})`,
    `Plugins: ${s.pluginsInstalled} | Custom agents (4x): ${s.customAgentFiles} | Rules: ~${s.estRuleTokens.toLocaleString()}/${s.rulesBudgetTokens.toLocaleString()} tok (${s.alwaysOnRuleFiles} files) | MCP: ${s.enabledMcpServers} servers (${s.cachedMcpToolSchemas} schemas, ${(s.cachedMcpSchemaBytes / 1024).toFixed(1)} KiB)`,
    `Findings: ${s.counts.ERROR} ERROR, ${s.counts.WARN} WARN, ${s.counts.INFO} INFO`,
    ...extras,
  ];
}

function formatTextReport(report) {
  const lines = buildSummaryHeaderLines(report);
  appendFindingLines(lines, report.findings);
  return `${lines.join("\n")}\n`;
}

const BOOL_FLAGS = {
  "--json": "json",
  "--strict": "strict",
  "--with-usage": "withUsage",
  "--help": "help",
  "-h": "help",
};

function parseEqualsWorkspaceArg(a) {
  if (!a.startsWith("--workspace=") && !a.startsWith("--cwd=")) return null;
  const eq = a.indexOf("=");
  const val = a.slice(eq + 1).trim();
  if (!val) throw new Error(`Missing value for ${a.slice(0, eq)}`);
  return val;
}

export function parseArgs(argv) {
  const opts = { json: false, strict: false, withUsage: false, workspace: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (BOOL_FLAGS[a]) {
      opts[BOOL_FLAGS[a]] = true;
      continue;
    }
    if (a === "--workspace" || a === "--cwd") {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      opts.workspace = argv[++i];
      continue;
    }
    const eqVal = parseEqualsWorkspaceArg(a);
    if (eqVal !== null) {
      opts.workspace = eqVal;
      continue;
    }
    if (!a.startsWith("-") && !opts.workspace) {
      opts.workspace = a;
      continue;
    }
    throw new Error(`Unknown argument: ${a}`);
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
      `Usage: node doctor.mjs [workspace-dir] [--workspace <dir> | --cwd <dir>] [--json] [--strict] [--with-usage]\n` +
        `Audits Antigravity plugins, custom agents, 20K rules budget, 1.6.4 skill/MCP eviction risk, hooks, and MCP Turn-1 footprint.\n`,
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
