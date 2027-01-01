/**
 * Read-only `herdr-core` (`hc`) registry-vs-runtime drift, cross-platform
 * session freshness (`agy.ver`, `agy.hooks`, `agy.plugins`), and terminal
 * backend visibility checks for `/agy-doctor`.
 *
 * Strictly local and read-only: never mutates `agent-mail.json`, never restarts
 * terminals, and never emits `agy.conv` or conversation IDs in any report.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  computeHooksDigest,
  computePluginsDigest,
  resolveInstalledAgyVersion,
} from "../../../scripts/hc-self-labels.mjs";
import { readJsonFileSafe, stripBom } from "../../../scripts/host-compat.mjs";

const HC_QUERY_TIMEOUT_MS = 1_500;
const RESUME_VALUE_FLAGS = new Set(["--conversation", "--resume", "-r"]);
const CONTINUE_FLAGS = new Set(["-c", "--continue"]);

export function resolveDoctorTerminalBackend(env = process.env) {
  const hasHerdrPane = env?.HERDR_ENV === "1" && Boolean(String(env?.HERDR_PANE_ID || "").trim());
  if (hasHerdrPane) return "herdr";
  if (String(env?.HC_TERMINAL_ID || "").trim()) return "hc";
  return "unmanaged";
}

function isInlineConversationFlag(token) {
  return token.startsWith("--conversation=") || token.startsWith("--resume=");
}

function redactInlineFlag(token) {
  if (token.startsWith("--conversation=")) return "--conversation=<redacted>";
  return token.startsWith("--resume=") ? "--resume=<redacted>" : token;
}

export function redactResumeArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  let redactNext = false;
  for (const raw of argv) {
    const token = String(raw ?? "");
    if (redactNext) {
      out.push("<redacted>");
      redactNext = false;
    } else if (RESUME_VALUE_FLAGS.has(token)) {
      out.push(token);
      redactNext = true;
    } else {
      out.push(redactInlineFlag(token));
    }
  }
  return out;
}

function isConversationResumeToken(token) {
  return RESUME_VALUE_FLAGS.has(token) || isInlineConversationFlag(token);
}

export function classifyLiveResumeMode(argv) {
  if (!Array.isArray(argv)) return "fresh";
  const tokens = argv.map((raw) => String(raw ?? ""));
  if (tokens.some(isConversationResumeToken)) return "conversation";
  return tokens.some((tok) => CONTINUE_FLAGS.has(tok)) ? "continue" : "fresh";
}

function spawnHcWithFallback(execSpawn, args, env) {
  const primary = env?.HC_BIN_PATH || "herdr-core";
  const opts = { encoding: "utf8", timeout: HC_QUERY_TIMEOUT_MS, env, shell: false, windowsHide: true };
  const res = execSpawn(primary, args, opts);
  if (!env?.HC_BIN_PATH && res?.error?.code === "ENOENT") {
    return execSpawn("hc", args, opts);
  }
  return res;
}

function runHcJson(args, env, spawnFn) {
  const execSpawn = typeof spawnFn === "function" ? spawnFn : spawnSync;
  try {
    const res = spawnHcWithFallback(execSpawn, args, env);
    if (res?.status !== 0) return null;
    return JSON.parse(stripBom(res.stdout || "{}"));
  } catch {
    return null;
  }
}

function isLiveTerminal(term) {
  if (!term || typeof term !== "object") return false;
  return !term.state || String(term.state).toLowerCase() === "live";
}

function hasDetailedFields(row) {
  return Array.isArray(row.argv) && Boolean(row.labels) && typeof row.labels === "object";
}

function enrichHcTerminal(row, env, spawnFn) {
  if (hasDetailedFields(row)) return row;
  const ref = row.address || row.name;
  if (!ref) return row;
  const detail = runHcJson(["get", String(ref), "--json"], env, spawnFn);
  return detail && typeof detail === "object" ? { ...row, ...detail } : row;
}

function extractTerminalArray(listed) {
  if (Array.isArray(listed)) return listed;
  return Array.isArray(listed?.terminals) ? listed.terminals : [];
}

function queryLiveHcTerminals(ctx) {
  if (Array.isArray(ctx.opts?.hcTerminals)) return ctx.opts.hcTerminals.filter(isLiveTerminal);
  const spawnFn = ctx.opts?.spawnHc ?? ctx.opts?.spawnFn;
  if (!spawnFn && ctx.opts?.skipHcProbe === true) return [];
  const rawList = extractTerminalArray(runHcJson(["ls", "--json"], ctx.env, spawnFn));
  return rawList.filter(isLiveTerminal).map((row) => enrichHcTerminal(row, ctx.env, spawnFn));
}

function normalizePathKey(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function pickFirstString(...vals) {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function normalizeRegistryEntry(ws, keyPath = "") {
  if (!ws || typeof ws !== "object") return null;
  if (ws.surface !== "cli-hc") return null;
  return {
    ...ws,
    projectKey: pickFirstString(ws.projectKey, keyPath),
    agentName: pickFirstString(ws.agentName, ws.agent),
    tier: pickFirstString(ws.tier, ws.bootTier),
    factory: pickFirstString(ws.factory, ws.factoryId),
    herdrSpace: pickFirstString(ws.herdrSpace, ws.hcSpace, ws.space),
    herdrTab: pickFirstString(ws.herdrTab, ws.hcTab, ws.tab),
  };
}

function loadCliHcRegistry(configDir) {
  const cfg = readJsonFileSafe(path.join(configDir, "agent-mail.json"));
  const workspaces = cfg && typeof cfg === "object" ? cfg.workspaces : null;
  if (!workspaces || typeof workspaces !== "object") return [];
  if (Array.isArray(workspaces)) {
    return workspaces.map((ws) => normalizeRegistryEntry(ws)).filter(Boolean);
  }
  return Object.entries(workspaces)
    .map(([keyPath, ws]) => normalizeRegistryEntry(ws, keyPath))
    .filter(Boolean);
}

function getLabelsObj(term) {
  return term?.labels && typeof term.labels === "object" ? term.labels : {};
}

function matchesByTerminalName(ws, term) {
  if (!ws.hcTerminalName) return false;
  return term.name === ws.hcTerminalName || term.address === ws.hcTerminalName;
}

function matchesByCwd(ws, term) {
  if (!ws.projectKey || !term.cwd) return false;
  return normalizePathKey(term.cwd) === normalizePathKey(ws.projectKey);
}

function matchesRegistryEntry(ws, term) {
  if (matchesByTerminalName(ws, term)) return true;
  const labels = getLabelsObj(term);
  if (ws.agentName && labels.agent === ws.agentName) return true;
  return matchesByCwd(ws, term);
}

function formatTerminalRef(term) {
  const addr = term.address || "unknown";
  return term.name && term.name !== addr ? `${addr} (${term.name})` : addr;
}

function isResumeModeDrift(desiredMode, liveMode) {
  if (desiredMode === "fresh") return liveMode !== "fresh";
  if (desiredMode === "continue" || desiredMode === "conversation") return liveMode === "fresh";
  return false;
}

function auditResumeDrift(ws, term, findings) {
  if (!Array.isArray(term.argv) || term.argv.length === 0) return false;
  const desiredMode = String(ws.bootResumeMode || "auto")
    .trim()
    .toLowerCase();
  const liveMode = classifyLiveResumeMode(term.argv);
  if (!isResumeModeDrift(desiredMode, liveMode)) return false;

  const redacted = redactResumeArgv(term.argv).join(" ");
  findings.push({
    severity: "WARN",
    code: "hc-registry-resume-drift",
    target: formatTerminalRef(term),
    message: `hc terminal ${formatTerminalRef(term)} runs \`${redacted}\` (live=${liveMode}), drifting from agent-mail.json bootResumeMode="${desiredMode}".`,
  });
  return true;
}

function addNonEmptyLabel(map, key, rawVal) {
  if (key === "agy.conv" || key in map) return;
  if (typeof rawVal === "string" && rawVal.trim()) map[key] = rawVal.trim();
}

function buildExpectedMetadataLabels(ws) {
  const expected = {};
  if (ws.hcLabels && typeof ws.hcLabels === "object") {
    for (const [k, v] of Object.entries(ws.hcLabels)) addNonEmptyLabel(expected, k, v);
  }
  addNonEmptyLabel(expected, "agent", ws.agentName);
  addNonEmptyLabel(expected, "tier", ws.tier);
  addNonEmptyLabel(expected, "factory", ws.factory);
  addNonEmptyLabel(expected, "herdr.space", ws.herdrSpace);
  addNonEmptyLabel(expected, "herdr.tab", ws.herdrTab);
  return expected;
}

function isKeepDrift(ws, term) {
  if (typeof ws.hcKeep !== "boolean") return false;
  return typeof term.keep === "boolean" && term.keep !== ws.hcKeep;
}

function collectDeclaredMetadataMismatches(ws, term) {
  const mismatches = [];
  if (isKeepDrift(ws, term)) mismatches.push(`keep=${term.keep} (expected ${ws.hcKeep})`);
  const actualLabels = getLabelsObj(term);
  for (const [k, expectedVal] of Object.entries(buildExpectedMetadataLabels(ws))) {
    if (actualLabels[k] !== expectedVal) {
      mismatches.push(`label ${k}=${actualLabels[k] ?? "<missing>"} (expected ${expectedVal})`);
    }
  }
  return mismatches;
}

function auditMetadataDrift(ws, term, findings) {
  const mismatches = collectDeclaredMetadataMismatches(ws, term);
  if (mismatches.length === 0) return false;
  findings.push({
    severity: "WARN",
    code: "hc-registry-metadata-drift",
    target: formatTerminalRef(term),
    message: `hc terminal ${formatTerminalRef(term)} metadata drifts from agent-mail.json: ${mismatches.join("; ")}.`,
  });
  return true;
}

function hasMismatchedLabel(actual, expected) {
  if (!actual || !expected) return false;
  return actual !== expected;
}

function checkSingleFreshnessLabel(spec, findings) {
  if (!hasMismatchedLabel(spec.actual, spec.expected)) return false;
  findings.push({
    severity: "WARN",
    code: spec.code,
    target: spec.ref,
    message: spec.message,
  });
  return true;
}

function buildFreshnessSpecs(ref, labels, disk) {
  return [
    {
      code: "hc-session-stale-agy-version",
      ref,
      actual: labels["agy.ver"],
      expected: disk.agyVersion,
      message: `hc terminal ${ref} started on agy ${labels["agy.ver"]}, but disk has agy ${disk.agyVersion}; recycle to pick up the updated binary.`,
    },
    {
      code: "hc-session-stale-hooks",
      ref,
      actual: labels["agy.hooks"],
      expected: disk.hooksDigest,
      message: `hc terminal ${ref} loaded hooks digest ${labels["agy.hooks"]}, but disk hooks digest is ${disk.hooksDigest}; recycle to load updated hooks.`,
    },
    {
      code: "hc-session-stale-plugins",
      ref,
      actual: labels["agy.plugins"],
      expected: disk.pluginsDigest,
      message: `hc terminal ${ref} loaded plugins digest ${labels["agy.plugins"]}, but disk plugins digest is ${disk.pluginsDigest}; recycle to load updated plugins.`,
    },
  ];
}

function hasAnyFreshnessLabel(labels) {
  return Boolean(labels["agy.ver"] || labels["agy.hooks"] || labels["agy.plugins"]);
}

function auditTerminalFreshness(term, disk, findings) {
  const labels = getLabelsObj(term);
  if (!hasAnyFreshnessLabel(labels)) return { labeled: false, stale: false };

  const checks = buildFreshnessSpecs(formatTerminalRef(term), labels, disk);
  let stale = false;
  for (const spec of checks) {
    if (checkSingleFreshnessLabel(spec, findings)) stale = true;
  }
  return { labeled: true, stale };
}

function auditBackendStatus(terminalBackend, findings) {
  if (terminalBackend === "herdr") {
    findings.push({
      severity: "WARN",
      code: "terminal-backend-herdr-deprecated",
      target: "terminal-backend",
      message:
        "Legacy herdr 0.9.5 (HERDR_ENV=1) is deprecated and will be removed in the next major release. Migrate to herdr-core (HC_TERMINAL_ID / cli-hc), or pin workflow-hygiene 2.26.x and agy-agent-mail 1.10.x.",
    });
    return;
  }
  if (terminalBackend === "unmanaged") {
    findings.push({
      severity: "INFO",
      code: "terminal-backend-unmanaged",
      target: "terminal-backend",
      message:
        "Terminal backend is unmanaged (neither HC_TERMINAL_ID nor HERDR_ENV=1 is set); automatic Stop compact dispatch is disabled rather than falling back to legacy herdr.",
    });
  }
}

function resolveDiskAgyVersion(ctx, liveTerminals) {
  if (typeof ctx.opts?.installedAgyVersion === "string") return ctx.opts.installedAgyVersion;
  if (!liveTerminals.some((t) => Boolean(t?.labels?.["agy.ver"]))) return "";
  return resolveInstalledAgyVersion({
    env: ctx.env,
    spawnFn: ctx.opts?.spawnAgy ?? ctx.opts?.spawnFn,
  });
}

function resolveDiskSnapshot(ctx, liveTerminals) {
  return {
    agyVersion: resolveDiskAgyVersion(ctx, liveTerminals),
    hooksDigest: computeHooksDigest({ env: ctx.env, homeDir: ctx.homeDir }),
    pluginsDigest: computePluginsDigest({ env: ctx.env, homeDir: ctx.homeDir }),
  };
}

function tallyFreshness(liveTerminals, disk, findings) {
  let labeled = 0;
  let stale = 0;
  for (const term of liveTerminals) {
    const res = auditTerminalFreshness(term, disk, findings);
    if (res.labeled) labeled += 1;
    if (res.stale) stale += 1;
  }
  return { labeled, stale };
}

function tallyRegistryDrift(registryEntries, liveTerminals, findings) {
  let drift = 0;
  for (const ws of registryEntries) {
    const matched = liveTerminals.find((t) => matchesRegistryEntry(ws, t));
    if (!matched) continue;
    const hasResume = auditResumeDrift(ws, matched, findings);
    const hasMeta = auditMetadataDrift(ws, matched, findings);
    if (hasResume || hasMeta) drift += 1;
  }
  return drift;
}

export function auditHcTerminalsAndBackend(ctx, findings) {
  const terminalBackend = resolveDoctorTerminalBackend(ctx.env);
  auditBackendStatus(terminalBackend, findings);

  const liveTerminals = queryLiveHcTerminals(ctx);
  if (liveTerminals.length === 0) {
    return { terminalBackend, hcTerminals: { live: 0, labeled: 0, stale: 0, drift: 0 } };
  }

  const disk = resolveDiskSnapshot(ctx, liveTerminals);
  const { labeled, stale } = tallyFreshness(liveTerminals, disk, findings);
  const drift = tallyRegistryDrift(loadCliHcRegistry(ctx.configDir), liveTerminals, findings);
  return { terminalBackend, hcTerminals: { live: liveTerminals.length, labeled, stale, drift } };
}
