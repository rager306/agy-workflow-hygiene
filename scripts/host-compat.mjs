import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Detect Antigravity runtime surface from transcript path or environment.
 * @param {{ transcriptPath?: string, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {"cli" | "ide" | "desktop" | "unknown"}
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
    if (probe.includes("/antigravity/") || probe.endsWith("/antigravity")) return "desktop";
  }
  if (lsVer.startsWith("cli-")) return "cli";
  if (lsVer.startsWith("ide-")) return "ide";
  return "unknown";
}

/**
 * Resolve writable state and request directories cleanly across Linux, WSL, and Windows.
 * Prefers Antigravity's PLUGIN_DATA when present, falling back to os.tmpdir().
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDataDirs(env = process.env) {
  const override = (env.AGY_WORKFLOW_HYGIENE_DATA_DIR || "").trim();
  const pluginData = (env.PLUGIN_DATA || "").trim();
  const base = override || pluginData || path.join(os.tmpdir(), "agy-workflow-hygiene");
  return {
    baseDir: base,
    stateDir: path.join(base, "state"),
    requestDir: path.join(base, "requests"),
  };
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
    const parsed = JSON.parse(rawMeta);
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

/**
 * Detect whether a transcript.jsonl belongs to a spawned subagent conversation.
 * @param {string} transcriptPath
 * @returns {boolean}
 */
export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(65536);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) return false;
      const chunk = buf.subarray(0, bytesRead).toString("utf8");
      const firstLine = (chunk.split(/\r?\n/, 1)[0] || "").trim();
      if (!firstLine) return false;
      const ev = JSON.parse(firstLine);
      if (ev?.type === "SYSTEM_MESSAGE" && ev?.source === "SYSTEM") {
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
 * @param {{ surface?: string, brainDir?: string | null, env?: NodeJS.ProcessEnv, homeDir?: string }} [opts]
 * @returns {Array<{ surface: string, dir: string }>}
 */
export function discoverBrainDirs(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const surface = (opts.surface ?? "all").toLowerCase();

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

  if (env.ANTIGRAVITY_APP_DATA_DIR && (surface === "all" || surface === detectSurface({ env }))) {
    add(detectSurface({ env }), path.join(env.ANTIGRAVITY_APP_DATA_DIR, "brain"));
  }

  const geminiRoot = path.join(home, ".gemini");
  const mapping = [
    ["cli", path.join(geminiRoot, "antigravity-cli", "brain")],
    ["ide", path.join(geminiRoot, "antigravity-ide", "brain")],
    ["app", path.join(geminiRoot, "antigravity", "brain")],
  ];

  for (const [surf, dir] of mapping) {
    if (surface === "all" || surface === surf || (surface === "desktop" && surf === "app")) {
      add(surf, dir);
    }
  }
  return candidates;
}
