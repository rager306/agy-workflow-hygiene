#!/usr/bin/env node
/**
 * Zero-MCP PostToolUse output compressor (`workflow-hygiene`).
 *
 * Uses Antigravity's native `PostToolUse` `overwriteResult` contract (`agy >= 1.5.21`,
 * with `result` payload fixed in `agy 1.5.22`) to fold oversized `run_command` outputs
 * BEFORE they enter model context, persisting the full log to a bounded spill directory
 * under `PLUGIN_DATA` so nothing is lost while eliminating extra `spill_rereads` turns.
 *
 * Always fails open with `{}` on short outputs, older `agy` versions (`result` absent),
 * or any error.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DECISION_FILTER_MIN_CHARS,
  DEFAULT_DECISION_FILTER_THRESHOLD,
  DEFAULT_DECISION_FILTER_TIMEOUT_MS,
  resolvePostToolDecisionEnabled,
  selectHighSalienceMiddleBlocks,
} from "./compress-decision.mjs";
import {
  classifyOutputKind,
  compressToolResult,
  DEFAULT_HEAD_LINES,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_DIAGNOSTIC_LINES,
  DEFAULT_TAIL_LINES,
} from "./compress-formats.mjs";
import {
  installHookWatchdog,
  readBoundedStdinAsync,
  resolveDataDirs,
  resolveGeminiHome,
  resolveSharedSessionId,
  sanitizeConvId,
  stripBom,
  writeFileAtomic,
} from "./host-compat.mjs";

export {
  classifyOutputKind,
  compressToolResult,
  DEFAULT_DECISION_FILTER_MIN_CHARS,
  DEFAULT_DECISION_FILTER_THRESHOLD,
  DEFAULT_DECISION_FILTER_TIMEOUT_MS,
  DEFAULT_HEAD_LINES,
  DEFAULT_MAX_CHARS,
  DEFAULT_MAX_DIAGNOSTIC_LINES,
  DEFAULT_TAIL_LINES,
  resolvePostToolDecisionEnabled,
  selectHighSalienceMiddleBlocks,
};

export const DEFAULT_MAX_SPILLS = 40;
export const MAX_OFFLOAD_READ_BYTES = 4 * 1024 * 1024;

const ALLOWED_TOOLS = new Set(["run_command", "call_mcp_tool"]);
const EAGER_MCP_PREFIX = "mcp_";
const OFFLOAD_FILE_URI_RE =
  /^The tool's output was truncated due to being too long\.\s+You can find the full output in a file at (file:\/\/[^\r\n"'<>]+?\/output\.txt)(?=[.\s"'<>]|$)/i;
const OFFLOAD_LAYOUT_RE = /(?:^|[\\/])brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt$/i;

export function isCompressibleTool(toolName) {
  return ALLOWED_TOOLS.has(toolName) || toolName.startsWith(EAGER_MCP_PREFIX);
}

function parseBoolEnv(raw, fallback = true) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (["0", "false", "no", "off", "disabled"].includes(v)) return false;
  if (["1", "true", "yes", "on", "enabled"].includes(v)) return true;
  return fallback;
}

function parseIntClamped(raw, fallback, min, max) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function readMtimeSafe(fullPath) {
  try {
    return fs.statSync(fullPath).mtimeMs;
  } catch {
    return 0;
  }
}

function pruneSpills(spillDir, maxSpills) {
  try {
    const entries = fs
      .readdirSync(spillDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".log"))
      .map((e) => {
        const full = path.join(spillDir, e.name);
        return { full, mtimeMs: readMtimeSafe(full) };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxSpills)) {
      try {
        fs.rmSync(stale.full, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // best-effort cleanup
  }
}

function persistSpill(spillDir, rawText, payload, maxSpills) {
  try {
    fs.mkdirSync(spillDir, { recursive: true });
    const cid = sanitizeConvId(resolveSharedSessionId(payload) || "session").slice(0, 12) || "session";
    const step = Number.isInteger(payload?.stepIdx) ? payload.stepIdx : 0;
    const hash = crypto.createHash("sha256").update(rawText).digest("hex").slice(0, 8);
    const filePath = path.join(spillDir, `${cid}-step${step}-${hash}.log`);
    writeFileAtomic(filePath, rawText);
    pruneSpills(spillDir, maxSpills);
    return filePath;
  } catch {
    return "";
  }
}

function extractResultString(payload) {
  for (const val of [payload?.result, payload?.toolResult, payload?.output]) {
    if (typeof val === "string" && val.length > 0) return val;
    if (!val || typeof val !== "object") continue;
    for (const k of ["output", "content", "text", "stdout"]) {
      if (typeof val[k] === "string" && val[k].length > 0) return val[k];
    }
  }
  return "";
}

function isPathWithinRoot(candidateReal, rootPath) {
  if (!rootPath) return false;
  try {
    const rootReal = fs.realpathSync(rootPath);
    const rel = path.relative(rootReal, candidateReal);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function resolveTrustedOffloadPath(rawResult) {
  const m = OFFLOAD_FILE_URI_RE.exec(String(rawResult ?? "").trimStart());
  if (!m) return "";
  try {
    return fileURLToPath(m[1].replace(/ /g, "%20")) || "";
  } catch {
    return "";
  }
}

function buildTrustedOffloadRoots(env, opts) {
  const roots = [resolveGeminiHome({ env, homeDir: opts.homeDir })];
  if (env.ANTIGRAVITY_APP_DATA_DIR) roots.push(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR));
  if (opts.trustedOffloadRoot) roots.push(path.resolve(opts.trustedOffloadRoot));
  return roots;
}

function verifyOffloadTarget(filePath, env, opts, payload) {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) return "";
  const real = fs.realpathSync(filePath);
  if (path.basename(real).toLowerCase() !== "output.txt") return "";
  const layoutMatch = OFFLOAD_LAYOUT_RE.exec(real);
  if (!layoutMatch) return "";
  const payloadConvId = String(payload?.conversationId || "").trim();
  if (payloadConvId && layoutMatch[1].toLowerCase() !== payloadConvId.toLowerCase()) return "";
  const st = fs.statSync(real);
  if (!st.isFile() || st.size === 0 || st.size > MAX_OFFLOAD_READ_BYTES) return "";
  if (!buildTrustedOffloadRoots(env, opts).some((root) => isPathWithinRoot(real, root))) return "";
  return real;
}

/**
 * When Antigravity offloads a >10 KiB tool result to `steps/<N>/output.txt` before
 * invoking `PostToolUse`, safely read that trusted spill file so we can surface
 * omitted middle errors directly and prevent extra `spill_rereads` turns.
 */
