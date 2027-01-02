import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWslUncPath, readJsonFileSafe, readPluginManifest, stripBom } from "./host-io.mjs";

export const EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

export const VERIFY_CMD_RE =
  /\b(?:pytest|vitest|jest|mocha|ctest|cargo\s+(?:test|nextest|check|clippy|fmt)|biome\s+(?:ci|check)|eslint|tsc|mypy|ruff|(?:npm|pnpm|yarn|bun|go|dotnet)\s+test|(?:npm|pnpm|yarn)\s+run\s+(?:test|lint|check|build)|node\s+--test|leak-check|plugin\s+validate|make\s+(?:test|check))\b/i;

const SURFACE_DIRS = ["antigravity-cli", "antigravity-ide", "antigravity"];
const JSON_KEYWORDS = new Set(["true", "false", "null"]);
const MAX_FIRST_LINE_BYTES = 256 * 1024;
const FIRST_LINE_CHUNK_BYTES = 64 * 1024;

function isPlainObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function isWrappedBy(str, open, close) {
  return str.startsWith(open) && str.endsWith(close);
}

function looksLikeJsonLiteral(trimmed) {
  if (isWrappedBy(trimmed, '"', '"')) return true;
  if (isWrappedBy(trimmed, "{", "}")) return true;
  if (isWrappedBy(trimmed, "[", "]")) return true;
  if (JSON_KEYWORDS.has(trimmed)) return true;
  return /^-?\d+(?:\.\d+)?$/.test(trimmed);
}

