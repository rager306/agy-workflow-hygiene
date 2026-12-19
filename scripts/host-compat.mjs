import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_MANIFEST_CACHE = new Map();

/**
 * Read the nearest `plugin.json` manifest upward from a script's `import.meta.url`
 * (cached per directory, never hardcoded).
 * @param {string} [fromMetaUrl]
 * @returns {{ name: string, version: string }}
 */
export function readPluginManifest(fromMetaUrl = import.meta.url) {
  let startDir;
  try {
    startDir = path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return { name: "workflow-hygiene", version: "unknown" };
  }
  if (PLUGIN_MANIFEST_CACHE.has(startDir)) return PLUGIN_MANIFEST_CACHE.get(startDir);

  let dir = startDir;
  const info = { name: "workflow-hygiene", version: "unknown" };
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = readJsonFileSafe(path.join(dir, "plugin.json"));
    if (manifest && typeof manifest === "object") {
      if (typeof manifest.name === "string" && manifest.name.trim()) {
        info.name = manifest.name.trim();
      }
      if (typeof manifest.version === "string" && manifest.version.trim()) {
        info.version = manifest.version.trim();
      }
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

/**
 * Strip a leading UTF-8 BOM (`\uFEFF`) if present.
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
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

/**
 * Write UTF-8 content atomically via a per-PID temp file, cleaning up the temp
 * file if the rename fails (e.g., transient lock on Windows).
 * @param {string} filePath
 * @param {string} content
 */
export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Detect whether a hook stdin payload originates from a spawned subagent.
 * @param {any} payload
 * @returns {boolean}
 */
export function isSubagentPayload(payload) {
  if (payload?.isSubagent === true) return true;
  return typeof payload?.parentConversationId === "string" && payload.parentConversationId.trim().length > 0;
}

/**
 * Resolve the canonical root session ID across parent, subagent, and /swarm hook payloads.
 * @param {any} payload
 * @returns {string}
 */
export function resolveSharedSessionId(payload) {
  for (const key of [
    "rootConversationId",
    "root_conversation_id",
    "parentConversationId",
    "parent_conversation_id",
    "conversationId",
    "conversation_id",
  ]) {
    const val = payload?.[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export const DEFAULT_MAX_STDIN_BYTES = 2 * 1024 * 1024;

/**
 * Asynchronously read stdin up to `maxBytes` (default 2 MiB) so the event loop
 * stays responsive (allowing `installHookWatchdog` timers to fire on stalled or
 * orphaned Windows pipes and avoiding `EAGAIN` CPU spin loops).
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export function readBoundedStdinAsync(maxBytes = DEFAULT_MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length > 0 ? stripBom(Buffer.concat(chunks).toString("utf8")) : "");
    };
    try {
      process.stdin.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        if (total + buf.length >= maxBytes) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(buf.subarray(0, remain));
          total = maxBytes;
          try {
            process.stdin.pause();
            process.stdin.destroy();
          } catch {}
          finish();
          return;
        }
        chunks.push(buf);
        total += buf.length;
      });
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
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
  const hardTimer = setTimeout(
    () => {
      try {
        if (fallbackOutput) process.stdout.write(fallbackOutput);
      } catch {}
      process.exit(0);
    },
    Math.max(500, deadlineMs),
  );
  hardTimer.unref?.();

  let pollTimer = null;
  if (Number.isInteger(startPpid) && startPpid > 1) {
    pollTimer = setInterval(() => {
      if (process.ppid !== startPpid) {
        process.exit(0);
      }
      try {
        process.kill(startPpid, 0);
      } catch (err) {
        if (err?.code !== "EPERM") process.exit(0);
      }
    }, 2_000);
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

/**
 * Shared Antigravity transcript tool sets & parser.
 * Live Antigravity `transcript.jsonl` stores `PLANNER_RESPONSE.tool_calls[]` as
 * `{ name, args }` where values inside `args` are JSON-encoded strings
 * (e.g., `{"Path":"\"/repo/a.mjs\""}`). Legacy/synthetic fixtures may use `arguments`.
 */
export const EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);

export const VERIFY_CMD_RE =
  /\b(?:pytest|vitest|jest|mocha|ctest|cargo\s+(?:test|nextest|check|clippy|fmt)|biome\s+(?:ci|check)|eslint|tsc|mypy|ruff|(?:npm|pnpm|yarn|bun|go|dotnet)\s+test|(?:npm|pnpm|yarn)\s+run\s+(?:test|lint|check|build)|node\s+--test|leak-check|plugin\s+validate|make\s+(?:test|check))\b/i;

function unwrapTranscriptArgValue(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

/**
 * Parse tool-call arguments from a `PLANNER_RESPONSE.tool_calls[]` item,
 * handling live Antigravity `tc.args` (with JSON-encoded string values) as well
 * as legacy `tc.arguments` objects or JSON strings.
 * @param {any} tc
 * @returns {Record<string, any>}
 */
export function parseTranscriptToolArgs(tc) {
  let raw = tc?.args ?? tc?.arguments;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapTranscriptArgValue(v);
  }
  return out;
}

/**
 * Read disabled plugin names from `<GEMINI_HOME>/config/config.json` (if present).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {Set<string>}
 */
export function readDisabledPluginNames(opts = {}) {
  const disabled = new Set();
  const cfg = readJsonFileSafe(path.join(resolveGeminiConfigDir(opts), "config.json"));
  if (cfg?.plugins && typeof cfg.plugins === "object") {
    for (const [name, entry] of Object.entries(cfg.plugins)) {
      if (entry === false || entry?.enabled === false || entry?.disabled === true) {
        disabled.add(name);
      }
    }
  }
  if (Array.isArray(cfg?.disabledPlugins)) {
    for (const name of cfg.disabledPlugins) {
      if (typeof name === "string" && name.trim()) disabled.add(name.trim());
    }
  }
  return disabled;
}

/**
 * Check whether another Antigravity plugin (by manifest folder name) is installed
 * and enabled globally or in any active workspace `.agents/plugins/` directory.
 * @param {string} pluginName
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, workspacePaths?: string[] }} [opts]
 * @returns {boolean}
 */
export function isPluginInstalled(pluginName, opts = {}) {
  if (!pluginName || typeof pluginName !== "string") return false;
  const clean = pluginName.trim();
  if (!clean || /[/\\]/.test(clean) || clean === "." || clean === "..") return false;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const disabledNames = readDisabledPluginNames({ env, homeDir });
  if (disabledNames.has(clean)) return false;

  const geminiHome = resolveGeminiHome({ env, homeDir });
  const candidates = [
    path.join(resolveGeminiConfigDir({ env, homeDir }), "plugins", clean, "plugin.json"),
    path.join(geminiHome, "antigravity-cli", "plugins", clean, "plugin.json"),
    path.join(geminiHome, "antigravity-ide", "plugins", clean, "plugin.json"),
    path.join(geminiHome, "antigravity", "plugins", clean, "plugin.json"),
  ];
  if (Array.isArray(opts.workspacePaths)) {
    for (const ws of opts.workspacePaths) {
      if (typeof ws === "string" && ws.trim() && !isWslUncPath(ws.trim())) {
        candidates.push(path.join(path.resolve(ws.trim()), ".agents", "plugins", clean, "plugin.json"));
      }
    }
  }
  for (const cand of candidates) {
    const manifest = readJsonFileSafe(cand);
    if (manifest && typeof manifest === "object" && manifest.disabled !== true && manifest.enabled !== false) {
      const mName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : clean;
      if (!disabledNames.has(mName)) return true;
    }
  }
  return false;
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

/**
 * Detect Antigravity runtime surface from transcript path or environment.
 * Canonical surface tokens: "cli" | "ide" | "app" | "unknown".
 * @param {{ transcriptPath?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {"cli" | "ide" | "app" | "unknown"}
 */
export function detectSurface(opts = {}) {
  const env = opts.env ?? process.env;
  const tp = String(opts.transcriptPath ?? "")
    .replace(/\\/g, "/")
    .toLowerCase();
  const appData = String(env.ANTIGRAVITY_APP_DATA_DIR ?? "")
    .replace(/\\/g, "/")
    .toLowerCase();
  const lsVer = String(env.ANTIGRAVITY_LS_VERSION ?? "").toLowerCase();

  for (const probe of [tp, appData]) {
    if (probe.includes("/antigravity-cli/") || probe.endsWith("/antigravity-cli")) return "cli";
    if (probe.includes("/antigravity-ide/") || probe.endsWith("/antigravity-ide")) return "ide";
    if (probe.includes("/antigravity/") || probe.endsWith("/antigravity")) return "app";
  }
  if (lsVer.startsWith("cli-")) return "cli";
  if (lsVer.startsWith("ide-")) return "ide";
  return "unknown";
}

/**
 * Resolve writable state and request directories cleanly across Linux, WSL, and Windows.
 * Resolution order prevents split-brain between plugin hooks (where Antigravity sets `PLUGIN_DATA`)
 * and agent shell scripts (where Antigravity sets `ANTIGRAVITY_APP_DATA_DIR` without `PLUGIN_DATA`):
 *   1. Explicit `AGY_WORKFLOW_HYGIENE_DATA_DIR`
 *   2. `PLUGIN_DATA`
 *   3. `<ANTIGRAVITY_APP_DATA_DIR>/plugin_data/<plugin-name>`
 *   4. Existing single-surface `<GEMINI_HOME>/antigravity-{cli,ide,app}/plugin_data/<plugin-name>`
 *   5. Per-UID `os.tmpdir()` fallback
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fromMetaUrl?: string }} [opts]
 */
export function resolveDataDirs(env = process.env, opts = {}) {
  const override = (env.AGY_WORKFLOW_HYGIENE_DATA_DIR || "").trim();
  const pluginData = (env.PLUGIN_DATA || "").trim();
  const pluginName = readPluginManifest(opts.fromMetaUrl ?? import.meta.url).name;
  const appDataDir = (env.ANTIGRAVITY_APP_DATA_DIR || "").trim();

  let base = override || pluginData;
  if (!base && appDataDir) {
    base = path.join(path.resolve(appDataDir), "plugin_data", pluginName);
  }
  if (!base && (opts.homeDir || env.GEMINI_HOME || env.HOME || env.USERPROFILE)) {
    const home = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
    const geminiRoot = resolveGeminiHome({ env, homeDir: home });
    const existing = [];
    for (const surfDir of ["antigravity-cli", "antigravity-ide", "antigravity"]) {
      const cand = path.join(geminiRoot, surfDir, "plugin_data", pluginName);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) existing.push(cand);
      } catch {
        // ignore unreadable probe
      }
    }
    if (existing.length === 1) base = existing[0];
  }
  if (!base) {
    const uidSuffix = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
    base = path.join(os.tmpdir(), `agy-${pluginName}${uidSuffix}`);
  }
  return {
    baseDir: base,
    stateDir: path.join(base, "state"),
    requestDir: path.join(base, "requests"),
  };
}

export function sanitizeConvId(convId) {
  const raw = String(convId || "").trim();
  if (!raw || raw === "." || raw === ".." || /[/\\]/.test(raw) || raw.includes("..")) {
    return "";
  }
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_");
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
  if (!rawMeta) return "";
  try {
    const parsed = JSON.parse(stripBom(rawMeta));
    const id = parsed?.conversationId || parsed?.tool?.conversationId || "";
    return typeof id === "string" ? id.trim() : "";
  } catch {
    return "";
  }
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

const MAX_FIRST_LINE_BYTES = 256 * 1024;
const FIRST_LINE_CHUNK_BYTES = 64 * 1024;

/**
 * Detect whether a transcript.jsonl belongs to a spawned subagent conversation.
 * Strips UTF-8 BOM and reads incrementally up to 256 KiB if line 0 exceeds 64 KiB.
 * @param {string} transcriptPath
 * @returns {boolean}
 */
export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const chunks = [];
      let total = 0;
      let newlineOffset = -1;
      while (total < MAX_FIRST_LINE_BYTES) {
        const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - total);
        const buf = Buffer.alloc(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        const nlIdx = slice.indexOf(0x0a);
        if (nlIdx !== -1) {
          chunks.push(slice.subarray(0, nlIdx));
          newlineOffset = total + nlIdx;
          break;
        }
        chunks.push(slice);
        total += bytesRead;
      }
      if (chunks.length === 0) return false;
      const lineBuf = Buffer.concat(chunks);
      if (newlineOffset === -1 && total >= MAX_FIRST_LINE_BYTES) return false;
      const firstLine = stripBom(lineBuf.toString("utf8")).trim();
      if (!firstLine) return false;
      const ev = JSON.parse(firstLine);
      if (ev?.type === "SYSTEM_MESSAGE" && (ev?.source === "SYSTEM" || ev?.source === "SYSTEM_SDK")) {
        return String(ev.content ?? "").includes("not actually sent by the user");
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Discover Antigravity brain directories across CLI, IDE, and Desktop 2.0 App.
 * Honors `GEMINI_HOME` and `ANTIGRAVITY_APP_DATA_DIR`, treating "desktop" as an alias for "app".
 * @param {{ surface?: string, brainDir?: string | null, env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {Array<{ surface: string, dir: string }>}
 */
export function discoverBrainDirs(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const rawSurface = (opts.surface ?? "all").toLowerCase();
  const surface = rawSurface === "desktop" ? "app" : rawSurface;

  if (opts.brainDir) {
    return [{ surface: "custom", dir: path.resolve(opts.brainDir) }];
  }

  const candidates = [];
  const seen = new Set();
  const add = (surf, dir) => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      seen.add(resolved);
      candidates.push({ surface: surf, dir: resolved });
    }
  };

  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    const appSurf = detectSurface({ env });
    if (surface === "all" || surface === appSurf) {
      add(appSurf, path.join(env.ANTIGRAVITY_APP_DATA_DIR, "brain"));
    }
  }

  const geminiRoot = resolveGeminiHome({ env, homeDir: home });
  const mapping = [
    ["cli", path.join(geminiRoot, "antigravity-cli", "brain")],
    ["ide", path.join(geminiRoot, "antigravity-ide", "brain")],
    ["app", path.join(geminiRoot, "antigravity", "brain")],
  ];

  for (const [surf, dir] of mapping) {
    if (surface === "all" || surface === surf) {
      add(surf, dir);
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
  const add = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      seen.add(resolved);
      candidates.push(resolved);
    }
  };

  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    add(path.join(env.ANTIGRAVITY_APP_DATA_DIR, "builtin", "skills"));
  }
  add(path.join(geminiRoot, "antigravity-cli", "builtin", "skills"));
  add(path.join(geminiRoot, "antigravity-ide", "builtin", "skills"));
  add(path.join(geminiRoot, "antigravity", "builtin", "skills"));
  return candidates;
}

const VALID_DECISION_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_ENV_FILE_BYTES = 64 * 1024;

function resolveHomeFilePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed === "~") return null;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    if (!homeDir) return null;
    return path.resolve(homeDir, trimmed.slice(2));
  }
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

function parseEnvFileValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return end >= 1 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim();
  }
  if (trimmed.startsWith('"')) {
    let out = "";
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      } else {
        out += ch;
      }
    }
    return out.trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/**
 * Safely parse a single env var assignment (`KEY=...` or `export KEY=...`) from a
 * user-configured absolute or `~/...` env file without executing shell code.
 */