export function readTrustedAntigravityOffload(rawResult, env = process.env, opts = {}, payload = null) {
  const filePath = resolveTrustedOffloadPath(rawResult);
  if (!filePath) return null;
  try {
    const real = verifyOffloadTarget(filePath, env, opts, payload);
    if (!real) return null;
    return { spillPath: real, rawText: stripBom(fs.readFileSync(real, "utf8")) };
  } catch {
    return null;
  }
}

function resolveSpillPath(offload, sourceText, payload, env, opts) {
  if (offload?.spillPath) return offload.spillPath;
  const maxSpills = parseIntClamped(env.AGY_POSTTOOL_MAX_SPILLS, DEFAULT_MAX_SPILLS, 5, 200);
  const spillDir =
    opts.spillDir ||
    String(env.AGY_POSTTOOL_SPILL_DIR || "").trim() ||
    path.join(resolveDataDirs(env).baseDir, "spills");
  return persistSpill(spillDir, sourceText, payload, maxSpills);
}

function prepareCompressionContext(payload, env, opts) {
  if (!parseBoolEnv(env.AGY_POSTTOOL_COMPRESS, true)) return null;
  const toolName = String(payload?.toolCall?.name || "").trim();
  if (toolName && !isCompressibleTool(toolName)) return null;

  const inlineResult = extractResultString(payload);
  if (!inlineResult) return null;

  const maxChars = parseIntClamped(env.AGY_POSTTOOL_MAX_CHARS, DEFAULT_MAX_CHARS, 2_000, 100_000);
  const offload = readTrustedAntigravityOffload(inlineResult, env, opts, payload);
  const sourceText = offload ? offload.rawText : inlineResult;
  if (sourceText.length <= maxChars) return null;

  return {
    toolName,
    sourceText,
    maxChars,
    headLines: parseIntClamped(env.AGY_POSTTOOL_HEAD_LINES, DEFAULT_HEAD_LINES, 5, 200),
    tailLines: parseIntClamped(env.AGY_POSTTOOL_TAIL_LINES, DEFAULT_TAIL_LINES, 5, 200),
    spillPath: resolveSpillPath(offload, sourceText, payload, env, opts),
  };
}

