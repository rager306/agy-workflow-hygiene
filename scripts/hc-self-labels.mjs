/**
 * Bounded, fail-open `herdr-core` (`hc`) SessionStart self-labeling and
 * OS-independent hooks/plugins digest helpers.
 *
 * Sets local `hc` terminal labels (`agy.conv`, `agy.ver`, `agy.hooks`,
 * `agy.plugins`) once at root SessionStart and exposes the exact same disk
 * digest/version helpers to `agy-doctor` so Linux and Windows detect stale
 * sessions identically without inspecting `/proc`.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyTranscriptOwnership,
  findTranscriptPathForConv,
  isSubagentPayload,
  readDisabledPluginNames,
  readJsonFileSafe,
  resolveConversationId,
  resolveGeminiConfigDir,
  resolveGeminiHome,
  stripBom,
} from "./host-compat.mjs";

export const HC_LABEL_TIMEOUT_MS = 450;
export const AGY_VERSION_TIMEOUT_MS = 300;
export const HC_TERMINAL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,63}$/;
export const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/;
export const SAFE_VERSION_RE = /^[a-zA-Z0-9._-]{1,32}$/;

const PLUGIN_ROOT_SPECS = [
  ["config", null],
  ["cli", "antigravity-cli"],
  ["ide", "antigravity-ide"],
  ["app", "antigravity"],
];

function normalizeLf(text) {
  return stripBom(String(text ?? "")).replace(/\r\n/g, "\n");
}

function readUtf8Safe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return normalizeLf(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readDirEntriesSafe(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Validate `HC_TERMINAL_ID` before passing it to `hc label`.
 * Rejects leading dashes, traversal tokens, whitespace, and shell metacharacters.
 * @param {unknown} raw
 * @returns {string}
 */
export function validateHcTerminalId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || id.includes("..")) return "";
  return HC_TERMINAL_ID_RE.test(id) ? id : "";
}

/**
 * Validate a conversation ID strictly before writing `agy.conv`.
 * @param {unknown} raw
 * @returns {string}
 */
export function validateSafeConversationId(raw) {
  const id = String(raw ?? "").trim();
  if (!id || id.includes("..")) return "";
  return SAFE_CONVERSATION_ID_RE.test(id) ? id : "";
}

/**
 * Normalize an Antigravity version string (`cli-1.6.7`, `agy 1.6.7`, `1.6.7`)
 * into a safe label token, or empty string if unrecognized.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeAgyVersion(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^(?:cli|ide)-/i, "");
  if (!cleaned) return "";
  const semver = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)/.exec(cleaned);
  const candidate = semver ? semver[1] : cleaned.split(/\s+/)[0];
  return SAFE_VERSION_RE.test(candidate) ? candidate : "";
}

function probeAgyVersionFromDisk(opts = {}) {
  const env = opts.env ?? process.env;
  const spawnFn = typeof opts.spawnFn === "function" ? opts.spawnFn : spawnSync;
  const agyBin = opts.agyBin || env.AGY_BIN_PATH || "agy";
  try {
    const res = spawnFn(agyBin, ["--version"], {
      encoding: "utf8",
      timeout: opts.versionTimeoutMs ?? AGY_VERSION_TIMEOUT_MS,
      env,
      shell: false,
      windowsHide: true,
    });
    if (res?.status !== 0) return "";
    return sanitizeAgyVersion(res.stdout || res.stderr || "");
  } catch {
    return "";
  }
}

/**
 * Resolve the running session's `agy` version (prefers `ANTIGRAVITY_LS_VERSION`
 * to avoid spawning a subprocess on SessionStart, falling back to `agy --version`).
 * @param {{ env?: NodeJS.ProcessEnv, spawnFn?: Function, agyBin?: string, versionTimeoutMs?: number }} [opts]
 * @returns {string}
 */
export function resolveSessionAgyVersion(opts = {}) {
  const env = opts.env ?? process.env;
  const fromEnv = sanitizeAgyVersion(env.ANTIGRAVITY_LS_VERSION);
  if (fromEnv) return fromEnv;
  return probeAgyVersionFromDisk(opts);
}

/**
 * Resolve the `agy` binary version currently installed on disk (prefers
 * `agy --version` over session env so `agy-doctor` detects upgrades while
 * running inside an older session).
 * @param {{ env?: NodeJS.ProcessEnv, spawnFn?: Function, agyBin?: string, versionTimeoutMs?: number }} [opts]
 * @returns {string}
 */
