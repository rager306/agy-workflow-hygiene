#!/usr/bin/env node
/**
 * Cross-platform Antigravity transcript.jsonl auditor for token, latency,
 * and 4x custom-agent quota hygiene (R1-R8).
 *
 * Automatically scans Antigravity CLI, IDE, and Desktop 2.0 brain directories
 * across Ubuntu/Linux, Windows, and Ubuntu WSL.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverBrainDirs,
  discoverBuiltinSkillDirs,
  EDIT_TOOLS,
  isSubagentTranscript,
  readJsonFileSafe,
  readPluginVersion,
  resolveGeminiConfigDir,
  resolveGeminiHome,
  stripBom,
  VERIFY_CMD_RE,
} from "../../../scripts/host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

const BUILTIN_SUBAGENTS = new Set(["self", "research", "image-generator", "browser"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SPILL_OUTPUT_PATH_RE = /[/\\]\.system_generated[/\\]steps[/\\]\d+[/\\]output\.txt$/i;
const TASK_LOG_PATH_RE = /[/\\]\.system_generated[/\\]tasks[/\\][^/\\]+\.log$/i;
const HIGH_CONTEXT_IMAGE_THRESHOLD = 150_000;
const CACHE_DROP_MIN_PREV = 25_000;
const CACHE_DROP_MIN_UNCACHED = 25_000;
const IDLE_WAKEUP_MIN_SEC = 1_500;
const COMPACT_PREMATURE_SEC = 300;
const COMPACT_DORMANT_SEC = 86_400;
const COMPACT_LOW_SAVING_RATIO = 0.5;
const DEFAULT_DAYS_SESSION_CAP = 5_000;
const COMPRESSED_HEADER_RE =
  /^\[Compressed by workflow-hygiene@[^:]+:\s*([\d,]+)\s+chars\s*\/\s*[\d,]+\s+lines\s*->\s*([\d,]+)\s+chars\b/m;
const OVERSIZED_STEP_BYTES = 10_240;
const LOOP_WARN_THRESHOLD = 3;
const LOOP_CRITICAL_THRESHOLD = 6;
const CHARS_PER_TOKEN = 3.8;
const BILLABLE_CACHE_WEIGHT = 0.1;
const BILLABLE_OUT_WEIGHT = 5;

function stableJson(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => stableJson(v)).join(",")}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(",")}}`;
}

function summarizeToolLabel(name, args) {
  if (name === "run_command") return `run_command:${classifyCmd(args.CommandLine || "")}`;
  if (name === "call_mcp_tool") return `mcp:${args.ServerName || "?"}/${args.ToolName || "?"}`;
  if (name === "read_file" || name === "view_file") {
    const p = String(args.Path || args.AbsolutePath || "");
    return p ? `${name}:${path.basename(p)}` : name;
  }
  return name || "unknown";
}

function unwrapArg(val) {
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function parseArgsObj(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapArg(v);
  }
  return out;
}

function stripCommandWrappers(raw) {
  let s = String(raw || "").trim();
  const patterns = [
    /^set\s+-[a-zA-Z0-9+-]+(?:\s+-o\s+\S+|\s+pipefail)*\s*(?:&&|;|\r?\n)+\s*/,
    /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;|\r?\n)+\s*/,
    /^Set-Location\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;|\r?\n)+\s*/i,
    /^env\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/,
    /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/,
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const re of patterns) {
      const next = s.replace(re, "").trimStart();
      if (next !== s) {
        s = next;
        changed = true;
      }
    }
  }
  return s;
}

export function isChainedShellCmd(cmd) {
  const s = String(cmd || "").trim();
  if (s.includes("\n")) return true;
  const unquoted = s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  return unquoted.includes("&&") || unquoted.includes("||") || unquoted.includes(";") || unquoted.includes("|");
}

const MUTATING_SHELL_RE =
  /\b(?:(?:biome|prettier|eslint|ruff)\b[^\r\n;&|]*(?:--write|--fix)|cargo\s+fmt\b(?![^\r\n;&|]*--check)|git\s+(?:checkout|switch|reset|pull|merge|rebase|stash|apply|cherry-pick|restore|clean|rm|mv)\b|(?:sed|perl)\s+-i\b|(?:mv|cp|rm|touch|mkdir|tee|patch|chmod|chown)\s|(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|remove|update)\b|pip3?\s+install\b)/i;

export function isPotentiallyMutatingShellCmd(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw) return false;
  const unquoted = raw.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  if (MUTATING_SHELL_RE.test(unquoted)) return true;
  const withoutSafeRedir = unquoted.replace(/\d*>&\d+|\d*>>?\s*\/dev\/null\b/g, "");
  return /(?:^|[^<])>>?/.test(withoutSafeRedir);
}

function normalizeReadPath(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/\\/g, "/");
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
}

function normalizeVerifyCmd(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ");
}

export function classifyCmd(cmd) {
  const c = stripCommandWrappers(cmd);
  if (c.includes("codex exec") || c.includes("codex review")) return "codex";
  if (c.includes("gh run watch")) return "gh_run_watch";
  if (c.includes("gh run ") || c.includes("gh pr ")) return "gh_other";
  if (c.includes("gitnexus")) return "gitnexus";
  if (c.includes("just gate")) return "just_gate";
  if (c.includes("cargo deny")) return "cargo_deny";
  if (c.includes("cargo clippy")) return "cargo_clippy";
  if (c.includes("cargo check")) return "cargo_check";
  if (c.includes("cargo test") || c.includes("cargo nextest")) return "cargo_test";
  if (/\b(?:pnpm\s+test|npm\s+test|node\s+--test|pytest)\b/i.test(c)) return "test_runner";
  if (/^git\s+grep\b/i.test(c)) return "grep_rg";
  if (/^git\s+/i.test(c)) return "git";
  if (/\b(?:python3?\s+(?:-c\b|-(?:\s|$))|node\s+-e\b)/i.test(c)) return "inline_script";
  if (/\b(preflight|governor|harness)\b/i.test(c)) return "harness_reports";
  if (/\b(rg|grep|Select-String)\b/i.test(c)) return "grep_rg";
  if (/^(ls|dir|Get-ChildItem)\b/i.test(c)) return "ls";
  return "other";
}