function formatHookOverwrite(ctx, decisionBlocks) {
  const compressed = compressToolResult(ctx.sourceText, {
    maxChars: ctx.maxChars,
    headLines: ctx.headLines,
    tailLines: ctx.tailLines,
    spillPath: ctx.spillPath,
    ...(decisionBlocks ? { decisionBlocks } : {}),
  });
  return compressed ? { overwriteResult: compressed } : {};
}

export function handlePostToolUse(payload, env = process.env, opts = {}) {
  try {
    const ctx = prepareCompressionContext(payload, env, opts);
    return ctx ? formatHookOverwrite(ctx, null) : {};
  } catch {
    return {};
  }
}

function computeDecisionTimeoutOpts(opts) {
  const remainingMs = Number.isFinite(opts.deadlineAt) ? Math.floor(opts.deadlineAt - Date.now() - 400) : null;
  if (remainingMs !== null && remainingMs < 400) return null;
  if (remainingMs === null) return {};
  const requestedTimeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_DECISION_FILTER_TIMEOUT_MS;
  return { timeoutMs: Math.min(requestedTimeout, remainingMs) };
}

async function maybeSelectDecisionBlocks(ctx, payload, env, opts) {
  const minChars = parseIntClamped(
    env.AGY_POSTTOOL_DECISION_MIN_CHARS,
    DEFAULT_DECISION_FILTER_MIN_CHARS,
    4_000,
    200_000,
  );
  if (ctx.sourceText.length < minChars) return [];
  if (classifyOutputKind(ctx.sourceText) !== "log") return [];
  if (!resolvePostToolDecisionEnabled(env, opts)) return [];
  const timeoutOpts = computeDecisionTimeoutOpts(opts);
  if (!timeoutOpts) return [];

  return selectHighSalienceMiddleBlocks(ctx.sourceText, env, {
    ...opts,
    ...timeoutOpts,
    maxChars: ctx.maxChars,
    headLines: ctx.headLines,
    tailLines: ctx.tailLines,
    toolName: ctx.toolName,
    cmdHint: payload?.toolCall?.args?.CommandLine || "",
  });
}

export async function handlePostToolUseAsync(payload, env = process.env, opts = {}) {
  try {
    const ctx = prepareCompressionContext(payload, env, opts);
    if (!ctx) return {};
    const decisionBlocks = await maybeSelectDecisionBlocks(ctx, payload, env, opts);
    return formatHookOverwrite(ctx, decisionBlocks);
  } catch {
    return {};
  }
}

async function readStdinPayloadAsync() {
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function runCli() {
  const deadlineAt = Date.now() + 4_500;
  const stopWatchdog = installHookWatchdog(4_500, "{}");
  try {
    const payload = await readStdinPayloadAsync();
    const out = await handlePostToolUseAsync(payload, process.env, { deadlineAt });
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write("{}");
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