export function resolveInstalledAgyVersion(opts = {}) {
  const fromDisk = probeAgyVersionFromDisk(opts);
  if (fromDisk) return fromDisk;
  const env = opts.env ?? process.env;
  return sanitizeAgyVersion(env.ANTIGRAVITY_LS_VERSION);
}

export const resolveAgyVersion = resolveSessionAgyVersion;

function resolveRoots(opts = {}) {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiHome = resolveGeminiHome({ env, homeDir });
  const configDir = resolveGeminiConfigDir({ env, homeDir });
  return { env, homeDir, geminiHome, configDir };
}

function trimNonEmpty(val, fallback) {
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function isManifestDisabled(manifest) {
  if (!manifest || typeof manifest !== "object") return true;
  return manifest.disabled === true || manifest.enabled === false;
}

function isEnabledPluginManifest(manifest, dirName, disabledNames) {
  if (isManifestDisabled(manifest)) return false;
  const name = trimNonEmpty(manifest.name, dirName);
  if (disabledNames.has(name) || disabledNames.has(dirName)) return false;
  return { name, version: trimNonEmpty(manifest.version, "unknown") };
}

function readPluginRecord(rootDir, rootKind, ent, disabledNames) {
  if (!ent.isDirectory() && !ent.isSymbolicLink()) return null;
  const pluginDir = path.join(rootDir, ent.name);
  const manifestPath = path.join(pluginDir, "plugin.json");
  const rawManifest = readUtf8Safe(manifestPath);
  if (rawManifest === null) return null;
  const meta = isEnabledPluginManifest(readJsonFileSafe(manifestPath), ent.name, disabledNames);
  if (!meta) return null;
  return {
    key: `${meta.name}@${rootKind}`,
    rootKind,
    name: meta.name,
    version: meta.version,
    dir: pluginDir,
    rawManifest,
  };
}

function resolvePluginRootDir(geminiHome, configDir, surfDir) {
  return surfDir ? path.join(geminiHome, surfDir, "plugins") : path.join(configDir, "plugins");
}

function collectEnabledPlugins(opts = {}) {
  const { env, homeDir, geminiHome, configDir } = resolveRoots(opts);
  const disabledNames = readDisabledPluginNames({ env, homeDir });
  const plugins = [];

  for (const [rootKind, surfDir] of PLUGIN_ROOT_SPECS) {
    const rootDir = resolvePluginRootDir(geminiHome, configDir, surfDir);
    for (const ent of readDirEntriesSafe(rootDir)) {
      const rec = readPluginRecord(rootDir, rootKind, ent, disabledNames);
      if (rec) plugins.push(rec);
    }
  }
  plugins.sort((a, b) => a.key.localeCompare(b.key));
  return { plugins, configDir };
}

function formatPluginHooksKey(pl) {
  return pl.rootKind === "config" ? `plugin:${pl.name}:hooks.json` : `plugin:${pl.name}@${pl.rootKind}:hooks.json`;
}

function hashDigestEntries(entries) {
  if (entries.length === 0) return "none";
  entries.sort((a, b) => a.key.localeCompare(b.key));
  const hash = crypto.createHash("sha256");
  for (const entry of entries) hash.update(`${entry.key}\0${entry.content}\n`);
  return hash.digest("hex").slice(0, 12);
}

/**
 * Compute an OS-independent, mtime-independent 12-hex SHA-256 digest of all
 * active global and installed-plugin `hooks.json` files (or `"none"`).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function computeHooksDigest(opts = {}) {
  const { plugins, configDir } = collectEnabledPlugins(opts);
  const entries = [];

  const globalHooks = readUtf8Safe(path.join(configDir, "hooks.json"));
  if (globalHooks !== null) entries.push({ key: "global:hooks.json", content: globalHooks });
  for (const pl of plugins) {
    const pluginHooks = readUtf8Safe(path.join(pl.dir, "hooks.json"));
    if (pluginHooks !== null) entries.push({ key: formatPluginHooksKey(pl), content: pluginHooks });
  }
  return hashDigestEntries(entries);
}

/**
 * Compute an OS-independent, mtime-independent 12-hex SHA-256 digest of all
 * enabled installed plugins (`plugin.json` manifest content + version), or `"none"`.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {string}
 */
export function computePluginsDigest(opts = {}) {
  const { plugins } = collectEnabledPlugins(opts);
  if (plugins.length === 0) return "none";
  const hash = crypto.createHash("sha256");
  for (const pl of plugins) {
    hash.update(`${pl.key}\0${pl.version}\0${pl.rawManifest}\n`);
  }
  return hash.digest("hex").slice(0, 12);
}

function extractRawConversationId(payload, env) {
  if (payload && typeof payload === "object") {
    const fromPayload = payload.conversationId ?? payload.conversation_id;
    if (typeof fromPayload === "string" && fromPayload.trim()) return fromPayload.trim();
  }
  return resolveConversationId(env);
}

function resolveLabelTranscriptPath(payload, convId, env, homeDir) {
  const fromPayload = String(payload?.transcriptPath ?? payload?.transcript_path ?? "").trim();
  if (fromPayload) return fromPayload;
  return convId ? findTranscriptPathForConv(convId, { env, homeDir }) : "";
}

/**
 * Build the `K=V` label pairs to apply on the current `hc` terminal.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [opts]
 * @returns {string[]}
 */
export function buildSelfLabelPairs(payload, env = process.env, opts = {}) {
  const pairs = [];
  if (opts.includeConv !== false) {
    const convId = validateSafeConversationId(extractRawConversationId(payload, env));
    if (convId) pairs.push(`agy.conv=${convId}`);
  }

  const agyVer = resolveSessionAgyVersion({
    env,
    spawnFn: opts.spawnFn,
    agyBin: opts.agyBin,
    versionTimeoutMs: opts.versionTimeoutMs,
  });
  if (agyVer) pairs.push(`agy.ver=${agyVer}`);

  pairs.push(`agy.hooks=${computeHooksDigest({ env, homeDir: opts.homeDir })}`);
  pairs.push(`agy.plugins=${computePluginsDigest({ env, homeDir: opts.homeDir })}`);
  return pairs;
}

function spawnHcLabel(terminalId, pairs, env, opts) {
  const spawnFn = typeof opts.spawnFn === "function" ? opts.spawnFn : spawnSync;
  const primary = env.HC_BIN_PATH || "herdr-core";
  const spawnOpts = {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? HC_LABEL_TIMEOUT_MS,
    env,
    shell: false,
    windowsHide: true,
  };
  const args = ["label", terminalId, ...pairs];
  const res = spawnFn(primary, args, spawnOpts);
  if (!env.HC_BIN_PATH && res?.error?.code === "ENOENT") {
    return spawnFn("hc", args, spawnOpts);
  }
  return res;
}

function resolveConvLabelOwnership(payload, env, opts) {
  const convId = validateSafeConversationId(extractRawConversationId(payload, env));
  const tpath = resolveLabelTranscriptPath(payload, convId, env, opts.homeDir);
  return { convId, ownership: classifyTranscriptOwnership(tpath) };
}

function applyPreparedHcLabels({ terminalId, pairs, env, opts, convSkippedReason }) {
  try {
    const res = spawnHcLabel(terminalId, pairs, env, opts);
    const out = { applied: res?.status === 0, terminalId, labels: pairs, status: res?.status ?? null };
    if (convSkippedReason) out.convSkippedReason = convSkippedReason;
    return out;
  } catch {
    return { applied: false, reason: "spawn_error", terminalId };
  }
}

/**
 * Apply `agy.*` self-labels to the current `hc` terminal in one fail-open call.
 * Skips spawned subagents and unmanaged terminals without spawning `hc`, and
 * only writes `agy.conv` when the conversation transcript is confirmed root
 * (`USER_INPUT` on line 0) so subagent `SessionStart` hooks that fire before
 * transcript creation can never overwrite the root terminal's `agy.conv`.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {object} [opts]
 */
export function applyHcSelfLabels(payload, env = process.env, opts = {}) {
  if (isSubagentPayload(payload, env)) return { applied: false, reason: "subagent" };
  const { convId, ownership } = resolveConvLabelOwnership(payload, env, opts);
  if (ownership === "subagent") return { applied: false, reason: "subagent" };
  const terminalId = validateHcTerminalId(env?.HC_TERMINAL_ID);
  if (!terminalId) return { applied: false, reason: "no_terminal_id" };
  const includeConv = ownership === "root";
  const pairs = buildSelfLabelPairs(payload, env, { ...opts, includeConv });
  if (pairs.length === 0) return { applied: false, reason: "no_labels" };
  return applyPreparedHcLabels({
    terminalId,
    pairs,
    env,
    opts,
    convSkippedReason: convId && !includeConv ? ownership : "",
  });
}
