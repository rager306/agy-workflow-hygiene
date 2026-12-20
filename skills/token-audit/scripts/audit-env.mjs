/**
 * Environment, skill inventory, MCP config, guardrails telemetry, and
 * transcript discovery helpers for `token-audit`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverBrainDirs,
  discoverBuiltinSkillDirs,
  isSubagentTranscript,
  readJsonFileSafe,
  resolveGeminiConfigDir,
  resolveGeminiHome,
  stripBom,
} from "../../../scripts/host-compat.mjs";

export const CHARS_PER_TOKEN = 3.8;

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isDirOrSymlink(entry) {
  return entry.isDirectory() || entry.isSymbolicLink();
}

function compareLex(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function collectBlockScalarDescription(lines, startIdx) {
  const parts = [];
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const line = lines[j];
    const trimmed = line.trim();
    if (!/^\s+/.test(line) && trimmed !== "") break;
    if (trimmed) parts.push(trimmed);
  }
  return parts.join(" ").trim();
}

function isBlockScalarHeader(val) {
  return val === "" || /^[>|](?:[+-]|\d)*$/.test(val);
}

function parseFrontmatterDescription(fm) {
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const dm = /^description:\s*(.*)$/.exec(lines[i]);
    if (!dm) continue;
    const val = dm[1].trim();
    if (isBlockScalarHeader(val)) return collectBlockScalarDescription(lines, i);
    return val.replace(/^["']|["']$/g, "").trim();
  }
  return "";
}

function extractFrontmatterName(fm, fallbackName) {
  const nm = /^name:\s*(.+)$/m.exec(fm);
  const cleaned = nm?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, "")
    .trim();
  return cleaned || fallbackName;
}

function parseSkillFrontmatter(text, fallbackName) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(stripBom(text));
  if (!fmMatch) {
    return { name: fallbackName, description: "", disableModelInvocation: false };
  }
  const fm = fmMatch[1];
  return {
    name: extractFrontmatterName(fm, fallbackName),
    description: parseFrontmatterDescription(fm),
    disableModelInvocation: /^disable-model-invocation:\s*["']?true["']?\s*$/im.test(fm),
  };
}

function resolveRealPathSafe(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function readSkillFileSafe(sm, fallbackName) {
  try {
    return parseSkillFrontmatter(fs.readFileSync(sm, "utf8"), fallbackName);
  } catch {
    return { name: fallbackName, description: "", disableModelInvocation: false };
  }
}

function registerSkillSource(byName, name, sourceLabel) {
  const list = byName.get(name) || [];
  if (!list.includes(sourceLabel)) list.push(sourceLabel);
  byName.set(name, list);
}

function recordSkillEntry(meta, state) {
  const resolved = resolveRealPathSafe(meta.sm);
  if (state.seenPaths.has(resolved)) return;
  state.seenPaths.add(resolved);

  const parsed = readSkillFileSafe(meta.sm, meta.dirName);
  if (meta.group !== "builtin") registerSkillSource(state.byName, parsed.name, meta.sourceLabel);
  if (parsed.disableModelInvocation) {
    state.manualOnlyCount += 1;
    return;
  }

  const promptChars = `- ${parsed.name} (${meta.sm}): ${parsed.description}`.length;
  state.activeCount += 1;
  state.totalPromptChars += promptChars;
  state.bySource[meta.group] = (state.bySource[meta.group] || 0) + 1;
  if (meta.group === "user") {
    state.activeUserSkills.push({ name: parsed.name, dirName: meta.dirName, promptChars });
  }
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readDirEntriesSafe(dir) {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function scanSkillDir(dir, sourceLabel, group, state) {
  for (const entry of readDirEntriesSafe(dir)) {
    if (!isDirOrSymlink(entry)) continue;
    const sm = path.join(dir, entry.name, "SKILL.md");
    if (!isRegularFile(sm)) continue;
    recordSkillEntry({ sm, dirName: entry.name, sourceLabel, group }, state);
  }
}

function readPluginEnabledFlag(pluginsConfig, key) {
  const entry = key ? pluginsConfig?.[key] : null;
  if (!isPlainObject(entry)) return null;
  return typeof entry.enabled === "boolean" ? entry.enabled : null;
}

function isPluginDisabled(pluginDir, pluginName, pluginsConfig) {
  const byDir = readPluginEnabledFlag(pluginsConfig, pluginName);
  if (byDir !== null) return !byDir;
  const manifest = readJsonFileSafe(path.join(pluginDir, "plugin.json"));
  const byManifest = readPluginEnabledFlag(pluginsConfig, manifest?.name);
  if (byManifest !== null) return !byManifest;
  return manifest?.disabled === true;
}

function scanInstalledPluginSkills(geminiConfig, state) {
  const globalCfg = readJsonFileSafe(path.join(geminiConfig, "config.json"));
  const pluginsConfig = isPlainObject(globalCfg?.plugins) ? globalCfg.plugins : null;
  const pluginsRoot = path.join(geminiConfig, "plugins");

  for (const p of readDirEntriesSafe(pluginsRoot)) {
    if (!isDirOrSymlink(p)) continue;
    const pluginDir = path.join(pluginsRoot, p.name);
    if (isPluginDisabled(pluginDir, p.name, pluginsConfig)) continue;
    scanSkillDir(path.join(pluginDir, "skills"), `plugin:${p.name}`, "plugins", state);
  }
}

function createSkillInventoryState() {
  return {
    seenPaths: new Set(),
    byName: new Map(),
    activeCount: 0,
    manualOnlyCount: 0,
    totalPromptChars: 0,
    bySource: { user: 0, plugins: 0, builtin: 0 },
    activeUserSkills: [],
  };
}

function collectDuplicateSkills(byName) {
  return [...byName.entries()]
    .filter(([, sources]) => sources.length > 1)
    .map(([name, sources]) => ({ name, sources }))
    .sort((a, b) => compareLex(a.name, b.name));
}

export function scanSkillInventory(opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? (opts.homeDir ? {} : process.env);
  const includeBuiltin = opts.includeBuiltin ?? true;
  const state = createSkillInventoryState();
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const geminiConfig = resolveGeminiConfigDir({ env, homeDir });

  scanSkillDir(path.join(homeDir, ".agents", "skills"), "~/.agents/skills", "user", state);
  scanSkillDir(path.join(geminiConfig, "skills"), "~/.gemini/config/skills", "user", state);
  scanSkillDir(path.join(geminiHome, "skills"), "~/.gemini/skills", "user", state);
  scanInstalledPluginSkills(geminiConfig, state);

  if (includeBuiltin) {
    for (const builtinDir of discoverBuiltinSkillDirs({ env, homeDir })) {
      scanSkillDir(builtinDir, "builtin", "builtin", state);
    }
  }

  return {
    activeCount: state.activeCount,
    manualOnlyCount: state.manualOnlyCount,
    totalPromptChars: state.totalPromptChars,
    estTokens: Math.round(state.totalPromptChars / CHARS_PER_TOKEN),
    bySource: state.bySource,
    activeUserSkills: state.activeUserSkills,
    duplicates: collectDuplicateSkills(state.byName),
  };
}

export function findDuplicateSkills(opts = {}) {
  return scanSkillInventory({ ...opts, includeBuiltin: false }).duplicates;
}

function isWithinCutoff(tsRaw, cutoffMs) {
  if (cutoffMs <= 0) return true;
  const t = Date.parse(String(tsRaw || ""));
  return Number.isFinite(t) && t >= cutoffMs;
}

function parseGuardrailsEvent(line, cutoffMs) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(ev)) return null;
  return isWithinCutoff(ev.ts, cutoffMs) ? ev : null;
}

function incrementObjCount(obj, key) {
  obj[key] = (obj[key] || 0) + 1;
}

function extractGateStatus(ev) {
  const raw = ev.decisionGate?.status;
  return typeof raw === "string" ? raw.trim() : "";
}

function recordGuardrailsEvent(ev, acc) {
  acc.totalEvents += 1;
  const dec = String(ev.decision || "unknown");
  incrementObjCount(acc.byDecision, dec);
  incrementObjCount(acc.byWouldDecision, String(ev.wouldDecision || dec));
  incrementObjCount(acc.byRule, String(ev.ruleId || "unknown"));
  const gateStatus = extractGateStatus(ev);
  if (gateStatus) incrementObjCount(acc.byDecisionGate, gateStatus);
}

function readUtf8Safe(filePath) {
  if (!fs.existsSync(filePath)) return "";
  try {
    return stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return "";
  }
}

function scanGuardrailsSurface(surf, dir, cutoffMs, acc) {
  const lastSeen = readJsonFileSafe(path.join(dir, "last-seen.json"));
  if (isPlainObject(lastSeen)) {
    acc.activeSurfaces[surf] = {
      mode: lastSeen.mode || "unknown",
      version: lastSeen.v || "unknown",
      ts: lastSeen.ts || "",
    };
  }
  const raw = readUtf8Safe(path.join(dir, "audit.jsonl"));
  if (!raw) return;
  for (const line of raw.split(/\r?\n/)) {
    const ev = parseGuardrailsEvent(line, cutoffMs);
    if (ev) recordGuardrailsEvent(ev, acc);
  }
}

function resolveCutoffMs(days, nowMs = Date.now()) {
  if (typeof days !== "number" || !Number.isFinite(days)) return 0;
  return days > 0 ? nowMs - days * 86_400_000 : 0;
}

function createGuardrailsAccumulator() {
  return {
    totalEvents: 0,
    activeSurfaces: {},
    byDecision: {},
    byWouldDecision: {},
    byRule: {},
    byDecisionGate: {},
  };
}

export function scanGuardrailsAudit(opts = {}) {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const cutoffMs = resolveCutoffMs(opts.days);
  const acc = createGuardrailsAccumulator();

  const surfaces = [
    ["cli", path.join(geminiHome, "antigravity-cli", "plugin_data", "agy-guardrails")],
    ["app", path.join(geminiHome, "antigravity", "plugin_data", "agy-guardrails")],
    ["ide", path.join(geminiHome, "antigravity-ide", "plugin_data", "agy-guardrails")],
  ];
  for (const [surf, dir] of surfaces) {
    scanGuardrailsSurface(surf, dir, cutoffMs, acc);
  }
  const hasAny = acc.totalEvents > 0 || Object.keys(acc.activeSurfaces).length > 0;
  return hasAny ? acc : null;
}

function isMcpServerDisabled(cfg) {
  return isPlainObject(cfg) && cfg.disabled === true;
}

function resolveMcpConfigPath(opts) {
  if (opts.mcpConfigPath) return opts.mcpConfigPath;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? (opts.homeDir ? {} : process.env);
  return path.join(resolveGeminiConfigDir({ env, homeDir }), "mcp_config.json");
}

export function scanMcpConfig(opts = {}) {
  const parsed = readJsonFileSafe(resolveMcpConfigPath(opts));
  const servers = parsed?.mcpServers;
  if (!isPlainObject(servers)) return null;
  const enabled = [];
  const disabled = [];
  for (const [name, cfg] of Object.entries(servers)) {
    (isMcpServerDisabled(cfg) ? disabled : enabled).push(name);
  }
  enabled.sort(compareLex);
  disabled.sort(compareLex);
  return { enabled, disabled };
}

function statTranscriptFile(tpath, minMtimeMs, rootOnly) {
  try {
    const st = fs.statSync(tpath);
    if (!st.isFile()) return null;
    if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) return null;
    if (rootOnly && isSubagentTranscript(tpath)) return null;
    return st.mtimeMs;
  } catch {
    return null;
  }
}

function scanSingleRootForTranscripts(root, opts, out) {
  for (const entry of readDirEntriesSafe(root.dir)) {
    if (!entry.isDirectory()) continue;
    const tpath = path.join(root.dir, entry.name, ".system_generated", "logs", "transcript.jsonl");
    const mtimeMs = statTranscriptFile(tpath, opts.minMtimeMs, opts.rootOnly);
    if (mtimeMs !== null) out.push({ surface: root.surface, path: tpath, mtimeMs });
  }
}

function scanRootsForTranscripts(roots, opts) {
  const found = [];
  for (const root of roots) {
    scanSingleRootForTranscripts(root, opts, found);
  }
  return found;
}

function isInvalidConversationId(conversation) {
  if (/[/\\]/.test(conversation)) return true;
  return conversation === "." || conversation === "..";
}

function findSingleConversationTranscript(roots, opts) {
  const { conversation, brainDir, surface, env, homeDir } = opts;
  if (isInvalidConversationId(conversation)) {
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
    const mtimeMs = statTranscriptFile(candidate, 0, false);
    if (mtimeMs !== null) {
      return { entries: [{ surface: root.surface, path: candidate, mtimeMs }], totalMatched: 1, truncated: false };
    }
  }
  return { entries: [], totalMatched: 0, truncated: false };
}

function shouldFallbackIdeToApp(foundCount, brainDir, surface) {
  if (foundCount > 0 || brainDir) return false;
  return surface.toLowerCase() === "ide";
}

function resolveSessionSliceLimit(sessions, totalMatched) {
  if (sessions === 0 || sessions === Number.POSITIVE_INFINITY) return totalMatched;
  return Math.max(1, sessions);
}

export function findTranscriptsWithMeta(opts = {}) {
  const {
    brainDir = null,
    surface = "all",
    sessions = 10,
    days = null,
    conversation = null,
    rootOnly = false,
    env = process.env,
    homeDir,
    nowMs = Date.now(),
  } = opts;
  const roots = discoverBrainDirs({ brainDir, surface, env, homeDir });
  if (conversation) {
    return findSingleConversationTranscript(roots, { conversation, brainDir, surface, env, homeDir });
  }

  const minMtimeMs = resolveCutoffMs(days, nowMs);
  let found = scanRootsForTranscripts(roots, { minMtimeMs, rootOnly });
  if (shouldFallbackIdeToApp(found.length, brainDir, surface)) {
    const appRoots = discoverBrainDirs({ brainDir, surface: "app", env, homeDir });
    found = scanRootsForTranscripts(appRoots, { minMtimeMs, rootOnly });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const totalMatched = found.length;
  const entries = found.slice(0, resolveSessionSliceLimit(sessions, totalMatched));
  return { entries, totalMatched, truncated: totalMatched > entries.length };
}

export function findTranscripts(opts = {}) {
  return findTranscriptsWithMeta(opts).entries;
}
