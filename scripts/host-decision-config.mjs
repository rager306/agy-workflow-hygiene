import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveGeminiConfigDir } from "./host-discovery.mjs";
import { readJsonFileSafe, stripBom } from "./host-io.mjs";

const VALID_DECISION_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_ENV_FILE_BYTES = 64 * 1024;

function isHomeRelativePath(trimmed) {
  return trimmed.startsWith("~/") || trimmed.startsWith("~\\");
}

function resolveHomeFilePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "~") return null;
  if (trimmed.includes("\0")) return null;
  if (isHomeRelativePath(trimmed)) {
    return homeDir ? path.resolve(homeDir, trimmed.slice(2)) : null;
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
}

function parseDoubleQuotedValue(trimmed) {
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

function parseSingleQuotedValue(trimmed) {
  const end = trimmed.indexOf("'", 1);
  return end >= 1 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim();
}

function parseEnvFileValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("'")) return parseSingleQuotedValue(trimmed);
  if (trimmed.startsWith('"')) return parseDoubleQuotedValue(trimmed);
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function readRegularEnvText(resolved) {
  let st;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    return { text: null, status: err?.code === "ENOENT" ? "missing" : "unreadable", mode: null };
  }
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) {
    return { text: null, status: "unreadable", mode: st.mode };
  }
  try {
    return { text: stripBom(fs.readFileSync(resolved, "utf8")), status: "ok", mode: st.mode };
  } catch {
    return { text: null, status: "unreadable", mode: st.mode };
  }
}

function extractVarAssignment(line, varName) {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
  return m && m[1] === varName ? parseEnvFileValue(m[2]) : null;
}

function extractEnvVarFromText(text, varName) {
  let found = "";
  for (const line of text.split(/\r?\n/)) {
    const val = extractVarAssignment(line, varName);
    if (val !== null) found = val;
  }
  return found;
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
  const file = readRegularEnvText(resolved);
  if (file.text === null) {
    return { value: "", path: resolved, status: file.status, mode: file.mode };
  }
  const value = extractEnvVarFromText(file.text, varName);
  return {
    value,
    path: resolved,
    status: value ? "loaded" : "not_found_in_file",
    mode: file.mode,
  };
}

function isPlainObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

function pickSubBlock(raw, key) {
  const val = raw ? raw[key] : null;
  return val && typeof val === "object" ? val : {};
}

function readTrimmedString(obj, key) {
  const val = obj ? obj[key] : null;
  return typeof val === "string" ? val.trim() : "";
}

function resolveOmpAgentDir(env, home) {
  const codingDir = (env.PI_CODING_AGENT_DIR || "").trim();
  if (codingDir) return codingDir;
  const configDir = (env.PI_CONFIG_DIR || "").trim();
  return configDir ? path.join(configDir, "agent") : path.join(home, ".omp", "agent");
}

function readSharedDecisionSource(env, home) {
  const geminiPath = path.join(resolveGeminiConfigDir({ env, homeDir: home }), "decision.json");
  const geminiRaw = readJsonFileSafe(geminiPath);
  if (isPlainObject(geminiRaw)) return { sourcePath: geminiPath, raw: geminiRaw };

  const ompPath = path.join(path.resolve(resolveOmpAgentDir(env, home)), "decision.json");
  const ompRaw = readJsonFileSafe(ompPath);
  if (isPlainObject(ompRaw)) return { sourcePath: ompPath, raw: ompRaw };

  return { sourcePath: null, raw: null };
}

function resolveApiKeyEnvName(raw) {
  const rawEnvName = readTrimmedString(raw, "apiKeyEnv");
  return VALID_DECISION_ENV_NAME_RE.test(rawEnvName) ? rawEnvName : "GEMINI_API_KEY";
}

function resolveEnvFileStatus(rawApiKeyEnvFile, resolvedPath) {
  if (!rawApiKeyEnvFile) return "unset";
  return resolvedPath ? "skipped" : "invalid_path";
}

function resolveDecisionCredentials(raw, env, home) {
  const apiKeyEnv = resolveApiKeyEnvName(raw);
  const rawApiKeyEnvFile = readTrimmedString(raw, "apiKeyEnvFile");
  const envApiKey = readTrimmedString(env, apiKeyEnv);
  const initialPath = rawApiKeyEnvFile ? resolveHomeFilePath(rawApiKeyEnvFile, home) : null;

  if (envApiKey || !rawApiKeyEnvFile) {
    return {
      apiKeyEnv,
      rawApiKeyEnvFile,
      apiKeyEnvFile: initialPath,
      apiKeyEnvFileStatus: resolveEnvFileStatus(rawApiKeyEnvFile, initialPath),
      apiKeySource: envApiKey ? "env" : "none",
      apiKey: envApiKey,
    };
  }
  const fileRes = readEnvVarFromFile(rawApiKeyEnvFile, apiKeyEnv, home);
  return {
    apiKeyEnv,
    rawApiKeyEnvFile,
    apiKeyEnvFile: fileRes.path,
    apiKeyEnvFileStatus: fileRes.status,
    apiKeySource: fileRes.value ? "env_file" : "none",
    apiKey: fileRes.value,
  };
}

function parseSharedTimeout(raw) {
  const val = Number(raw?.timeoutMs);
  if (!Number.isFinite(val)) return null;
  if (val < 300 || val > 30_000) return null;
  return Math.floor(val);
}

function resolveDecisionModel(raw, env) {
  const envModel = readTrimmedString(env, "AGY_DECISION_MODEL") || readTrimmedString(env, "GEMINI_DECISION_MODEL");
  return envModel || readTrimmedString(raw, "model") || "gemini-decision-2";
}

function hasLiteralApiKey(raw) {
  if (!raw) return false;
  return "apiKey" in raw || "api_key" in raw;
}

function resolveHomeDir(opts, env) {
  return opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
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
  const home = resolveHomeDir(opts, env);
  const { sourcePath, raw } = readSharedDecisionSource(env, home);
  const creds = resolveDecisionCredentials(raw, env, home);
  const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : undefined;

  return {
    sourcePath,
    enabled,
    model: resolveDecisionModel(raw, env),
    ...creds,
    hasApiKey: creds.apiKey.length > 0,
    timeoutMs: parseSharedTimeout(raw),
    literalApiKeyIgnored: hasLiteralApiKey(raw),
    seamDecision: pickSubBlock(raw, "seamDecision"),
    postToolFilter: pickSubBlock(raw, "postToolFilter"),
    dreamTriage: pickSubBlock(raw, "dreamTriage"),
    guardrailsGrayZone: pickSubBlock(raw, "guardrailsGrayZone"),
    mailWatcher: pickSubBlock(raw, "mailWatcher"),
    mediaGate: pickSubBlock(raw, "mediaGate"),
    loopJudge: pickSubBlock(raw, "loopJudge"),
  };
}