function unwrapTranscriptArgValue(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed || !looksLikeJsonLiteral(trimmed)) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function parseRawToolArgs(tc) {
  const raw = tc?.args ?? tc?.arguments;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Parse tool-call arguments from a `PLANNER_RESPONSE.tool_calls[]` item,
 * handling live Antigravity `tc.args` (with JSON-encoded string values) as well
 * as legacy `tc.arguments` objects or JSON strings.
 * @param {any} tc
 * @returns {Record<string, any>}
 */
export function parseTranscriptToolArgs(tc) {
  const raw = parseRawToolArgs(tc);
  if (!isPlainObject(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapTranscriptArgValue(v);
  }
  return out;
}

/**
 * Resolve the `.gemini` root directory, honoring `GEMINI_HOME` when set.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function resolveGeminiHome(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const override = (env.GEMINI_HOME || "").trim();
  return override ? path.resolve(override) : path.join(home, ".gemini");
}

/**
 * Resolve the global Antigravity config directory (`<GEMINI_HOME>/config`).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function resolveGeminiConfigDir(opts = {}) {
  return path.join(resolveGeminiHome(opts), "config");
}

function isDisabledPluginEntry(entry) {
  if (entry === false) return true;
  if (!entry || typeof entry !== "object") return false;
  return entry.enabled === false || entry.disabled === true;
}

function addDisabledFromMap(pluginsMap, disabled) {
  if (!pluginsMap || typeof pluginsMap !== "object") return;
  for (const [name, entry] of Object.entries(pluginsMap)) {
    if (isDisabledPluginEntry(entry)) disabled.add(name);
  }
}

function addDisabledFromList(list, disabled) {
  if (!Array.isArray(list)) return;
  for (const name of list) {
    if (typeof name === "string" && name.trim()) disabled.add(name.trim());
  }
}

/**
 * Read disabled plugin names from `<GEMINI_HOME>/config/config.json` (if present).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {Set<string>}
 */
export function readDisabledPluginNames(opts = {}) {
  const disabled = new Set();
  const cfg = readJsonFileSafe(path.join(resolveGeminiConfigDir(opts), "config.json"));
  if (!cfg || typeof cfg !== "object") return disabled;
  addDisabledFromMap(cfg.plugins, disabled);
  addDisabledFromList(cfg.disabledPlugins, disabled);
  return disabled;
}

function addWorkspaceManifestCandidates(candidates, clean, workspacePaths) {
  if (!Array.isArray(workspacePaths)) return;
  for (const ws of workspacePaths) {
    if (typeof ws !== "string") continue;
    const trimmed = ws.trim();
    if (!trimmed || isWslUncPath(trimmed)) continue;
    candidates.push(path.join(path.resolve(trimmed), ".agents", "plugins", clean, "plugin.json"));
  }
}

function collectPluginManifestCandidates(clean, env, homeDir, workspacePaths) {
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const candidates = [
    path.join(resolveGeminiConfigDir({ env, homeDir }), "plugins", clean, "plugin.json"),
    ...SURFACE_DIRS.map((surf) => path.join(geminiHome, surf, "plugins", clean, "plugin.json")),
  ];
  addWorkspaceManifestCandidates(candidates, clean, workspacePaths);
  return candidates;
}

function isEnabledManifest(manifest, clean, disabledNames) {
  if (!manifest || typeof manifest !== "object") return false;
  if (manifest.disabled === true || manifest.enabled === false) return false;
  const hasName = typeof manifest.name === "string" && manifest.name.trim().length > 0;
  const mName = hasName ? manifest.name.trim() : clean;
  return !disabledNames.has(mName);
}

function sanitizePluginName(pluginName) {
  if (typeof pluginName !== "string") return "";
  const clean = pluginName.trim();
  if (!clean) return "";
  if (clean === "." || clean === "..") return "";
  return /[/\\]/.test(clean) ? "" : clean;
}

function resolveDefaultHome(env, homeDir) {
  return homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
}

/**
 * Check whether another Antigravity plugin (by manifest folder name) is installed
 * and enabled globally or in any active workspace `.agents/plugins/` directory.
 * @param {string} pluginName
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, workspacePaths?: string[] }} [opts]
 * @returns {boolean}
 */
export function isPluginInstalled(pluginName, opts = {}) {
  const clean = sanitizePluginName(pluginName);
  if (!clean) return false;
  const env = opts.env ?? process.env;
  const homeDir = resolveDefaultHome(env, opts.homeDir);
  const disabledNames = readDisabledPluginNames({ env, homeDir });
  if (disabledNames.has(clean)) return false;

  const candidates = collectPluginManifestCandidates(clean, env, homeDir, opts.workspacePaths);
  return candidates.some((cand) => isEnabledManifest(readJsonFileSafe(cand), clean, disabledNames));
}

function normalizePathLower(val) {
  return String(val ?? "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

function matchesSurfaceSegment(probe, dirName) {
  return probe.includes(`/${dirName}/`) || probe.endsWith(`/${dirName}`);
}

function surfaceFromPathProbe(probe) {
  if (matchesSurfaceSegment(probe, "antigravity-cli")) return "cli";
  if (matchesSurfaceSegment(probe, "antigravity-ide")) return "ide";
  if (matchesSurfaceSegment(probe, "antigravity")) return "app";
  return "";
}

function surfaceFromLsVersion(lsVer) {
  if (lsVer.startsWith("cli-")) return "cli";
  if (lsVer.startsWith("ide-")) return "ide";
  return "unknown";
}

/**
 * Detect Antigravity runtime surface from transcript path or environment.
 * Canonical surface tokens: "cli" | "ide" | "app" | "unknown".
 * @param {{ transcriptPath?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {"cli" | "ide" | "app" | "unknown"}
 */
export function detectSurface(opts = {}) {
  const env = opts.env ?? process.env;
  const fromPaths =
    surfaceFromPathProbe(normalizePathLower(opts.transcriptPath)) ||
    surfaceFromPathProbe(normalizePathLower(env.ANTIGRAVITY_APP_DATA_DIR));
  if (fromPaths) return fromPaths;
  return surfaceFromLsVersion(String(env.ANTIGRAVITY_LS_VERSION ?? "").toLowerCase());
}

function isExistingDir(dirPath) {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasAnyHomeHint(env, homeDir) {
  return Boolean(homeDir || env.GEMINI_HOME || env.HOME || env.USERPROFILE);
}

function findSingleExistingSurfaceDataDir(env, homeDir, pluginName) {
  if (!hasAnyHomeHint(env, homeDir)) return "";
  const geminiRoot = resolveGeminiHome({ env, homeDir: resolveDefaultHome(env, homeDir) });
  const existing = SURFACE_DIRS.map((s) => path.join(geminiRoot, s, "plugin_data", pluginName)).filter(isExistingDir);
  return existing.length === 1 ? existing[0] : "";
}

function fallbackTempDataDir(pluginName) {
  const uidSuffix = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `agy-${pluginName}${uidSuffix}`);
}

function resolveBaseDataDir(env, opts, pluginName) {
  const explicit = (env.AGY_WORKFLOW_HYGIENE_DATA_DIR || "").trim() || (env.PLUGIN_DATA || "").trim();
  if (explicit) return explicit;
  const appDataDir = (env.ANTIGRAVITY_APP_DATA_DIR || "").trim();
  if (appDataDir) return path.join(path.resolve(appDataDir), "plugin_data", pluginName);
  return findSingleExistingSurfaceDataDir(env, opts.homeDir, pluginName) || fallbackTempDataDir(pluginName);
}

/**
 * Resolve writable state and request directories cleanly across Linux, WSL, and Windows.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fromMetaUrl?: string }} [opts]
 */
export function resolveDataDirs(env = process.env, opts = {}) {
  const pluginName = readPluginManifest(opts.fromMetaUrl ?? import.meta.url).name;
  const base = resolveBaseDataDir(env, opts, pluginName);
  return {
    baseDir: base,
    stateDir: path.join(base, "state"),
    requestDir: path.join(base, "requests"),
  };
}

function readFirstLineBounded(fd) {
  const chunks = [];
  let total = 0;
  let newlineFound = false;
  while (total < MAX_FIRST_LINE_BYTES) {
    const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - total);
    const buf = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
    if (bytesRead <= 0) break;
    const slice = buf.subarray(0, bytesRead);
    const nlIdx = slice.indexOf(0x0a);
    if (nlIdx !== -1) {
      chunks.push(slice.subarray(0, nlIdx));
      newlineFound = true;
      break;
    }
    chunks.push(slice);
    total += bytesRead;
  }
  if (chunks.length === 0) return "";
  if (!newlineFound && total >= MAX_FIRST_LINE_BYTES) return "";
  return stripBom(Buffer.concat(chunks).toString("utf8")).trim();
}

function isSubagentSystemEvent(ev) {
  if (ev?.type !== "SYSTEM_MESSAGE") return false;
  if (ev.source !== "SYSTEM" && ev.source !== "SYSTEM_SDK") return false;
  return String(ev.content ?? "").includes("not actually sent by the user");
}

function isRootUserInputEvent(ev) {
  return ev?.type === "USER_INPUT" || ev?.source === "USER_EXPLICIT";
}

function classifyFirstTranscriptLine(firstLine) {
  if (!firstLine) return "missing";
  try {
    const ev = JSON.parse(firstLine);
    if (isSubagentSystemEvent(ev)) return "subagent";
    if (isRootUserInputEvent(ev)) return "root";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Classify transcript ownership from line 0 (`"root"`, `"subagent"`, `"missing"`, or `"unknown"`).
 * Root Antigravity sessions write `USER_INPUT` / `USER_EXPLICIT` on line 0 before `SessionStart`;
 * spawned subagent sessions either have no transcript yet at `SessionStart` (`"missing"`) or start
 * with `SYSTEM`/`SYSTEM_SDK` `SYSTEM_MESSAGE` (`"subagent"`).
 * @param {string} transcriptPath
 * @returns {"root" | "subagent" | "missing" | "unknown"}
 */
export function classifyTranscriptOwnership(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return "missing";
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      return classifyFirstTranscriptLine(readFirstLineBounded(fd));
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return err?.code === "ENOENT" ? "missing" : "unknown";
  }
}

/**
 * Detect whether a transcript.jsonl belongs to a spawned subagent conversation.
 * Strips UTF-8 BOM and reads incrementally up to 256 KiB if line 0 exceeds 64 KiB.
 * @param {string} transcriptPath
 * @returns {boolean}
 */
export function isSubagentTranscript(transcriptPath) {
  return classifyTranscriptOwnership(transcriptPath) === "subagent";
}

function isSafeConvLookupId(convId) {
  const s = String(convId ?? "").trim();
  if (!s || /^\.{1,2}$/.test(s)) return false;
  return !/[/\\]/.test(s) && !s.includes("..");
}

function findTranscriptInBrainLogs(brainDir, convId) {
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = path.join(logsDir, fileName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore unreadable probe
    }
  }
  return "";
}

/**
 * Locate an existing `transcript_full.jsonl` / `transcript.jsonl` for a conversation ID
 * across discovered Antigravity brain directories.
 * @param {string} convId
 * @param {{ brainDir?: string | null, env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function findTranscriptPathForConv(convId, opts = {}) {
  if (!isSafeConvLookupId(convId)) return "";
  const cleanId = String(convId).trim();
  for (const entry of discoverBrainDirs(opts)) {
    const found = findTranscriptInBrainLogs(entry.dir, cleanId);
    if (found) return found;
  }
  return "";
}

function normalizeSurfaceFilter(rawSurface) {
  const lower = (rawSurface ?? "all").toLowerCase();
  return lower === "desktop" ? "app" : lower;
}

function addUniqueExistingDir(list, seen, surf, dir) {
  const resolved = path.resolve(dir);
  if (seen.has(resolved) || !isExistingDir(resolved)) return;
  seen.add(resolved);
  list.push(surf ? { surface: surf, dir: resolved } : resolved);
}

/**
 * Discover Antigravity brain directories across CLI, IDE, and Desktop 2.0 App.
 * Honors `GEMINI_HOME` and `ANTIGRAVITY_APP_DATA_DIR`, treating "desktop" as an alias for "app".
 * @param {{ surface?: string, brainDir?: string | null, env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {Array<{ surface: string, dir: string }>}
 */
function addAppDataBrainDir(env, surface, candidates, seen) {
  if (!env.ANTIGRAVITY_APP_DATA_DIR) return;
  const appSurf = detectSurface({ env });
  if (surface === "all" || surface === appSurf) {
    addUniqueExistingDir(candidates, seen, appSurf, path.join(env.ANTIGRAVITY_APP_DATA_DIR, "brain"));
  }
}

export function discoverBrainDirs(opts = {}) {
  if (opts.brainDir) return [{ surface: "custom", dir: path.resolve(opts.brainDir) }];

  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const surface = normalizeSurfaceFilter(opts.surface);
  const candidates = [];
  const seen = new Set();

  addAppDataBrainDir(env, surface, candidates, seen);

  const geminiRoot = resolveGeminiHome({ env, homeDir: home });
  const mapping = [
    ["cli", "antigravity-cli"],
    ["ide", "antigravity-ide"],
    ["app", "antigravity"],
  ];
  for (const [surf, dirName] of mapping) {
    if (surface === "all" || surface === surf) {
      addUniqueExistingDir(candidates, seen, surf, path.join(geminiRoot, dirName, "brain"));
    }
  }
  return candidates;
}

/**
 * Discover existing builtin skill directories across CLI, IDE, and Desktop App.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string[]}
 */
export function discoverBuiltinSkillDirs(opts = {}) {
  const env = opts.env ?? process.env;
  const geminiRoot = resolveGeminiHome(opts);
  const candidates = [];
  const seen = new Set();

  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    addUniqueExistingDir(candidates, seen, "", path.join(env.ANTIGRAVITY_APP_DATA_DIR, "builtin", "skills"));
  }
  for (const surfDir of SURFACE_DIRS) {
    addUniqueExistingDir(candidates, seen, "", path.join(geminiRoot, surfDir, "builtin", "skills"));
  }
  return candidates;
}
