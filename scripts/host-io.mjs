import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_MANIFEST_CACHE = new Map();
export const DEFAULT_MAX_STDIN_BYTES = 2 * 1024 * 1024;

const SHARED_SESSION_ID_KEYS = [
  "rootConversationId",
  "root_conversation_id",
  "parentConversationId",
  "parent_conversation_id",
  "conversationId",
  "conversation_id",
];

function isNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Strip a leading UTF-8 BOM (`\uFEFF`) if present.
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  if (typeof text !== "string") return text;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Read and parse a JSON file safely, stripping a leading UTF-8 BOM.
 * Returns `null` when missing, unreadable, or malformed.
 * @param {string} filePath
 * @returns {any | null}
 */
export function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

function applyManifestFields(info, manifest) {
  if (isNonEmptyString(manifest.name)) info.name = manifest.name.trim();
  if (isNonEmptyString(manifest.version)) info.version = manifest.version.trim();
}

function resolveStartDir(fromMetaUrl) {
  try {
    return path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return "";
  }
}

/**
 * Read the nearest `plugin.json` manifest upward from a script's `import.meta.url`
 * (cached per directory, never hardcoded).
 * @param {string} [fromMetaUrl]
 * @returns {{ name: string, version: string }}
 */
export function readPluginManifest(fromMetaUrl = import.meta.url) {
  const startDir = resolveStartDir(fromMetaUrl);
  if (!startDir) return { name: "workflow-hygiene", version: "unknown" };
  if (PLUGIN_MANIFEST_CACHE.has(startDir)) return PLUGIN_MANIFEST_CACHE.get(startDir);

  let dir = startDir;
  const info = { name: "workflow-hygiene", version: "unknown" };
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = readJsonFileSafe(path.join(dir, "plugin.json"));
    if (manifest && typeof manifest === "object") {
      applyManifestFields(info, manifest);
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  PLUGIN_MANIFEST_CACHE.set(startDir, info);
  return info;
}

/**
 * Read the nearest `plugin.json` version upward from a script's `import.meta.url`
 * (cached per directory, never hardcoded). Falls back to `"unknown"`.
 * @param {string} [fromMetaUrl]
 * @returns {string}
 */
export function readPluginVersion(fromMetaUrl = import.meta.url) {
  return readPluginManifest(fromMetaUrl).version;
}

function removeFileQuiet(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup error
  }
}

/**
 * Write UTF-8 content atomically via a per-PID temp file, cleaning up the temp
 * file if the rename fails (e.g., transient lock on Windows).
 * @param {string} filePath
 * @param {string} content
 */
export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    removeFileQuiet(tmpPath);
    throw err;
  }
}

function isTruthySubagentFlag(raw) {
  if (raw === true) return true;
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return s === "1" || s === "true";
}

function hasMismatchedRootId(convId, rootId) {
  return isNonEmptyString(convId) && isNonEmptyString(rootId) && convId.trim() !== rootId.trim();
}

function isSubagentEnv(env, convId) {
  if (!env || typeof env !== "object") return false;
  if (isTruthySubagentFlag(env.ANTIGRAVITY_IS_SUBAGENT)) return true;
  if (isNonEmptyString(env.ANTIGRAVITY_PARENT_CONVERSATION_ID)) return true;
  return hasMismatchedRootId(convId, env.ANTIGRAVITY_ROOT_CONVERSATION_ID);
}

function hasExplicitSubagentFlag(payload) {
  return payload?.isSubagent === true || payload?.is_subagent === true || payload?.subagent === true;
}

function hasParentConversationId(payload) {
  return isNonEmptyString(payload?.parentConversationId) || isNonEmptyString(payload?.parent_conversation_id);
}

function extractPayloadConvId(payload) {
  return payload?.conversationId ?? payload?.conversation_id ?? "";
}

function extractPayloadRootId(payload) {
  return payload?.rootConversationId ?? payload?.root_conversation_id ?? "";
}

/**
 * Detect whether a hook stdin payload (and optional env) originates from a spawned subagent.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv | null} [env]
 * @returns {boolean}
 */
export function isSubagentPayload(payload, env = null) {
  if (hasExplicitSubagentFlag(payload) || hasParentConversationId(payload)) return true;
  const convId = extractPayloadConvId(payload);
  if (hasMismatchedRootId(convId, extractPayloadRootId(payload))) return true;
  return isSubagentEnv(env, convId);
}

/**
 * Resolve the canonical root session ID across parent, subagent, and /swarm hook payloads.
 * @param {any} payload
 * @returns {string}
 */
export function resolveSharedSessionId(payload) {
  if (!payload || typeof payload !== "object") return "";
  for (const key of SHARED_SESSION_ID_KEYS) {
    if (isNonEmptyString(payload[key])) return payload[key].trim();
  }
  return "";
}