export function readEnvVarFromFile(rawPath, varName, homeDir) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { value: "", path: null, status: "unset", mode: null };
  }
  const resolved = resolveHomeFilePath(rawPath, homeDir);
  if (!resolved) {
    return { value: "", path: null, status: "invalid_path", mode: null };
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    return {
      value: "",
      path: resolved,
      status: err?.code === "ENOENT" ? "missing" : "unreadable",
      mode: null,
    };
  }
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) {
    return { value: "", path: resolved, status: "unreadable", mode: st.mode };
  }
  let text;
  try {
    text = stripBom(fs.readFileSync(resolved, "utf8"));
  } catch {
    return { value: "", path: resolved, status: "unreadable", mode: st.mode };
  }
  let found = "";
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || m[1] !== varName) continue;
    found = parseEnvFileValue(m[2]);
  }
  return {
    value: found,
    path: resolved,
    status: found ? "loaded" : "not_found_in_file",
    mode: st.mode,
  };
}

/**
 * Load non-secret shared Decision API config from `<GEMINI_HOME>/config/decision.json`
 * (falling back to `~/.omp/agent/decision.json`). Refuses literal `apiKey` fields
 * in config files; secrets are read from `env[apiKeyEnv]` with optional fallback to
 * `apiKeyEnvFile` (an absolute or `~/...` env file declared only in user-global config).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 */