function parseSkillFrontmatter(text, fallbackName) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(stripBom(text));
  if (!fmMatch) {
    return { name: fallbackName, description: "", disableModelInvocation: false };
  }
  const fm = fmMatch[1];
  const nm = /^name:\s*(.+)$/m.exec(fm);
  const name =
    nm?.[1]
      ?.trim()
      .replace(/^["']|["']$/g, "")
      .trim() || fallbackName;
  const disableModelInvocation = /^disable-model-invocation:\s*["']?true["']?\s*$/im.test(fm);

  let description = "";
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const dm = /^description:\s*(.*)$/.exec(lines[i]);
    if (!dm) continue;
    const val = dm[1].trim();
    if (val === "" || /^[>|](?:[+-]|\d)*$/.test(val)) {
      const parts = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s+/.test(lines[j]) || lines[j].trim() === "") {
          const trimmed = lines[j].trim();
          if (trimmed) parts.push(trimmed);
        } else {
          break;
        }
      }
      description = parts.join(" ").trim();
    } else {
      description = val.replace(/^["']|["']$/g, "").trim();
    }
    break;
  }

  return { name, description, disableModelInvocation };
}

function scanSkillDir(dir, sourceLabel, group, state) {
  if (!fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const sm = path.join(dir, entry.name, "SKILL.md");
    try {
      if (!fs.statSync(sm).isFile()) continue;
    } catch {
      continue;
    }
    let resolved = sm;
    try {
      resolved = fs.realpathSync(sm);
    } catch {
      // keep raw path if realpath fails
    }
    if (state.seenPaths.has(resolved)) continue;
    state.seenPaths.add(resolved);

    let parsed = { name: entry.name, description: "", disableModelInvocation: false };
    try {
      parsed = parseSkillFrontmatter(fs.readFileSync(sm, "utf8"), entry.name);
    } catch {
      // fall back to directory name
    }

    if (group !== "builtin") {
      const list = state.byName.get(parsed.name) || [];
      if (!list.includes(sourceLabel)) list.push(sourceLabel);
      state.byName.set(parsed.name, list);
    }

    if (parsed.disableModelInvocation) {
      state.manualOnlyCount += 1;
      continue;
    }

    const promptChars = `- ${parsed.name} (${sm}): ${parsed.description}`.length;
    state.activeCount += 1;
    state.totalPromptChars += promptChars;
    state.bySource[group] = (state.bySource[group] || 0) + 1;
    if (group === "user") {
      state.activeUserSkills.push({ name: parsed.name, dirName: entry.name, promptChars });
    }
  }
}

function isPluginDisabled(pluginDir, pluginName, pluginsConfig) {
  const cfgEntry = pluginsConfig?.[pluginName];
  if (cfgEntry && typeof cfgEntry === "object" && typeof cfgEntry.enabled === "boolean") {
    return !cfgEntry.enabled;
  }
  const manifest = readJsonFileSafe(path.join(pluginDir, "plugin.json"));
  const manifestEntry = manifest?.name ? pluginsConfig?.[manifest.name] : null;
  if (manifestEntry && typeof manifestEntry === "object" && typeof manifestEntry.enabled === "boolean") {
    return !manifestEntry.enabled;
  }
  return manifest?.disabled === true;
}

export function scanSkillInventory(opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? (opts.homeDir ? {} : process.env);
  const includeBuiltin = opts.includeBuiltin ?? true;
  const state = {
    seenPaths: new Set(),
    byName: new Map(),
    activeCount: 0,
    manualOnlyCount: 0,
    totalPromptChars: 0,
    bySource: { user: 0, plugins: 0, builtin: 0 },
    activeUserSkills: [],
  };

  const geminiHome = resolveGeminiHome({ env, homeDir });
  const geminiConfig = resolveGeminiConfigDir({ env, homeDir });

  scanSkillDir(path.join(homeDir, ".agents", "skills"), "~/.agents/skills", "user", state);
  scanSkillDir(path.join(geminiConfig, "skills"), "~/.gemini/config/skills", "user", state);
  scanSkillDir(path.join(geminiHome, "skills"), "~/.gemini/skills", "user", state);

  const globalCfg = readJsonFileSafe(path.join(geminiConfig, "config.json"));
  const pluginsConfig =
    globalCfg?.plugins && typeof globalCfg.plugins === "object" && !Array.isArray(globalCfg.plugins)
      ? globalCfg.plugins
      : null;

  const pluginsRoot = path.join(geminiConfig, "plugins");
  if (fs.existsSync(pluginsRoot)) {
    try {
      for (const p of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
        if (!p.isDirectory() && !p.isSymbolicLink()) continue;
        const pluginDir = path.join(pluginsRoot, p.name);
        if (isPluginDisabled(pluginDir, p.name, pluginsConfig)) continue;
        scanSkillDir(path.join(pluginDir, "skills"), `plugin:${p.name}`, "plugins", state);
      }
    } catch {
      // ignore unreadable plugin dir
    }
  }

  if (includeBuiltin) {
    for (const builtinDir of discoverBuiltinSkillDirs({ env, homeDir })) {
      scanSkillDir(builtinDir, "builtin", "builtin", state);
    }
  }

  const duplicates = [...state.byName.entries()]
    .filter(([, sources]) => sources.length > 1)
    .map(([name, sources]) => ({ name, sources }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return {
    activeCount: state.activeCount,
    manualOnlyCount: state.manualOnlyCount,
    totalPromptChars: state.totalPromptChars,
    estTokens: Math.round(state.totalPromptChars / CHARS_PER_TOKEN),
    bySource: state.bySource,
    activeUserSkills: state.activeUserSkills,
    duplicates,
  };
}

export function findDuplicateSkills(opts = {}) {
  return scanSkillInventory({ ...opts, includeBuiltin: false }).duplicates;
}

export function scanGuardrailsAudit(opts = {}) {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const days = typeof opts.days === "number" && Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 0;
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : 0;

  const surfaces = [
    ["cli", path.join(geminiHome, "antigravity-cli", "plugin_data", "agy-guardrails")],
    ["app", path.join(geminiHome, "antigravity", "plugin_data", "agy-guardrails")],
    ["ide", path.join(geminiHome, "antigravity-ide", "plugin_data", "agy-guardrails")],
  ];

  let totalEvents = 0;
  const byDecision = {};
  const byWouldDecision = {};
  const byRule = {};
  const byDecisionGate = {};
  const activeSurfaces = {};

  for (const [surf, dir] of surfaces) {
    const lastSeen = readJsonFileSafe(path.join(dir, "last-seen.json"));
    if (lastSeen && typeof lastSeen === "object") {
      activeSurfaces[surf] = {
        mode: lastSeen.mode || "unknown",
        version: lastSeen.v || "unknown",
        ts: lastSeen.ts || "",
      };
    }
    const auditPath = path.join(dir, "audit.jsonl");
    if (!fs.existsSync(auditPath)) continue;
    let raw = "";
    try {
      raw = stripBom(fs.readFileSync(auditPath, "utf8"));
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== "object") continue;
      if (cutoffMs > 0) {
        const t = Date.parse(String(ev.ts || ""));
        if (!Number.isFinite(t) || t < cutoffMs) continue;
      }
      totalEvents += 1;
      const dec = String(ev.decision || "unknown");
      const would = String(ev.wouldDecision || dec);
      const rule = String(ev.ruleId || "unknown");
      byDecision[dec] = (byDecision[dec] || 0) + 1;
      byWouldDecision[would] = (byWouldDecision[would] || 0) + 1;
      byRule[rule] = (byRule[rule] || 0) + 1;
      if (ev.decisionGate && typeof ev.decisionGate === "object" && typeof ev.decisionGate.status === "string") {
        const gs = ev.decisionGate.status.trim();
        if (gs) byDecisionGate[gs] = (byDecisionGate[gs] || 0) + 1;
      }
    }
  }

  if (totalEvents === 0 && Object.keys(activeSurfaces).length === 0) return null;
  return { totalEvents, activeSurfaces, byDecision, byWouldDecision, byRule, byDecisionGate };
}

export function scanMcpConfig(opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? (opts.homeDir ? {} : process.env);
  const mcpConfigPath = opts.mcpConfigPath ?? null;
  const cfgPath = mcpConfigPath || path.join(resolveGeminiConfigDir({ env, homeDir }), "mcp_config.json");
  const parsed = readJsonFileSafe(cfgPath);
  const servers = parsed?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
  const enabled = [];
  const disabled = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg && typeof cfg === "object" && cfg.disabled === true) {
      disabled.push(name);
    } else {
      enabled.push(name);
    }
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  enabled.sort(cmp);
  disabled.sort(cmp);
  return { enabled, disabled };
}

function inc(map, key, by = 1) {
  map.set(key, (map.get(key) || 0) + by);
}

function topEntries(map, limit) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

function scanRootsForTranscripts(roots, { minMtimeMs, rootOnly }) {
  const found = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tpath = path.join(root.dir, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(tpath);
        if (st.isFile()) {
          if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
          if (rootOnly && isSubagentTranscript(tpath)) continue;
          found.push({ surface: root.surface, path: tpath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // skip
      }
    }
  }
  return found;
}

export function findTranscriptsWithMeta({
  brainDir = null,
  surface = "all",
  sessions = 10,
  days = null,
  conversation = null,
  rootOnly = false,
  env = process.env,
  homeDir,
  nowMs = Date.now(),
} = {}) {
  const roots = discoverBrainDirs({ brainDir, surface, env, homeDir });
  if (conversation) {
    if (/[/\\]/.test(conversation) || conversation === "." || conversation === "..") {
      return { entries: [], totalMatched: 0, truncated: false };
    }
    const probeRoots =
      surface.toLowerCase() === "ide"
        ? [...roots, ...discoverBrainDirs({ brainDir, surface: "app", env, homeDir })]
        : roots;
    const seenRoot = new Set();
    for (const root of probeRoots) {
      if (seenRoot.has(root.dir)) continue;
      seenRoot.add(root.dir);
      const candidate = path.join(root.dir, conversation, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          return {
            entries: [{ surface: root.surface, path: candidate, mtimeMs: st.mtimeMs }],
            totalMatched: 1,
            truncated: false,
          };
        }
      } catch {
        // skip
      }
    }
    return { entries: [], totalMatched: 0, truncated: false };
  }

  const minMtimeMs = typeof days === "number" && Number.isFinite(days) && days > 0 ? nowMs - days * 86_400_000 : 0;
  let found = scanRootsForTranscripts(roots, { minMtimeMs, rootOnly });
  // On Linux Desktop 2.0, IDE/App transcripts live under `~/.gemini/antigravity/brain` while `antigravity-ide/brain` is empty/absent.
  if (found.length === 0 && !brainDir && surface.toLowerCase() === "ide") {
    const appRoots = discoverBrainDirs({ brainDir, surface: "app", env, homeDir });
    found = scanRootsForTranscripts(appRoots, { minMtimeMs, rootOnly });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const totalMatched = found.length;
  const limit = sessions === 0 || sessions === Number.POSITIVE_INFINITY ? totalMatched : Math.max(1, sessions);
  const entries = found.slice(0, limit);
  return { entries, totalMatched, truncated: totalMatched > entries.length };
}

export function findTranscripts(opts = {}) {
  return findTranscriptsWithMeta(opts).entries;
}

function makeRoleBucket() {
  return {
    sessions: 0,
    turns: 0,
    toolTurns: 0,
    singleToolTurns: 0,
    uncachedIn: 0,
    cacheRead: 0,
    outTok: 0,
    billableEq: 0,
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function auditTranscriptFiles(transcriptEntries) {
  let totalTurns = 0;
  let toolTurns = 0;
  let zeroToolTurns = 0;
  let singleToolTurns = 0;
  let singleChainedCmdTurns = 0;
  let genuineSingleToolTurns = 0;
  let singleStreaksGe3 = 0;
  let maxSingleStreak = 0;
  const singleToolKinds = new Map();
  const genuineSingleToolKinds = new Map();
  const singleCmdKinds = new Map();

  let uncachedIn = 0;
  let cacheRead = 0;
  let outTok = 0;
  let singleUncachedIn = 0;
  let singleCacheRead = 0;
  let zeroToolCacheRead = 0;
  const turnCacheReads = [];
  let checkpoints = 0;

  const rootStats = makeRoleBucket();
  const subagentStats = makeRoleBucket();
  const subagentModels = new Map();
  const subagentRequestedModels = new Map();
  const rootTurn1Tokens = [];
  const cacheDrops = {
    count: 0,
    uncachedIn: 0,
    under120s: { count: 0, uncachedIn: 0 },
    over120s: { count: 0, uncachedIn: 0 },
    unknown: { count: 0, uncachedIn: 0 },
    idleWakeupDrains: { count: 0, uncachedIn: 0 },
    byCause: {
      system_wakeup: 0,
      user_input: 0,
      tool_step: 0,
      other: 0,
    },
    offenders: [],
  };
  let modelSwitches = 0;
  let compressorHits = 0;
  let compressorSavedChars = 0;
  const compactions = {
    total: 0,
    measured: 0,
    lowSaving: 0,
    premature: 0,
    dormant: 0,
    totalBefore: 0,
    totalAfter: 0,
    events: [],
  };
  const bySurface = new Map();
  const getSurfaceBucket = (surf) => {
    const key = surf || "unknown";
    let b = bySurface.get(key);
    if (!b) {
      b = {
        sessions: 0,
        turns: 0,
        toolTurns: 0,
        genuineSingleToolTurns: 0,
        modelSwitches: 0,
        editTotal: 0,
        editErrors: 0,
      };
      bySurface.set(key, b);
    }
    return b;
  };

  const loopSignals = {
    streaksGe3: 0,
    streaksGe6: 0,
    maxRepeat: 0,
    topSignatures: new Map(),
  };

  let readTotal = 0;
  let readSmall = 0;
  let redundantUnchangedReads = 0;
  let highCtxImageReads = 0;
  let spillRereads = 0;
  const readPerFile = new Map();
  const redundantReadFiles = new Map();
  const skillReads = new Map();

  let cmdTotal = 0;
  let cmdNonzero = 0;
  let redundantVerifyReruns = 0;
  const redundantVerifyCmds = new Map();
  let justGateTotal = 0;
  let justGateFail = 0;
  let grepCmds = 0;
  let cbmCalls = 0;
  const mcpServerCalls = new Map();
  const eagerMcpToolNames = new Set();

  let manageStatusPolls = 0;
  let manageStatusStandaloneTurns = 0;
  let scheduleStandaloneTurns = 0;
  let mcpIndexStatusPolls = 0;
  let editTotal = 0;
  let editErrors = 0;

  let defineSubagentCalls = 0;
  let subagentBuiltinCalls = 0;
  const subagentCustomCalls = new Map();

  let oversizedStepFiles = 0;
  let oversizedStepBytes = 0;
  const oversizedByKind = new Map();
  const oversizedCountByKind = new Map();

  for (const item of transcriptEntries) {
    const tpath = item.path;
    const convId = path.basename(path.dirname(path.dirname(path.dirname(tpath))));
    const stepsDir = path.join(path.dirname(path.dirname(tpath)), "steps");
    const isSub = isSubagentTranscript(tpath);
    const roleBucket = isSub ? subagentStats : rootStats;
    roleBucket.sessions += 1;
    const surfBucket = getSurfaceBucket(item.surface);
    surfBucket.sessions += 1;

    const pending = [];
    const loadedReads = new Map();
    const passedVerifyCmds = new Set();
    let prevPlanner = null;
    let prevModel = "";
    let prevNonPlannerCause = "other";
    let sessionTurns = 0;
    let subModel = "";
    let lastActiveTokens = 0;
    let lastPlannerTs = Number.NaN;
    let prevCkptTs = Number.NaN;
    let sessionStartTs = Number.NaN;
    let pendingCompaction = null;
    let currentGenuineStreak = 0;
    const flushStreak = () => {
      if (currentGenuineStreak >= 3) singleStreaksGe3 += 1;
      if (currentGenuineStreak > maxSingleStreak) maxSingleStreak = currentGenuineStreak;
      currentGenuineStreak = 0;
    };

    let lastTurnSig = "";
    let lastTurnLabel = "";
    let currentLoopCount = 0;
    const flushLoop = () => {
      if (currentLoopCount >= LOOP_WARN_THRESHOLD) {
        loopSignals.streaksGe3 += 1;
        inc(loopSignals.topSignatures, lastTurnLabel || "unknown", currentLoopCount);
      }
      if (currentLoopCount >= LOOP_CRITICAL_THRESHOLD) {
        loopSignals.streaksGe6 += 1;
      }
      if (currentLoopCount > loopSignals.maxRepeat) {
        loopSignals.maxRepeat = currentLoopCount;
      }
      lastTurnSig = "";
      lastTurnLabel = "";
      currentLoopCount = 0;
    };

    const lines = stripBom(fs.readFileSync(tpath, "utf8")).split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const evType = ev.type || "";
      if (evType === "CHECKPOINT") {
        checkpoints += 1;
        compactions.total += 1;
        const ckptTs = ev.created_at ? Date.parse(ev.created_at) : Number.NaN;
        pendingCompaction = {
          convId: convId.slice(0, 8),
          step: ev.step_index ?? sessionTurns,
          beforeTokens: lastActiveTokens,
          ckptTs,
          prevTs: lastPlannerTs,
          prevCkptTs,
          sessionStartTs,
        };
        if (!Number.isNaN(ckptTs)) prevCkptTs = ckptTs;
        prevPlanner = null;
        prevModel = "";
        prevNonPlannerCause = "other";
        loadedReads.clear();
        passedVerifyCmds.clear();
        flushStreak();
        flushLoop();
      } else if (evType === "USER_INPUT") {
        prevNonPlannerCause = "user_input";
        passedVerifyCmds.clear();
        flushStreak();
        flushLoop();
      } else if (evType === "SYSTEM_MESSAGE") {
        const msg = String(ev.content || "");
        prevNonPlannerCause = msg.includes("[Message]") ? "system_wakeup" : "other";
      } else if (evType === "PLANNER_RESPONSE") {
        totalTurns += 1;
        sessionTurns += 1;
        roleBucket.turns += 1;
        surfBucket.turns += 1;

        const uIn = Number(ev.input_tokens || 0);
        const uCr = Number(ev.cache_read_tokens || 0);
        const uOut = Number(ev.output_tokens || 0);
        const activeNow = uIn + uCr;
        const curTs = ev.created_at ? Date.parse(ev.created_at) : Number.NaN;
        if (Number.isNaN(sessionStartTs) && !Number.isNaN(curTs)) sessionStartTs = curTs;

        if (pendingCompaction !== null) {
          const before = pendingCompaction.beforeTokens;
          const after = activeNow;
          const refTs = !Number.isNaN(pendingCompaction.ckptTs) ? pendingCompaction.ckptTs : curTs;
          const sincePrevCkpt =
            !Number.isNaN(refTs) && !Number.isNaN(pendingCompaction.prevCkptTs)
              ? (refTs - pendingCompaction.prevCkptTs) / 1000
              : Number.NaN;
          const sinceStart =
            !Number.isNaN(refTs) && !Number.isNaN(pendingCompaction.sessionStartTs)
              ? (refTs - pendingCompaction.sessionStartTs) / 1000
              : Number.NaN;
          const idleGap =
            !Number.isNaN(refTs) && !Number.isNaN(pendingCompaction.prevTs)
              ? (refTs - pendingCompaction.prevTs) / 1000
              : Number.NaN;
          const isPremature =
            (!Number.isNaN(sincePrevCkpt) && sincePrevCkpt <= COMPACT_PREMATURE_SEC) ||
            (Number.isNaN(pendingCompaction.prevCkptTs) &&
              !Number.isNaN(sinceStart) &&
              sinceStart <= COMPACT_PREMATURE_SEC);
          const isDormant = !Number.isNaN(idleGap) && idleGap >= COMPACT_DORMANT_SEC;
          let isLowSaving = false;
          if (before > 0) {
            compactions.measured += 1;
            compactions.totalBefore += before;
            compactions.totalAfter += after;
            isLowSaving = after / before > COMPACT_LOW_SAVING_RATIO;
            if (isLowSaving) compactions.lowSaving += 1;
          }
          if (isPremature) compactions.premature += 1;
          if (isDormant) compactions.dormant += 1;
          compactions.events.push({
            convId: pendingCompaction.convId,
            step: pendingCompaction.step,
            beforeTokens: before,
            afterTokens: after,
            lowSaving: isLowSaving,
            premature: isPremature,
            dormant: isDormant,
          });
          pendingCompaction = null;
        }
        lastActiveTokens = activeNow;
        if (!Number.isNaN(curTs)) lastPlannerTs = curTs;

        uncachedIn += uIn;
        cacheRead += uCr;
        outTok += uOut;
        roleBucket.uncachedIn += uIn;
        roleBucket.cacheRead += uCr;
        roleBucket.outTok += uOut;
        roleBucket.billableEq += uIn + uCr * BILLABLE_CACHE_WEIGHT + uOut * BILLABLE_OUT_WEIGHT;
        turnCacheReads.push(uCr);

        if (sessionTurns === 1 && !isSub && uIn + uCr > 0) {
          rootTurn1Tokens.push(uIn + uCr);
        }
        if (isSub && ev.model) {
          subModel = String(ev.model);
        }
        if (ev.model) {
          const curModel = String(ev.model);
          if (prevModel && curModel !== prevModel) {
            modelSwitches += 1;
            surfBucket.modelSwitches += 1;
          }
          prevModel = curModel;
        }

        const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
        const curToolLabels = toolCalls
          .slice(0, 3)
          .map((tc) => summarizeToolLabel(tc.name || "", parseArgsObj(tc.args)));
        if (
          prevPlanner !== null &&
          prevPlanner.cacheRead >= CACHE_DROP_MIN_PREV &&
          uIn > CACHE_DROP_MIN_UNCACHED &&
          uCr < prevPlanner.cacheRead * 0.7
        ) {
          cacheDrops.count += 1;
          cacheDrops.uncachedIn += uIn;
          cacheDrops.byCause[prevNonPlannerCause] = (cacheDrops.byCause[prevNonPlannerCause] || 0) + 1;
          const gapSec =
            !Number.isNaN(curTs) && !Number.isNaN(prevPlanner.ts) ? (curTs - prevPlanner.ts) / 1000 : Number.NaN;
          if (Number.isNaN(gapSec)) {
            cacheDrops.unknown.count += 1;
            cacheDrops.unknown.uncachedIn += uIn;
          } else if (gapSec < 120) {
            cacheDrops.under120s.count += 1;
            cacheDrops.under120s.uncachedIn += uIn;
          } else {
            cacheDrops.over120s.count += 1;
            cacheDrops.over120s.uncachedIn += uIn;
            if (prevNonPlannerCause === "system_wakeup" && gapSec >= IDLE_WAKEUP_MIN_SEC) {
              cacheDrops.idleWakeupDrains.count += 1;
              cacheDrops.idleWakeupDrains.uncachedIn += uIn;
            }
          }
          cacheDrops.offenders.push({
            convId: convId.slice(0, 8),
            step: ev.step_index ?? sessionTurns,
            uncachedIn: uIn,
            prevCacheRead: prevPlanner.cacheRead,
            gapSec: Number.isNaN(gapSec) ? null : Math.round(gapSec),
            cause: prevNonPlannerCause,
            prevTools: prevPlanner.tools,
            curTools: curToolLabels,
          });
        }
        prevPlanner = { cacheRead: uCr, ts: curTs, tools: curToolLabels };
        prevNonPlannerCause = "other";

        pending.length = 0;
        if (toolCalls.length === 0) {
          zeroToolTurns += 1;
          zeroToolCacheRead += uCr;
          flushStreak();
          flushLoop();
          continue;
        }

        const turnSig = toolCalls.map((tc) => `${tc.name || ""}:${stableJson(parseArgsObj(tc.args))}`).join("|");
        const turnLabel = curToolLabels.join("+") || "unknown";
        if (turnSig === lastTurnSig) {
          currentLoopCount += 1;
        } else {
          flushLoop();
          lastTurnSig = turnSig;
          lastTurnLabel = turnLabel;
          currentLoopCount = 1;
        }

        toolTurns += 1;
        roleBucket.toolTurns += 1;
        surfBucket.toolTurns += 1;
        if (toolCalls.length === 1) {
          singleToolTurns += 1;
          roleBucket.singleToolTurns += 1;
          const tc0 = toolCalls[0];
          const name0 = tc0.name || "unknown";
          inc(singleToolKinds, name0);
          const args0 = parseArgsObj(tc0.args);
          const isChained = name0 === "run_command" && isChainedShellCmd(args0.CommandLine || "");
          if (isChained) {
            singleChainedCmdTurns += 1;
            flushStreak();
          } else {
            genuineSingleToolTurns += 1;
            surfBucket.genuineSingleToolTurns += 1;
            singleUncachedIn += uIn;
            singleCacheRead += uCr;
            inc(genuineSingleToolKinds, name0);
            currentGenuineStreak += 1;
            if (name0 === "run_command") {
              inc(singleCmdKinds, classifyCmd(args0.CommandLine || ""));
            }
          }
          if (name0 === "manage_task" && args0.Action === "status") {
            manageStatusStandaloneTurns += 1;
          } else if (name0 === "schedule") {
            scheduleStandaloneTurns += 1;
          }
        } else {
          flushStreak();
        }

        for (const tc of toolCalls) {
          const name = tc.name || "";
          const targs = parseArgsObj(tc.args);
          let kind = name;
          let meta = null;
          if (name === "read_file" || name === "view_file") {
            const filePath = String(targs.Path || targs.AbsolutePath || "");
            const skillMatch = /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i.exec(filePath);
            if (skillMatch?.[1]) {
              inc(skillReads, skillMatch[1].toLowerCase());
            }
            readTotal += 1;
            inc(readPerFile, `${filePath} (${convId.slice(0, 8)})`);
            const isSpillPath = SPILL_OUTPUT_PATH_RE.test(filePath);
            const isTaskLogPath = TASK_LOG_PATH_RE.test(filePath);
            if (isSpillPath) {
              spillRereads += 1;
            }
            const ext = path.extname(filePath).toLowerCase();
            if (IMAGE_EXTS.has(ext) && uIn + uCr >= HIGH_CONTEXT_IMAGE_THRESHOLD) {
              highCtxImageReads += 1;
            }
            const s = targs.StartLine;
            const e = targs.EndLine;
            const byteOffset = Number(targs.ByteOffset || 0);
            if (Number.isInteger(s) && Number.isInteger(e) && e - s + 1 <= 150) {
              readSmall += 1;
            }
            const normPath = normalizeReadPath(filePath);
            if (normPath && !isSpillPath && !isTaskLogPath && !(byteOffset > 0)) {
              const isWhole = !Number.isInteger(s) && !Number.isInteger(e);
              const rangeStart = Number.isInteger(s) ? s : 1;
              const rangeEnd = Number.isInteger(e) ? e : rangeStart + 799;
              const prevEntry = loadedReads.get(normPath) || { wholeRead: false, ranges: [] };
              const covered = isWhole
                ? prevEntry.wholeRead
                : prevEntry.ranges.some((r) => r.start <= rangeStart && r.end >= rangeEnd);
              if (covered) {
                redundantUnchangedReads += 1;
                inc(redundantReadFiles, `${filePath} (${convId.slice(0, 8)})`);
              } else {
                const rangeEntry = { start: rangeStart, end: rangeEnd, isWhole };
                if (isWhole) prevEntry.wholeRead = true;
                prevEntry.ranges.push(rangeEntry);
                loadedReads.set(normPath, prevEntry);
                meta = { normPath, rangeEntry };
              }
            }
          } else if (name === "run_command") {
            cmdTotal += 1;
            const cmdLine = String(targs.CommandLine || "");
            kind = classifyCmd(cmdLine);
            if (kind === "just_gate") justGateTotal += 1;
            if (kind === "grep_rg") grepCmds += 1;
            if (isPotentiallyMutatingShellCmd(cmdLine)) {
              loadedReads.clear();
              passedVerifyCmds.clear();
            } else if (VERIFY_CMD_RE.test(cmdLine)) {
              const normCmd = normalizeVerifyCmd(cmdLine);
              if (passedVerifyCmds.has(normCmd)) {
                redundantVerifyReruns += 1;
                inc(redundantVerifyCmds, kind);
              }
              meta = { verifyNormCmd: normCmd };
            }
          } else if (name === "manage_task" && targs.Action === "status") {
            manageStatusPolls += 1;
          } else if (EDIT_TOOLS.has(name)) {
            if (name === "edit_file") {
              editTotal += 1;
              surfBucket.editTotal += 1;
            }
            const editPath = normalizeReadPath(targs.Path || targs.TargetFile || targs.path || "");
            if (editPath) loadedReads.delete(editPath);
            passedVerifyCmds.clear();
          } else if (name === "define_subagent") {
            defineSubagentCalls += 1;
          } else if (name === "invoke_subagent") {
            const subType = String(targs.TypeName || "").trim();
            if (BUILTIN_SUBAGENTS.has(subType)) {
              subagentBuiltinCalls += 1;
            } else {
              inc(subagentCustomCalls, subType || "<empty>");
            }
            inc(subagentRequestedModels, String(targs.Model || "inherit").trim() || "inherit");
          } else if (name === "call_mcp_tool" || name === "list_resources" || name === "read_resource") {
            const srv = String(targs.ServerName || "").trim();
            if (srv) inc(mcpServerCalls, srv);
            if (name === "call_mcp_tool" && srv === "codebase-memory-mcp") {
              cbmCalls += 1;
              if (targs.ToolName === "index_repository" && targs.Arguments?.status === true) {
                mcpIndexStatusPolls += 1;
              }
            }
          } else if (name.startsWith("mcp_")) {
            eagerMcpToolNames.add(name);
            if (name.startsWith("mcp_codebase-memory-mcp_")) {
              cbmCalls += 1;
            }
          }
          pending.push([name, kind, meta]);
        }
      } else if (evType === "GENERIC") {
        prevNonPlannerCause = "tool_step";
        if (pending.length === 0) continue;
        const [tname, kind, meta] = pending.shift();
        const content = String(ev.content || "");
        if (tname === "run_command" || tname === "call_mcp_tool" || tname.startsWith("mcp_")) {
          const compMatch = COMPRESSED_HEADER_RE.exec(content);
          if (compMatch) {
            const before = Number.parseInt(compMatch[1].replace(/,/g, ""), 10);
            const after = Number.parseInt(compMatch[2].replace(/,/g, ""), 10);
            if (Number.isFinite(before) && Number.isFinite(after) && before > after) {
              compressorHits += 1;
              compressorSavedChars += before - after;
            }
          }
        }
        const status = String(ev.status || "");
        const errStr = String(ev.error || "");
        const stepIdx = ev.step_index;

        if (tname === "run_command") {
          const m = /Command exited with code (\d+)/.exec(content);
          const failed = status === "ERROR" || Boolean(errStr) || Boolean(m && m[1] !== "0");
          if (failed) {
            cmdNonzero += 1;
            if (kind === "just_gate") justGateFail += 1;
          } else if (meta?.verifyNormCmd) {
            passedVerifyCmds.add(meta.verifyNormCmd);
          }
          if (stepIdx != null) {
            const outTxt = path.join(stepsDir, String(stepIdx), "output.txt");
            try {
              const sz = fs.statSync(outTxt).size;
              if (sz > OVERSIZED_STEP_BYTES) {
                inc(oversizedByKind, kind, sz);
                inc(oversizedCountByKind, kind, 1);
              }
            } catch {
              // ignore
            }
          }
        } else {
          if ((tname === "read_file" || tname === "view_file") && meta?.normPath && (status === "ERROR" || errStr)) {
            const entry = loadedReads.get(meta.normPath);
            if (entry) {
              const idx = entry.ranges.indexOf(meta.rangeEntry);
              if (idx >= 0) entry.ranges.splice(idx, 1);
              entry.wholeRead = entry.ranges.some((r) => r.isWhole);
              if (!entry.wholeRead && entry.ranges.length === 0) loadedReads.delete(meta.normPath);
            }
          }
          if (tname === "edit_file") {
            if (
              status === "ERROR" ||
              errStr ||
              (content.toLowerCase().includes("target") && content.toLowerCase().includes("not found"))
            ) {
              editErrors += 1;
              surfBucket.editErrors += 1;
            }
          }
          if (stepIdx != null) {
            const outTxt = path.join(stepsDir, String(stepIdx), "output.txt");
            try {
              const sz = fs.statSync(outTxt).size;
              if (sz > OVERSIZED_STEP_BYTES) {
                const label = `tool:${tname || "unknown"}`;
                inc(oversizedByKind, label, sz);
                inc(oversizedCountByKind, label, 1);
              }
            } catch {
              // ignore
            }
          }
        }
      }
    }

    flushStreak();
    flushLoop();

    if (isSub && sessionTurns > 0) {
      inc(subagentModels, subModel || "unknown");
    }

    if (fs.existsSync(stepsDir) && fs.statSync(stepsDir).isDirectory()) {
      for (const entry of fs.readdirSync(stepsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const outFile = path.join(stepsDir, entry.name, "output.txt");
        try {
          const sz = fs.statSync(outFile).size;
          if (sz > OVERSIZED_STEP_BYTES) {
            oversizedStepFiles += 1;
            oversizedStepBytes += sz;
          }
        } catch {
          // ignore
        }
      }
    }
  }

  rootStats.billableEq = Math.round(rootStats.billableEq);
  subagentStats.billableEq = Math.round(subagentStats.billableEq);
  cacheDrops.offenders.sort((a, b) => b.uncachedIn - a.uncachedIn);

  return {
    sessionsCount: transcriptEntries.length,
    sessionsLabels: transcriptEntries.map((e) => {
      const cid = path.basename(path.dirname(path.dirname(path.dirname(e.path)))).slice(0, 8);
      return `${cid}(${e.surface})`;
    }),
    rootStats,
    subagentStats,
    subagentModels,
    subagentRequestedModels,
    rootTurn1Tokens,
    cacheDrops,
    modelSwitches,
    compressorHits,
    compressorSavedChars,
    compactions,
    bySurface,
    loopSignals,
    totalTurns,
    toolTurns,
    zeroToolTurns,
    singleToolTurns,
    singleChainedCmdTurns,
    genuineSingleToolTurns,
    singleStreaksGe3,
    maxSingleStreak,
    singleToolKinds,
    genuineSingleToolKinds,
    singleCmdKinds,
    uncachedIn,
    cacheRead,
    outTok,
    singleUncachedIn,
    singleCacheRead,
    zeroToolCacheRead,
    turnCacheReads,
    checkpoints,
    readTotal,
    readSmall,
    redundantUnchangedReads,
    highCtxImageReads,
    spillRereads,
    readPerFile,
    redundantReadFiles,
    skillReads,
    cmdTotal,
    cmdNonzero,
    redundantVerifyReruns,
    redundantVerifyCmds,
    justGateTotal,
    justGateFail,
    grepCmds,
    cbmCalls,
    mcpServerCalls,
    eagerMcpToolNames,
    manageStatusPolls,
    manageStatusStandaloneTurns,
    scheduleStandaloneTurns,
    mcpIndexStatusPolls,
    editTotal,
    editErrors,
    defineSubagentCalls,
    subagentBuiltinCalls,
    subagentCustomCalls,
    oversizedStepFiles,
    oversizedStepBytes,
    oversizedByKind,
    oversizedCountByKind,
  };
}

export function formatReport(r, opts = {}) {
  const fmt = (n) => Math.round(n).toLocaleString("en-US");
  const lines = [];
  const truncNote = opts.truncated
    ? ` [truncated: showing ${r.sessionsCount} of ${opts.totalMatched}; pass --max-sessions 0 for all]`
    : "";
  lines.push(
    `# AGY Token Audit (${r.sessionsCount} sessions, ${r.totalTurns} LLM turns) [workflow-hygiene@${PLUGIN_VERSION}]${truncNote}`,
  );
  lines.push(`- Sessions scanned: ${r.sessionsLabels.join(", ")}`);
  const totalInput = r.uncachedIn + r.cacheRead;
  const cacheHitPct = totalInput > 0 ? ((100 * r.cacheRead) / totalInput).toFixed(1) : "0.0";
  const billableEq = Math.round(r.uncachedIn + r.cacheRead * BILLABLE_CACHE_WEIGHT + r.outTok * BILLABLE_OUT_WEIGHT);
  lines.push(
    `- Tokens: uncached_in=${fmt(r.uncachedIn)} | cache_read=${fmt(r.cacheRead)} (${cacheHitPct}% cache hit) | ` +
      `output=${fmt(r.outTok)} | est. billable_eq(1:0.1:5)=${fmt(billableEq)}`,
  );

  const rootHit =
    r.rootStats.uncachedIn + r.rootStats.cacheRead > 0
      ? ((100 * r.rootStats.cacheRead) / (r.rootStats.uncachedIn + r.rootStats.cacheRead)).toFixed(1)
      : "0.0";
  const subHit =
    r.subagentStats.uncachedIn + r.subagentStats.cacheRead > 0
      ? ((100 * r.subagentStats.cacheRead) / (r.subagentStats.uncachedIn + r.subagentStats.cacheRead)).toFixed(1)
      : "0.0";
  lines.push(
    `- Root vs Subagent: root=${r.rootStats.sessions} (${r.rootStats.turns} turns, ${rootHit}% hit, billable_eq=${fmt(r.rootStats.billableEq)}) | ` +
      `subagents=${r.subagentStats.sessions} (${r.subagentStats.turns} turns, ${subHit}% hit, billable_eq=${fmt(r.subagentStats.billableEq)})`,
  );
  if (r.subagentModels.size > 0) {
    lines.push(
      `  - Subagent models: ${topEntries(r.subagentModels, 6)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    );
    const xhighCount = [...r.subagentModels.entries()]
      .filter(([k]) => /xhigh/i.test(k))
      .reduce((acc, [, v]) => acc + v, 0);
    if (xhighCount > 0 && r.subagentStats.sessions > 0) {
      const pct = Math.round((100 * xhighCount) / r.subagentStats.sessions);
      lines.push(
        `  - Subagent xhigh risk: ${xhighCount}/${r.subagentStats.sessions} (${pct}%) ran on xhigh (prefer flash/high for routine subagents/swarm workers to avoid mid-turn cache collapses)`,
      );
    }
  }
  if (r.rootTurn1Tokens.length > 0) {
    const maxT1 = r.rootTurn1Tokens.reduce((m, v) => Math.max(m, v), 0);
    lines.push(
      `- Turn-1 root baseline: median=${fmt(median(r.rootTurn1Tokens))}, max=${fmt(maxT1)} (${r.rootTurn1Tokens.length} root sessions)`,
    );
  }
  const cause = r.cacheDrops.byCause || { system_wakeup: 0, user_input: 0, tool_step: 0, other: 0 };
  lines.push(
    `- Non-checkpoint cache drops: ${r.cacheDrops.count} (${fmt(r.cacheDrops.uncachedIn)} uncached_in | ` +
      `<120s=${r.cacheDrops.under120s.count}, >=120s=${r.cacheDrops.over120s.count}, unknown=${r.cacheDrops.unknown.count} | ` +
      `causes: wakeup=${cause.system_wakeup}, user=${cause.user_input}, tool=${cause.tool_step}, other=${cause.other}` +
      `${r.cacheDrops.idleWakeupDrains?.count ? ` | idle_wakeup(>=25m)=${r.cacheDrops.idleWakeupDrains.count}(${fmt(r.cacheDrops.idleWakeupDrains.uncachedIn)}t)` : ""}` +
      `${r.modelSwitches ? ` | mid_session_model_switches=${r.modelSwitches}` : ""})`,
  );
  if (Array.isArray(r.cacheDrops.offenders) && r.cacheDrops.offenders.length > 0) {
    const topOffenders = r.cacheDrops.offenders.slice(0, 5).map((o) => {
      const gap = o.gapSec == null ? "?s" : `${o.gapSec}s`;
      const prev = o.prevTools?.length ? ` prev=[${o.prevTools.join(",")}]` : "";
      const cur = o.curTools?.length ? ` cur=[${o.curTools.join(",")}]` : "";
      return `${o.convId}:${o.step}(${fmt(o.uncachedIn)}t,${gap},${o.cause}${prev}${cur})`;
    });
    lines.push(`  - Top cache-break culprits: ${topOffenders.join("; ")}`);
  }

  if (r.totalTurns > 0) {
    const avgCr = r.cacheRead / r.totalTurns;
    const peakCr = r.turnCacheReads.reduce((m, v) => Math.max(m, v), 0);
    const zeroPct = ((100 * r.zeroToolTurns) / r.totalTurns).toFixed(1);
    lines.push(
      `- Context pressure: avg cache_read/turn=${fmt(avgCr)}, peak=${fmt(peakCr)}, checkpoints=${r.checkpoints} | ` +
        `zero-tool turns=${r.zeroToolTurns}/${r.totalTurns} (${zeroPct}%, cache_read=${fmt(r.zeroToolCacheRead)})`,
    );
    if (r.compactions?.total > 0 && r.compactions.measured > 0) {
      const avgBefore = Math.round(r.compactions.totalBefore / r.compactions.measured);
      const avgAfter = Math.round(r.compactions.totalAfter / r.compactions.measured);
      const savedPct = avgBefore > 0 ? ((100 * (avgBefore - avgAfter)) / avgBefore).toFixed(1) : "0.0";
      lines.push(
        `  - Compaction quality: measured=${r.compactions.measured}/${r.compactions.total} ` +
          `(avg ${fmt(avgBefore)} -> ${fmt(avgAfter)}, -${savedPct}%) | ` +
          `low_saving(>50%)=${r.compactions.lowSaving}, premature(<=300s)=${r.compactions.premature}, dormant(>=24h)=${r.compactions.dormant}`,
      );
    }
    if (r.sessionsCount === 1 && r.turnCacheReads.length >= 8) {
      const q = Math.floor(r.turnCacheReads.length / 4);
      const qs = [
        ["Q1", r.turnCacheReads.slice(0, q)],
        ["Q2", r.turnCacheReads.slice(q, 2 * q)],
        ["Q3", r.turnCacheReads.slice(2 * q, 3 * q)],
        ["Q4", r.turnCacheReads.slice(3 * q)],
      ].map(([label, chunk]) => {
        const sum = chunk.reduce((a, b) => a + b, 0);
        return `${label}=${fmt(sum / Math.max(1, chunk.length))}`;
      });
      lines.push(`  - Cache-read quartiles: ${qs.join(", ")}`);
    }
  }

  const pctSingle = r.toolTurns ? ((100 * r.singleToolTurns) / r.toolTurns).toFixed(1) : "0.0";
  const pctGenuine = r.toolTurns ? ((100 * r.genuineSingleToolTurns) / r.toolTurns).toFixed(1) : "0.0";
  const pctChained = r.toolTurns ? ((100 * r.singleChainedCmdTurns) / r.toolTurns).toFixed(1) : "0.0";
  lines.push(
    `- Single-tool turns: genuine unbatched=${r.genuineSingleToolTurns}/${r.toolTurns} (${pctGenuine}%) | ` +
      `chained run_command(R5)=${r.singleChainedCmdTurns}/${r.toolTurns} (${pctChained}%) | ` +
      `total=${r.singleToolTurns}/${r.toolTurns} (${pctSingle}%) | ` +
      `streaks(>=3)=${r.singleStreaksGe3}, max=${r.maxSingleStreak} | ` +
      `uncached=${fmt(r.singleUncachedIn)}, cache_read=${fmt(r.singleCacheRead)}`,
  );
  if (r.genuineSingleToolKinds.size > 0) {
    lines.push(
      `  - Top genuine single-tool tools: ${topEntries(r.genuineSingleToolKinds, 6)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    );
  }
  if (r.singleCmdKinds.size > 0) {
    lines.push(
      `  - Top genuine single-tool commands: ${topEntries(r.singleCmdKinds, 6)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    );
  }

  lines.push(
    `- read_file: total=${r.readTotal}, small(<=150L)=${r.readSmall}, redundant_unchanged=${r.redundantUnchangedReads || 0}, high_ctx(>150K)_images=${r.highCtxImageReads}`,
  );
  if (r.readPerFile.size > 0) {
    lines.push(
      `  - Hottest repeated files: ${topEntries(r.readPerFile, 5)
        .map(([k, v]) => `${k}:${v}x`)
        .join(", ")}`,
    );
  }
  if (r.redundantReadFiles?.size > 0) {
    lines.push(
      `  - Top redundant unchanged reads: ${topEntries(r.redundantReadFiles, 5)
        .map(([k, v]) => `${k}:${v}x`)
        .join(", ")}`,
    );
  }

  const gateFailPct = r.justGateTotal ? ((100 * r.justGateFail) / r.justGateTotal).toFixed(1) : "0.0";
  let cmdLine =
    `- run_command: total=${r.cmdTotal}, nonzero=${r.cmdNonzero}, redundant_verify=${r.redundantVerifyReruns || 0} | ` +
    `just gate: ${r.justGateFail}/${r.justGateTotal} failed (${gateFailPct}%)`;
  if (r.redundantVerifyCmds?.size > 0) {
    cmdLine += ` [redundant: ${topEntries(r.redundantVerifyCmds, 5)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}]`;
  }
  lines.push(cmdLine);
  lines.push(
    `- Polling signals: manage_task(status)=${r.manageStatusPolls} (standalone=${r.manageStatusStandaloneTurns}), ` +
      `standalone schedule=${r.scheduleStandaloneTurns}, mcp index_status=${r.mcpIndexStatusPolls}`,
  );
  if (r.loopSignals) {
    let loopLine =
      `- Loop signals (bounded-autonomy): streaks(>=3)=${r.loopSignals.streaksGe3}, ` +
      `critical(>=6)=${r.loopSignals.streaksGe6}, max_repeat=${r.loopSignals.maxRepeat}`;
    if (r.loopSignals.topSignatures?.size > 0) {
      const sigs = topEntries(r.loopSignals.topSignatures, 5)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      loopLine += ` [${sigs}]`;
    }
    lines.push(loopLine);
  }

  const editErrPct = r.editTotal ? ((100 * r.editErrors) / r.editTotal).toFixed(1) : "0.0";
  lines.push(`- edit_file: total=${r.editTotal}, errors=${r.editErrors} (${editErrPct}%)`);
  if (r.bySurface instanceof Map && r.bySurface.size > 1) {
    const parts = [...r.bySurface.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([surf, b]) => {
        const ePct = b.editTotal ? ((100 * b.editErrors) / b.editTotal).toFixed(1) : "0.0";
        const sPct = b.toolTurns ? ((100 * b.genuineSingleToolTurns) / b.toolTurns).toFixed(1) : "0.0";
        return `${surf}(${b.sessions}s, switches=${b.modelSwitches}, edit_err=${ePct}%, single=${sPct}%)`;
      });
    lines.push(`- Surface breakdown: ${parts.join(" | ")}`);
  }

  const customSubTotal = [...r.subagentCustomCalls.values()].reduce((a, b) => a + b, 0);
  let subMsg =
    `- Subagents (R8 4x quota guard): builtin(1x)=${r.subagentBuiltinCalls}, ` +
    `custom(4x-risk)=${customSubTotal}, define_subagent=${r.defineSubagentCalls}`;
  if (r.subagentCustomCalls.size > 0) {
    subMsg += ` [${topEntries(r.subagentCustomCalls, 5)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}]`;
  }
  if (r.subagentRequestedModels.size > 0) {
    subMsg += ` | requested models: ${topEntries(r.subagentRequestedModels, 5)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`;
  }
  lines.push(subMsg);
  lines.push(`- Code lookup: shell grep/rg=${r.grepCmds} vs codebase-memory-mcp=${r.cbmCalls}`);
  lines.push(
    `- Oversized step outputs (>10 KiB): ${r.oversizedStepFiles} files (${(r.oversizedStepBytes / 1024).toFixed(1)} KiB) | ` +
      `spill_rereads=${r.spillRereads || 0} (extra turns reading output.txt)` +
      `${r.compressorHits ? ` | PostToolUse compressed=${r.compressorHits} (saved ${(r.compressorSavedChars / 1024).toFixed(1)} KiB / ~${fmt(r.compressorSavedChars / CHARS_PER_TOKEN)} tok)` : ""}`,
  );
  if (r.oversizedByKind.size > 0) {
    const ov = topEntries(r.oversizedByKind, 8)
      .map(([k, b]) => `${k}=${r.oversizedCountByKind.get(k) || 0} (${(b / 1024).toFixed(1)} KiB)`)
      .join(", ");
    lines.push(`  - By command kind: ${ov}`);
  }
  const dupSkills = Array.isArray(opts.duplicateSkills)
    ? opts.duplicateSkills
    : Array.isArray(opts.skillInventory?.duplicates)
      ? opts.skillInventory.duplicates
      : null;
  if (Array.isArray(dupSkills)) {
    if (dupSkills.length === 0) {
      lines.push("- Duplicate skills (user vs plugins): 0");
    } else {
      const list = dupSkills.map((d) => `${d.name} (${d.sources.join(" + ")})`).join(", ");
      lines.push(`- Duplicate skills (user vs plugins): ${dupSkills.length} [${list}]`);
    }
  }
  if (opts.skillInventory) {
    const inv = opts.skillInventory;
    lines.push(
      `- Turn-1 skill footprint: ${inv.activeCount} active (~${fmt(inv.estTokens)} tok; ` +
        `user=${inv.bySource.user}, plugins=${inv.bySource.plugins}, builtin=${inv.bySource.builtin}), ` +
        `${inv.manualOnlyCount} manual-only`,
    );
    const unusedUser = inv.activeUserSkills
      .filter(
        (s) =>
          (r.skillReads?.get(s.dirName.toLowerCase()) || 0) === 0 &&
          (r.skillReads?.get(s.name.toLowerCase()) || 0) === 0,
      )
      .sort((a, b) => b.promptChars - a.promptChars || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (inv.activeUserSkills.length > 0 && unusedUser.length > 0) {
      const topUnused = unusedUser
        .slice(0, 5)
        .map((s) => `${s.name}(~${Math.round(s.promptChars / CHARS_PER_TOKEN)}t)`);
      const suffix = unusedUser.length > 5 ? ", ..." : "";
      lines.push(
        `  - Unused active user skills (0 reads in window): ${unusedUser.length}/${inv.activeUserSkills.length} ` +
          `[${topUnused.join(", ")}${suffix}] (tip: set disable-model-invocation: true to keep /skill-name at 0 Turn-1 tokens)`,
      );
    }
  }
  if (opts.mcpConfig) {
    const mcp = opts.mcpConfig;
    lines.push(`- Global MCP servers: ${mcp.enabled.length} enabled, ${mcp.disabled.length} disabled`);
    if (r.mcpServerCalls?.size > 0) {
      lines.push(
        `  - MCP calls in window: ${topEntries(r.mcpServerCalls, 8)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")}`,
      );
    }
    const unusedMcp = mcp.enabled.filter(
      (srv) =>
        (r.mcpServerCalls?.get(srv) || 0) === 0 &&
        !(r.eagerMcpToolNames && [...r.eagerMcpToolNames].some((t) => t.startsWith(`mcp_${srv}_`))),
    );
    if (unusedMcp.length > 0) {
      lines.push(
        `  - Unused enabled MCP servers (0 calls in window): ${unusedMcp.join(", ")} (tip: agy mcp disable <name>)`,
      );
    }
  }
  if (opts.guardrailsTelemetry) {
    const gt = opts.guardrailsTelemetry;
    const surfs = Object.entries(gt.activeSurfaces || {})
      .map(([s, info]) => `${s}:${info.mode}@${info.version}`)
      .join(", ");
    const topRules = Object.entries(gt.byRule || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    const gateParts = Object.entries(gt.byDecisionGate || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(
      `- Guardrails telemetry (agy-guardrails): events=${gt.totalEvents}` +
        `${surfs ? ` | active=[${surfs}]` : ""}` +
        `${topRules ? ` | rules=[${topRules}]` : ""}` +
        `${gateParts ? ` | decision2=[${gateParts}]` : ""}`,
    );
  }
  return lines.join("\n");
}

function toJsonSafe(val) {
  if (val instanceof Map) return Object.fromEntries([...val.entries()].map(([k, v]) => [k, toJsonSafe(v)]));
  if (val instanceof Set) return [...val].map(toJsonSafe);
  if (Array.isArray(val)) return val.map(toJsonSafe);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = toJsonSafe(v);
    return out;
  }
  return val;
}

const SESSION_LIMIT_FLAGS = new Set(["--sessions", "--max-sessions", "--limit", "--top"]);

function parseSessionLimitValue(flag, raw) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${flag} value: ${raw}`);
  return parsed === 0 ? Number.POSITIVE_INFINITY : parsed;
}

export function parseCliArgs(argv) {
  const opts = {
    brainDir: null,
    surface: "all",
    sessions: null,
    days: null,
    conversation: null,
    rootOnly: false,
    json: false,
    help: false,
    checkSkills: true,
    checkMcp: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.help = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--brain-dir") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --brain-dir");
      opts.brainDir = argv[++i];
    } else if (a === "--surface") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --surface");
      opts.surface = argv[++i];
    } else if (SESSION_LIMIT_FLAGS.has(a)) {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      opts.sessions = parseSessionLimitValue(a, argv[++i]);
    } else if (a === "--days") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --days");
      const parsed = Number.parseFloat(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Invalid --days value: ${argv[i]}`);
      opts.days = parsed;
    } else if (a === "--conversation") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --conversation");
      opts.conversation = argv[++i];
    } else if (a === "--root-only") {
      opts.rootOnly = true;
    } else if (a === "--no-skill-check") {
      opts.checkSkills = false;
    } else if (a === "--no-mcp-check") {
      opts.checkMcp = false;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (opts.sessions === null) {
    opts.sessions = opts.days !== null ? DEFAULT_DAYS_SESSION_CAP : 10;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  let opts = null;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
  if (opts?.help) {
    process.stdout.write(
      "Usage: node audit-sessions.mjs [--sessions|--max-sessions|--limit|--top N] [--days N] [--surface cli|ide|app|all] [--brain-dir PATH] [--conversation ID] [--root-only] [--json] [--no-skill-check] [--no-mcp-check]\n",
    );
    process.exitCode = 0;
  } else if (opts) {
    const { entries: transcripts, totalMatched, truncated } = findTranscriptsWithMeta(opts);
    if (transcripts.length === 0) {
      process.stderr.write("No Antigravity transcripts found.\n");
      process.exitCode = 1;
    } else {
      const report = auditTranscriptFiles(transcripts);
      const skillInventory = opts.checkSkills ? scanSkillInventory({ env: process.env }) : null;
      const mcpConfig = opts.checkMcp ? scanMcpConfig({ env: process.env }) : null;
      const guardrailsTelemetry = scanGuardrailsAudit({ env: process.env, days: opts.days });
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            toJsonSafe({
              pluginVersion: PLUGIN_VERSION,
              totalMatched,
              truncated,
              report,
              skillInventory,
              mcpConfig,
              guardrailsTelemetry,
            }),
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(
          `${formatReport(report, { skillInventory, mcpConfig, guardrailsTelemetry, totalMatched, truncated })}\n`,
        );
      }
    }
  }
}