function stopStdinGracefully() {
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {
    // ignore shutdown error
  }
}

function toBuffer(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
}

function decodeChunks(chunks) {
  if (chunks.length === 0) return "";
  return stripBom(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Asynchronously read stdin up to `maxBytes` (default 2 MiB) so the event loop
 * stays responsive (allowing `installHookWatchdog` timers to fire on stalled or
 * orphaned Windows pipes and avoiding `EAGAIN` CPU spin loops).
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export function readBoundedStdinAsync(maxBytes = DEFAULT_MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const state = { chunks: [], total: 0, settled: false };
    const finish = () => {
      if (state.settled) return;
      state.settled = true;
      resolve(decodeChunks(state.chunks));
    };
    const onData = (chunk) => appendStdinChunk(state, toBuffer(chunk), maxBytes, finish);
    try {
      process.stdin.on("data", onData);
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

function appendStdinChunk(state, buf, maxBytes, finish) {
  if (state.settled) return;
  if (state.total + buf.length >= maxBytes) {
    const remain = maxBytes - state.total;
    if (remain > 0) state.chunks.push(buf.subarray(0, remain));
    state.total = maxBytes;
    stopStdinGracefully();
    finish();
    return;
  }
  state.chunks.push(buf);
  state.total += buf.length;
}

function pollParentAlive(startPpid) {
  if (process.ppid !== startPpid) process.exit(0);
  try {
    process.kill(startPpid, 0);
  } catch (err) {
    if (err?.code !== "EPERM") process.exit(0);
  }
}

function writeFallbackAndExit(fallbackOutput) {
  try {
    if (fallbackOutput) process.stdout.write(fallbackOutput);
  } catch {
    // ignore write failure on closed pipe
  }
  process.exit(0);
}

/**
 * Install an unref'd watchdog timer so orphaned hook subprocesses (notably on
 * Windows when a parent cmd.exe/bash.exe wrapper is killed on timeout) exit cleanly.
 * Never keeps a finished process alive.
 * @param {number} [deadlineMs]
 * @param {string} [fallbackOutput]
 * @returns {() => void}
 */
export function installHookWatchdog(deadlineMs = 15_000, fallbackOutput = "{}\n") {
  const startPpid = process.ppid;
  const hardTimer = setTimeout(() => writeFallbackAndExit(fallbackOutput), Math.max(500, deadlineMs));
  hardTimer.unref?.();

  let pollTimer = null;
  if (Number.isInteger(startPpid) && startPpid > 1) {
    pollTimer = setInterval(() => pollParentAlive(startPpid), 2_000);
    pollTimer.unref?.();
  }
  return () => {
    clearTimeout(hardTimer);
    if (pollTimer) clearInterval(pollTimer);
  };
}

/**
 * Attach a clean EPIPE handler on `process.stdout` for CLI entrypoints so piping
 * into bounded consumers (`head`, `jq`) never emits an unhandled stack trace.
 */
export function attachStdoutEpipeHandler() {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
}

function isTraversalToken(raw) {
  if (raw === "." || raw === "..") return true;
  if (/[/\\]/.test(raw)) return true;
  return raw.includes("..");
}

export function sanitizeConvId(convId) {
  const raw = String(convId || "").trim();
  if (!raw || isTraversalToken(raw)) return "";
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function parseMetadataConvId(rawMeta) {
  try {
    const parsed = JSON.parse(stripBom(rawMeta));
    if (!parsed || typeof parsed !== "object") return "";
    if (isNonEmptyString(parsed.conversationId)) return parsed.conversationId.trim();
    const tool = parsed.tool;
    if (!tool || typeof tool !== "object") return "";
    return isNonEmptyString(tool.conversationId) ? tool.conversationId.trim() : "";
  } catch {
    return "";
  }
}

/**
 * Resolve the current conversation ID from env vars (supports both direct var and JSON metadata).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveConversationId(env = process.env) {
  const direct = (env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (direct) return direct;
  const rawMeta = (env.ANTIGRAVITY_SOURCE_METADATA || "").trim();
  return rawMeta ? parseMetadataConvId(rawMeta) : "";
}

/**
 * Detect Windows UNC WSL paths (\\wsl$\... or \\wsl.localhost\...) where Windows git.exe
 * can be slow or fail with dubious-ownership errors during synchronous hooks.
 * @param {string} cwd
 * @returns {boolean}
 */
export function isWslUncPath(cwd) {
  if (!cwd) return false;
  const norm = cwd.replace(/\//g, "\\").toLowerCase();
  return norm.startsWith("\\\\wsl$\\") || norm.startsWith("\\\\wsl.localhost\\");
}