export function loadSharedDecisionConfig(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiConfig = resolveGeminiConfigDir({ env, homeDir: home });
  const ompAgentDir =
    (env.PI_CODING_AGENT_DIR || "").trim() ||
    ((env.PI_CONFIG_DIR || "").trim()
      ? path.join(env.PI_CONFIG_DIR.trim(), "agent")
      : path.join(home, ".omp", "agent"));

  const geminiPath = path.join(geminiConfig, "decision.json");
  const ompPath = path.join(path.resolve(ompAgentDir), "decision.json");
  let sourcePath = null;
  let raw = readJsonFileSafe(geminiPath);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    sourcePath = geminiPath;
  } else {
    raw = readJsonFileSafe(ompPath);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      sourcePath = ompPath;
    } else {
      raw = null;
    }
  }

  const literalApiKeyIgnored = Boolean(raw && ("apiKey" in raw || "api_key" in raw));
  const rawEnvName = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : "";
  const apiKeyEnv = VALID_DECISION_ENV_NAME_RE.test(rawEnvName) ? rawEnvName : "GEMINI_API_KEY";
  const rawApiKeyEnvFile = typeof raw?.apiKeyEnvFile === "string" ? raw.apiKeyEnvFile.trim() : "";
  const envApiKey = typeof env?.[apiKeyEnv] === "string" ? env[apiKeyEnv].trim() : "";

  let apiKey = envApiKey;
  let apiKeySource = envApiKey ? "env" : "none";
  let apiKeyEnvFile = rawApiKeyEnvFile ? resolveHomeFilePath(rawApiKeyEnvFile, home) : null;
  let apiKeyEnvFileStatus = rawApiKeyEnvFile ? (apiKeyEnvFile ? "skipped" : "invalid_path") : "unset";
  if (!apiKey && rawApiKeyEnvFile) {
    const fileRes = readEnvVarFromFile(rawApiKeyEnvFile, apiKeyEnv, home);
    apiKeyEnvFile = fileRes.path;
    apiKeyEnvFileStatus = fileRes.status;
    if (fileRes.value) {
      apiKey = fileRes.value;
      apiKeySource = "env_file";
    }
  }

  const envModel = String(env?.AGY_DECISION_MODEL || env?.GEMINI_DECISION_MODEL || "").trim();
  const cfgModel = typeof raw?.model === "string" ? raw.model.trim() : "";
  const model = envModel || cfgModel || "gemini-decision-2";

  const rawTimeout = Number(raw?.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 500 && rawTimeout <= 30_000 ? Math.floor(rawTimeout) : null;

  return {
    sourcePath,
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : undefined,
    model,
    apiKeyEnv,
    rawApiKeyEnvFile,
    apiKeyEnvFile,
    apiKeyEnvFileStatus,
    apiKeySource,
    apiKey,
    hasApiKey: apiKey.length > 0,
    timeoutMs,
    literalApiKeyIgnored,
    seamDecision: raw?.seamDecision && typeof raw.seamDecision === "object" ? raw.seamDecision : {},
    postToolFilter: raw?.postToolFilter && typeof raw.postToolFilter === "object" ? raw.postToolFilter : {},
    dreamTriage: raw?.dreamTriage && typeof raw.dreamTriage === "object" ? raw.dreamTriage : {},
    guardrailsGrayZone:
      raw?.guardrailsGrayZone && typeof raw.guardrailsGrayZone === "object" ? raw.guardrailsGrayZone : {},
    mailWatcher: raw?.mailWatcher && typeof raw.mailWatcher === "object" ? raw.mailWatcher : {},
    mediaGate: raw?.mediaGate && typeof raw.mediaGate === "object" ? raw.mediaGate : {},
  };
}
