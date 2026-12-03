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
  readPluginVersion,
  resolveDataDirs,
  resolveSharedSessionId,
  sanitizeConvId,
  stripBom,
  writeFileAtomic,
} from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const DEFAULT_MAX_CHARS = 12_000;
export const DEFAULT_HEAD_LINES = 40;
export const DEFAULT_TAIL_LINES = 30;
export const DEFAULT_MAX_DIAGNOSTIC_LINES = 25;
export const DEFAULT_MAX_SPILLS = 40;

const DIAGNOSTIC_LINE_RE =
  /(?:^|\b)(?:[A-Za-z]*error(?:\[|:|\s)|failed|failure|panic|exception|fatal|traceback|command exited with code [1-9]\d*|not ok \d+|test result:\s*FAILED|FAIL\b|ERR!)/i;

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

function pruneSpills(spillDir, maxSpills) {
  try {
    const entries = fs
      .readdirSync(spillDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".log"))
      .map((e) => {
        const full = path.join(spillDir, e.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxSpills)) {
      try {
        fs.rmSync(stale.full, { force: true });
      } catch {}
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

export function compressToolResult(rawText, opts = {}) {
  const text = String(rawText ?? "");
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  if (text.length <= maxChars) return null;

  const headLines = opts.headLines ?? DEFAULT_HEAD_LINES;
  const tailLines = opts.tailLines ?? DEFAULT_TAIL_LINES;
  const maxDiag = opts.maxDiagnosticLines ?? DEFAULT_MAX_DIAGNOSTIC_LINES;
  const spillPath = opts.spillPath || "";
  const lines = text.split(/\r?\n/);

  let body;
  if (lines.length <= 6) {
    const headBudget = Math.max(400, Math.floor(maxChars * 0.45));
    const tailBudget = Math.max(200, Math.floor(maxChars * 0.25));
    const omitted = Math.max(0, text.length - headBudget - tailBudget);
    body = `${text.slice(0, headBudget)}\n... [${omitted.toLocaleString()} chars omitted] ...\n${text.slice(-tailBudget)}`;
  } else {
    const hardCap = Math.max(1500, Math.floor(maxChars * 0.85));
    const headMaxChars = Math.max(300, Math.floor(hardCap * 0.3));
    const tailMaxChars = Math.max(300, Math.floor(hardCap * 0.25));
    const headLimit = Math.min(headLines, lines.length);

    // 1. Select head and tail lines within char budgets FIRST
    const keptHead = [];
    let headChars = 0;
    for (let i = 0; i < headLimit; i += 1) {
      const hl = lines[i];
      if (headChars + hl.length + 1 > headMaxChars && keptHead.length > 0) break;
      keptHead.push(hl);
      headChars += hl.length + 1;
    }

    const tailFloor = Math.max(keptHead.length, lines.length - tailLines);
    const keptTail = [];
    let tailChars = 0;
    for (let i = lines.length - 1; i >= tailFloor; i -= 1) {
      const tl = lines[i];
      if (tailChars + tl.length + 1 > tailMaxChars && keptTail.length > 0) break;
      keptTail.push(tl);
      tailChars += tl.length + 1;
    }
    keptTail.reverse();

    // 2. Scan the EXACT omitted middle range [omittedStart, omittedEnd) so no errors are ever dropped
    const omittedStart = keptHead.length;
    const omittedEnd = lines.length - keptTail.length;
    const diagCap = Math.max(400, hardCap - headChars - tailChars - 120);
    const keptDiag = [];
    const seenDiag = new Set();
    let diagChars = 0;
    for (let i = omittedStart; i < omittedEnd; i += 1) {
      const ln = lines[i];
      if (!DIAGNOSTIC_LINE_RE.test(ln)) continue;
      const trimmed = ln.trim();
      if (!trimmed || seenDiag.has(trimmed)) continue;
      seenDiag.add(trimmed);
      const clipped = ln.length > 260 ? `${ln.slice(0, 257)}...` : ln;
      const entry = `L${i + 1}: ${clipped}`;
      if (diagChars + entry.length + 1 > diagCap && keptDiag.length > 0) break;
      keptDiag.push(entry);
      diagChars += entry.length + 1;
      if (keptDiag.length >= maxDiag) break;
    }

    const actualOmitted = Math.max(0, omittedEnd - omittedStart);
    const parts = [keptHead.join("\n")];
    if (actualOmitted > 0) {
      parts.push(`\n... [${actualOmitted.toLocaleString()} middle lines omitted] ...`);
      if (keptDiag.length > 0) {
        parts.push(`[Key diagnostic lines (${keptDiag.length})]\n${keptDiag.join("\n")}`);
      }
    }
    if (keptTail.length > 0) {
      parts.push(`\n[Tail (${keptTail.length} lines)]\n${keptTail.join("\n")}`);
    }
    body = parts.join("\n");
  }

  const savedPct = Math.max(0, Math.round((1 - body.length / text.length) * 100));
  const spillNote = spillPath ? ` Full log: ${spillPath}` : "";
  const header = `[Compressed by workflow-hygiene@${PLUGIN_VERSION}: ${text.length.toLocaleString()} chars / ${lines.length.toLocaleString()} lines -> ${body.length.toLocaleString()} chars (-${savedPct}%).${spillNote}]`;
  const finalText = `${header}\n${body}`;

  // Never overwrite unless we actually achieve meaningful reduction (>= 15%)
  if (finalText.length >= Math.floor(text.length * 0.85)) return null;
  return finalText;
}

export function handlePostToolUse(payload, env = process.env, opts = {}) {
  try {
    if (!parseBoolEnv(env.AGY_POSTTOOL_COMPRESS, true)) return {};
    const toolName = String(payload?.toolCall?.name || "").trim();
    if (toolName && toolName !== "run_command") return {};

    const rawResult =
      typeof payload?.result === "string"
        ? payload.result
        : typeof payload?.toolResult === "string"
          ? payload.toolResult
          : "";
    if (!rawResult) return {};

    const maxChars = parseIntClamped(env.AGY_POSTTOOL_MAX_CHARS, DEFAULT_MAX_CHARS, 2_000, 100_000);
    if (rawResult.length <= maxChars) return {};

    const headLines = parseIntClamped(env.AGY_POSTTOOL_HEAD_LINES, DEFAULT_HEAD_LINES, 5, 200);
    const tailLines = parseIntClamped(env.AGY_POSTTOOL_TAIL_LINES, DEFAULT_TAIL_LINES, 5, 200);
    const maxSpills = parseIntClamped(env.AGY_POSTTOOL_MAX_SPILLS, DEFAULT_MAX_SPILLS, 5, 200);

    const spillDir =
      opts.spillDir ||
      String(env.AGY_POSTTOOL_SPILL_DIR || "").trim() ||
      path.join(resolveDataDirs(env).baseDir, "spills");
    const spillPath = persistSpill(spillDir, rawResult, payload, maxSpills);
    const compressed = compressToolResult(rawResult, {
      maxChars,
      headLines,
      tailLines,
      spillPath,
    });
    if (!compressed) return {};
    return { overwriteResult: compressed };
  } catch {
    return {};
  }
}

function readStdinPayload() {
  try {
    const raw = stripBom(fs.readFileSync(0, "utf8")).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function runCli() {
  try {
    const payload = readStdinPayload();
    const out = handlePostToolUse(payload, process.env);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write("{}");
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
