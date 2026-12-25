#!/usr/bin/env node
/**
 * Cross-platform Antigravity `PreToolUse` cache-warmth guard for `enter_plan_mode`.
 *
 * Only registered for `matcher: "enter_plan_mode"` (0 ms overhead on `run_command`,
 * `edit_file`, `read_file`, and all other tools). Before `enter_plan_mode` executes
 * and busts the prompt cache prefix in high-context sessions (`>= 150K` active tokens),
 * emits `{ decision: "ask", reason }` so the user can choose inline planning or `/ce-plan`
 * instead. Always exits `0` with an explicit JSON `decision` (`"allow"` on passthrough,
 * disabled env, missing transcript, or any error).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConvState } from "./herdr-metrics.mjs";
import {
  installHookWatchdog,
  isSubagentPayload,
  readBoundedStdinAsync,
  readPluginVersion,
  resolveDataDirs,
  resolveSharedSessionId,
  stripBom,
} from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const DEFAULT_PLAN_MODE_PRE_THRESHOLD = 150_000;
const TAIL_BYTES = 64 * 1024;
const DISABLED_VALUES = new Set(["0", "off", "false", "disabled"]);

function isDisabledEnv(val) {
  return DISABLED_VALUES.has(
    String(val ?? "")
      .trim()
      .toLowerCase(),
  );
}

function parseThreshold(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 10_000 ? n : DEFAULT_PLAN_MODE_PRE_THRESHOLD;
}

function readFdSlice(fd, start, readSize) {
  const buf = Buffer.alloc(readSize);
  let bytesRead = 0;
  while (bytesRead < readSize) {
    const n = fs.readSync(fd, buf, bytesRead, readSize - bytesRead, start + bytesRead);
    if (n <= 0) break;
    bytesRead += n;
  }
  return buf.subarray(0, bytesRead).toString("utf8");
}

function readTailChunk(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size === 0) return "";
  const readSize = Math.min(st.size, TAIL_BYTES);
  const start = st.size - readSize;
  const fd = fs.openSync(filePath, "r");
  let text;
  try {
    text = readFdSlice(fd, start, readSize);
  } finally {
    fs.closeSync(fd);
  }
  if (start === 0) return stripBom(text);
  const nl = text.indexOf("\n");
  return nl >= 0 ? text.slice(nl + 1) : "";
}

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractTokensFromLines(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const ev = parseJsonLine(lines[i]);
    if (!ev) continue;
    if (ev.type === "CHECKPOINT") return 0;
    if (ev.type === "PLANNER_RESPONSE") {
      return Number(ev.input_tokens || 0) + Number(ev.cache_read_tokens || 0);
    }
  }
  return null;
}

function readLatestTokensFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    return extractTokensFromLines(readTailChunk(transcriptPath).split(/\r?\n/));
  } catch {
    return null;
  }
}

function readSavedConvTokens(convId, env) {
  if (!convId) return 0;
  try {
    const { stateDir } = resolveDataDirs(env);
    const saved = loadConvState(stateDir, convId);
    const tok = Number(saved?.transcript_cursor?.active_tokens ?? saved?.active_tokens ?? 0);
    return Number.isFinite(tok) && tok > 0 ? tok : 0;
  } catch {
    return 0;
  }
}

function resolveFallbackConvId(payload) {
  const direct = String(payload?.conversationId || "").trim();
  if (direct) return direct;
  return isSubagentPayload(payload) ? "" : String(resolveSharedSessionId(payload) || "").trim();
}

function resolveActiveTokens(payload, env) {
  const fromTranscript = readLatestTokensFromTranscript(String(payload?.transcriptPath || "").trim());
  if (fromTranscript !== null) return fromTranscript;
  return readSavedConvTokens(resolveFallbackConvId(payload), env);
}

function formatPlanModeAskReason(activeTokens) {
  const tokK = Math.round(activeTokens / 1000);
  return (
    `[Cache-Warmth Guard] enter_plan_mode at ~${tokK}K active tokens invalidates the cached prompt prefix ` +
    `(workflow-hygiene@${PLUGIN_VERSION}, R8). Prefer inline planning or /ce-plan; approve only if you intentionally want a Plan Mode switch.`
  );
}

export function handlePlanModePreToolUse(payload, env = process.env) {
  if (isDisabledEnv(env.AGY_PLAN_MODE_GUARD)) return { decision: "allow" };
  const toolName = String(payload?.toolCall?.name || "").trim();
  if (toolName && toolName !== "enter_plan_mode") return { decision: "allow" };

  const activeTokens = resolveActiveTokens(payload, env);
  if (activeTokens < parseThreshold(env.AGY_PLAN_MODE_CACHE_THRESHOLD)) return { decision: "allow" };
  return { decision: "ask", reason: formatPlanModeAskReason(activeTokens) };
}

function parseStdinPayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  return parsed && typeof parsed === "object" ? parsed : {};
}

export async function runCli() {
  const allowJson = `${JSON.stringify({ decision: "allow" })}\n`;
  const stopWatchdog = installHookWatchdog(4_500, allowJson);
  try {
    const payload = parseStdinPayload(await readBoundedStdinAsync());
    process.stdout.write(`${JSON.stringify(handlePlanModePreToolUse(payload, process.env))}\n`);
    return 0;
  } catch {
    process.stdout.write(allowJson);
    return 0;
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
