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
  installHookWatchdog,
  loadSharedDecisionConfig,
  readBoundedStdinAsync,
  readPluginVersion,
  resolveDataDirs,
  resolveGeminiHome,
  resolveSharedSessionId,
  sanitizeConvId,
  stripBom,
  writeFileAtomic,
} from "./host-compat.mjs";
import { DEFAULT_DECISIONS_URL, DEFAULT_SEAM_MODEL, redactForDecision } from "./seam-decision.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

// Keep default strictly below Antigravity's 10,240-byte offload cliff so inline
// results AND offloaded `steps/*/output.txt` previews get compressed cleanly.
export const DEFAULT_MAX_CHARS = 6_000;
export const DEFAULT_DECISION_FILTER_MIN_CHARS = 12_288;
export const DEFAULT_DECISION_FILTER_TIMEOUT_MS = 2_500;
export const DEFAULT_DECISION_FILTER_THRESHOLD = 0.65;
export const DEFAULT_HEAD_LINES = 35;
export const DEFAULT_TAIL_LINES = 25;
export const DEFAULT_MAX_DIAGNOSTIC_LINES = 25;
export const DEFAULT_MAX_SPILLS = 40;
export const MAX_OFFLOAD_READ_BYTES = 4 * 1024 * 1024;

const ALLOWED_TOOLS = new Set(["run_command", "call_mcp_tool"]);
const EAGER_MCP_PREFIX = "mcp_";

export function isCompressibleTool(toolName) {
  return ALLOWED_TOOLS.has(toolName) || toolName.startsWith(EAGER_MCP_PREFIX);
}
const OFFLOAD_FILE_URI_RE =
  /^The tool's output was truncated due to being too long\.\s+You can find the full output in a file at (file:\/\/[^\r\n"'<>]+?\/output\.txt)(?=[.\s"'<>]|$)/i;
const OFFLOAD_LAYOUT_RE = /(?:^|[\\/])brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt$/i;

const DIAGNOSTIC_LINE_RE =
  /(?:^|\b)(?:[A-Za-z]*error(?:\[|:|\s)|failed|failure|panic|exception|fatal|traceback|command exited with code [1-9]\d*|not ok \d+|test result:\s*FAILED|FAIL\b|ERR!)/i;
const PRIORITY_JSON_KEYS = new Set([
  "error",
  "errors",
  "status",
  "ok",
  "message",
  "code",
  "total",
  "count",
  "summary",
  "verdict",
  "conclusion",
  "start",
  "end",
]);

function activeFenceAt(lines, endIdx) {
  let openFence = "";
  const limit = Math.min(endIdx, lines.length);
  for (let i = 0; i < limit; i += 1) {
    const m = /^(`{3,}|~{3,})/.exec(String(lines[i] || "").trim());
    if (!m) continue;
    if (!openFence) openFence = m[1][0].repeat(m[1].length);
    else if (m[1][0] === openFence[0] && m[1].length >= openFence.length) openFence = "";
  }
  return openFence;
}

function closeOpenCodeFence(text, initialFence = "") {
  let openFence = initialFence;
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = /^(`{3,}|~{3,})/.exec(line.trim());
    if (!m) continue;
    if (!openFence) openFence = m[1][0].repeat(m[1].length);
    else if (m[1][0] === openFence[0] && m[1].length >= openFence.length) openFence = "";
  }
  const body = initialFence ? `${initialFence}\n${text}` : text;
  return openFence ? `${body}\n${openFence}` : body;
}

export function classifyOutputKind(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "flat";
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // fall through
    }
  }
  if (/^diff --git /m.test(trimmed) || (/^--- a\//m.test(trimmed) && /^\+\+\+ b\//m.test(trimmed))) {
    return "diff";
  }
  if (!DIAGNOSTIC_LINE_RE.test(trimmed)) {
    let openFence = "";
    let h1Count = 0;
    let subHeadingCount = 0;
    for (const line of trimmed.split(/\r?\n/)) {
      const t = line.trim();
      const fm = /^(`{3,}|~{3,})/.exec(t);
      if (fm) {
        if (!openFence) openFence = fm[1][0].repeat(fm[1].length);
        else if (fm[1][0] === openFence[0] && fm[1].length >= openFence.length) openFence = "";
        continue;
      }
      if (openFence) continue;
      if (/^#{2,4}\s+\S/.test(line)) subHeadingCount += 1;
      else if (/^#\s+\S/.test(line)) h1Count += 1;
    }
    if (subHeadingCount >= 2 && h1Count + subHeadingCount >= 3) {
      return "markdown";
    }
  }
  return "log";
}

function summarizeJsonValue(val, depth = 0, maxItems = 3) {
  if (val === null || typeof val === "boolean" || typeof val === "number") return val;
  if (typeof val === "string") {
    if (val.length <= 160) return val;
    const omitted = val.length - 120;
    return `${val.slice(0, 80)}... [${omitted} chars omitted] ...${val.slice(-40)}`;
  }
  if (Array.isArray(val)) {
    if (depth >= 2) return `[Array(${val.length})]`;
    const sample = val.slice(0, maxItems).map((item) => summarizeJsonValue(item, depth + 1, 2));
    if (val.length > maxItems) sample.push(`... (+${val.length - maxItems} more items)`);
    return sample;
  }
  if (typeof val === "object") {
    const keys = Object.keys(val);
    if (depth >= 2)
      return `{Object(${keys.length} keys: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""})}`;
    const ordered = [
      ...keys.filter((k) => PRIORITY_JSON_KEYS.has(k.toLowerCase())),
      ...keys.filter((k) => !PRIORITY_JSON_KEYS.has(k.toLowerCase())),
    ];
    const limit = depth === 0 ? 18 : 10;
    const out = {};
    for (const k of ordered.slice(0, limit)) {
      out[k] = summarizeJsonValue(val[k], depth + 1, depth === 0 ? 3 : 2);
    }
    if (ordered.length > limit) {
      out._omittedKeys = `${ordered.length - limit} more keys`;
    }
    return out;
  }
  return String(val);
}

function compressJsonPayload(text, maxChars) {
  try {
    const parsed = JSON.parse(text.trim());
    const skeleton = summarizeJsonValue(parsed, 0, 3);
    const rendered = JSON.stringify(skeleton, null, 2);
    const budget = Math.max(1200, Math.floor(maxChars * 0.85));
    if (rendered.length <= budget) {
      return `[JSON skeleton]\n${rendered}`;
    }
    const compact = JSON.stringify(skeleton);
    if (compact.length <= budget) {
      return `[JSON skeleton]\n${compact}`;
    }
    const headB = Math.max(400, Math.floor(budget * 0.6));
    const tailB = Math.max(200, Math.floor(budget * 0.3));
    const omitted = Math.max(0, compact.length - headB - tailB);
    return `[JSON skeleton]\n${compact.slice(0, headB)}\n... [${omitted.toLocaleString("en-US")} chars omitted] ...\n${compact.slice(-tailB)}`;
  } catch {
    return null;
  }
}

function compressDiffPayload(lines, maxChars) {
  const budget = Math.max(1500, Math.floor(maxChars * 0.85));
  const files = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (ln.startsWith("diff --git ")) {
      current = { header: ln, lineNo: i + 1, added: 0, removed: 0, hunks: [], sample: [] };
      files.push(current);
    } else if (!current && ln.startsWith("+++ b/")) {
      current = { header: ln, lineNo: i + 1, added: 0, removed: 0, hunks: [], sample: [] };
      files.push(current);
    } else if (current) {
      if (ln.startsWith("@@ ")) {
        if (current.hunks.length < 4) current.hunks.push(ln.slice(0, 120));
      } else if (ln.startsWith("+") && !ln.startsWith("+++")) {
        current.added += 1;
        if (current.sample.length < 6) current.sample.push(ln.slice(0, 140));
      } else if (ln.startsWith("-") && !ln.startsWith("---")) {
        current.removed += 1;
        if (current.sample.length < 6) current.sample.push(ln.slice(0, 140));
      }
    }
  }
  if (files.length === 0) return null;
  const out = [`[Diff digest: ${files.length} file(s)]`];
  let used = out[0].length;
  for (const f of files) {
    const blockLines = [`L${f.lineNo}: ${f.header} (+${f.added}/-${f.removed})`];
    for (const h of f.hunks) blockLines.push(`  ${h}`);
    for (const s of f.sample.slice(0, 4)) blockLines.push(`  ${s}`);
    const block = blockLines.join("\n");
    if (used + block.length + 1 > budget) {
      out.push(`... [+${files.length - (out.length - 1)} more file(s) omitted; inspect full log]`);
      break;
    }
    out.push(block);
    used += block.length + 1;
  }
  return out.join("\n");
}

function compressMarkdownPayload(lines, maxChars) {
  const budget = Math.max(1200, Math.floor(maxChars * 0.8));
  const outlineCap = Math.max(300, Math.floor(budget * 0.4));
  const headings = [];
  let outlineChars = 0;
  let openFence = "";
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    const fm = /^(`{3,}|~{3,})/.exec(t);
    if (fm) {
      if (!openFence) openFence = fm[1][0].repeat(fm[1].length);
      else if (fm[1][0] === openFence[0] && fm[1].length >= openFence.length) openFence = "";
      continue;
    }
    if (openFence) continue;
    if (/^#{1,4}\s+\S/.test(lines[i])) {
      const entry = `L${i + 1}: ${t.slice(0, 100)}`;
      if (outlineChars + entry.length + 1 > outlineCap && headings.length > 0) break;
      headings.push(entry);
      outlineChars += entry.length + 1;
      if (headings.length >= 25) break;
    }
  }
  const outline = `[Markdown outline (${headings.length} headings)]\n${headings.join("\n")}`;
  const remaining = Math.max(250, budget - outline.length - 60);
  const headCap = Math.floor(remaining * 0.6);
  const tailCap = Math.floor(remaining * 0.35);
  const head = [];
  let hc = 0;
  for (let i = 0; i < Math.min(25, lines.length); i += 1) {
    if (hc + lines[i].length + 1 > headCap && head.length > 0) break;
    head.push(lines[i]);
    hc += lines[i].length + 1;
  }
  const tail = [];
  let tc = 0;
  let tailStartIdx = lines.length;
  for (let i = lines.length - 1; i >= Math.max(head.length, lines.length - 15); i -= 1) {
    if (tc + lines[i].length + 1 > tailCap && tail.length > 0) break;
    tail.push(lines[i]);
    tc += lines[i].length + 1;
    tailStartIdx = i;
  }
  tail.reverse();
  const tailFence = activeFenceAt(lines, tailStartIdx);
  return `${outline}\n\n[Head]\n${closeOpenCodeFence(head.join("\n"))}\n\n[Tail]\n${closeOpenCodeFence(tail.join("\n"), tailFence)}`;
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
  const kind = classifyOutputKind(text);

  let body = null;
  if (kind === "json") {
    body = compressJsonPayload(text, maxChars);
  } else if (kind === "diff") {
    body = compressDiffPayload(lines, maxChars);
  } else if (kind === "markdown") {
    body = compressMarkdownPayload(lines, maxChars);
  }

  if (!body && lines.length <= 6) {
    const headBudget = Math.max(400, Math.floor(maxChars * 0.45));
    const tailBudget = Math.max(200, Math.floor(maxChars * 0.25));
    const omitted = Math.max(0, text.length - headBudget - tailBudget);
    body = `${text.slice(0, headBudget)}\n... [${omitted.toLocaleString("en-US")} chars omitted] ...\n${text.slice(-tailBudget)}`;
  } else if (!body) {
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
    const parts = [closeOpenCodeFence(keptHead.join("\n"))];
    if (actualOmitted > 0) {
      parts.push(`\n... [${actualOmitted.toLocaleString("en-US")} middle lines omitted] ...`);
      if (keptDiag.length > 0) {
        parts.push(`[Key diagnostic lines (${keptDiag.length})]\n${keptDiag.join("\n")}`);
      }
      if (Array.isArray(opts.decisionBlocks) && opts.decisionBlocks.length > 0) {
        const blockBudget = Math.max(0, hardCap - headChars - tailChars - diagChars - 180);
        const fittedBlocks = [];
        let blockChars = 0;
        for (const blk of opts.decisionBlocks) {
          const textBlk = String(blk || "");
          if (!textBlk) continue;
          if (blockChars + textBlk.length + 5 > blockBudget) {
            if (fittedBlocks.length === 0 && blockBudget >= 140) {
              fittedBlocks.push(`${textBlk.slice(0, blockBudget - 4)}...`);
            }
            break;
          }
          fittedBlocks.push(textBlk);
          blockChars += textBlk.length + 5;
        }
        if (fittedBlocks.length > 0) {
          parts.push(`[Key middle blocks (Decision 2, ${fittedBlocks.length})]\n${fittedBlocks.join("\n---\n")}`);
        }
      }
    }
    if (keptTail.length > 0) {
      const tailFence = activeFenceAt(lines, omittedEnd);
      parts.push(`\n[Tail (${keptTail.length} lines)]\n${closeOpenCodeFence(keptTail.join("\n"), tailFence)}`);
    }
    body = parts.join("\n");
  }

  const savedPct = Math.max(0, Math.round((1 - body.length / text.length) * 100));
  const spillNote = spillPath ? ` Full log: ${spillPath}` : "";
  const header = `[Compressed by workflow-hygiene@${PLUGIN_VERSION}: ${text.length.toLocaleString("en-US")} chars / ${lines.length.toLocaleString("en-US")} lines -> ${body.length.toLocaleString("en-US")} chars (-${savedPct}%).${spillNote}]`;
  const finalText = `${header}\n${body}`;

  // Never overwrite unless we actually achieve meaningful reduction (>= 15%)
  if (finalText.length >= Math.floor(text.length * 0.85)) return null;
  return finalText;
}

function extractResultString(payload) {
  for (const val of [payload?.result, payload?.toolResult, payload?.output]) {
    if (typeof val === "string" && val.length > 0) return val;
    if (val && typeof val === "object") {
      for (const k of ["output", "content", "text", "stdout"]) {
        if (typeof val[k] === "string" && val[k].length > 0) return val[k];
      }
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

/**
 * When Antigravity offloads a >10 KiB tool result to `steps/<N>/output.txt` before
 * invoking `PostToolUse`, safely read that trusted spill file (anchored preamble,
 * non-symlink, matching `brain/<convId>/.system_generated/steps/<N>/output.txt`
 * under `.gemini` or `ANTIGRAVITY_APP_DATA_DIR`, <= 4 MiB) so we can surface
 * omitted middle errors directly and prevent extra `spill_rereads` turns.
 */
export function readTrustedAntigravityOffload(rawResult, env = process.env, opts = {}, payload = null) {
  const m = OFFLOAD_FILE_URI_RE.exec(String(rawResult ?? "").trimStart());
  if (!m) return null;
  let filePath;
  try {
    const safeUri = m[1].replace(/ /g, "%20");
    filePath = fileURLToPath(safeUri);
  } catch {
    return null;
  }
  if (!filePath) return null;
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;

    const real = fs.realpathSync(filePath);
    if (path.basename(real).toLowerCase() !== "output.txt") return null;
    const layoutMatch = OFFLOAD_LAYOUT_RE.exec(real);
    if (!layoutMatch) return null;

    const payloadConvId = String(payload?.conversationId || "").trim();
    if (payloadConvId && layoutMatch[1].toLowerCase() !== payloadConvId.toLowerCase()) {
      return null;
    }

    const st = fs.statSync(real);
    if (!st.isFile() || st.size === 0 || st.size > MAX_OFFLOAD_READ_BYTES) return null;

    const trustedRoots = [resolveGeminiHome({ env, homeDir: opts.homeDir })];
    if (env.ANTIGRAVITY_APP_DATA_DIR) trustedRoots.push(path.resolve(env.ANTIGRAVITY_APP_DATA_DIR));
    if (opts.trustedOffloadRoot) trustedRoots.push(path.resolve(opts.trustedOffloadRoot));
    if (!trustedRoots.some((root) => isPathWithinRoot(real, root))) return null;

    return {
      spillPath: real,
      rawText: stripBom(fs.readFileSync(real, "utf8")),
    };
  } catch {
    return null;
  }
}

export function handlePostToolUse(payload, env = process.env, opts = {}) {
  try {
    if (!parseBoolEnv(env.AGY_POSTTOOL_COMPRESS, true)) return {};
    const toolName = String(payload?.toolCall?.name || "").trim();
    if (toolName && !isCompressibleTool(toolName)) return {};

    const inlineResult = extractResultString(payload);
    if (!inlineResult) return {};

    const maxChars = parseIntClamped(env.AGY_POSTTOOL_MAX_CHARS, DEFAULT_MAX_CHARS, 2_000, 100_000);
    const offload = readTrustedAntigravityOffload(inlineResult, env, opts, payload);
    const sourceText = offload ? offload.rawText : inlineResult;
    if (sourceText.length <= maxChars) return {};

    const headLines = parseIntClamped(env.AGY_POSTTOOL_HEAD_LINES, DEFAULT_HEAD_LINES, 5, 200);
    const tailLines = parseIntClamped(env.AGY_POSTTOOL_TAIL_LINES, DEFAULT_TAIL_LINES, 5, 200);
    const maxSpills = parseIntClamped(env.AGY_POSTTOOL_MAX_SPILLS, DEFAULT_MAX_SPILLS, 5, 200);

    let spillPath = offload ? offload.spillPath : "";
    if (!spillPath) {
      const spillDir =
        opts.spillDir ||
        String(env.AGY_POSTTOOL_SPILL_DIR || "").trim() ||
        path.join(resolveDataDirs(env).baseDir, "spills");
      spillPath = persistSpill(spillDir, sourceText, payload, maxSpills);
    }

    const compressed = compressToolResult(sourceText, {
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

export function resolvePostToolDecisionEnabled(env = process.env, opts = {}) {
  const raw = String(env?.AGY_POSTTOOL_DECISION_FILTER ?? "")
    .trim()
    .toLowerCase();
  if (raw) {
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
  }
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  return shared.postToolFilter?.enabled === true;
}

/**
 * Opt-in `gemini-decision-2` middle-block survival filter for >12 KiB log outputs.
 * Splits the omitted middle region into up to 20 redacted blocks and scores them in
 * one zero-output-token prefill pass to preserve high-signal middle context and cut
 * `spill_rereads`. Always fails open (`[]`) on error, timeout, or missing key.
 */
export async function selectHighSalienceMiddleBlocks(sourceText, env = process.env, opts = {}) {
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const apiKey = Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (!apiKey || typeof fetchFn !== "function") return [];

  const lines = String(sourceText ?? "").split(/\r?\n/);
  const headSkip = Math.min(opts.headLines ?? DEFAULT_HEAD_LINES, lines.length);
  const tailSkip = Math.min(opts.tailLines ?? DEFAULT_TAIL_LINES, Math.max(0, lines.length - headSkip));
  const midStart = headSkip;
  const midEnd = Math.max(midStart, lines.length - tailSkip);
  const midCount = midEnd - midStart;
  if (midCount < 16) return [];

  const maxBlocks = 20;
  const blockSize = Math.max(8, Math.ceil(midCount / maxBlocks));
  const blocks = [];
  for (let i = midStart; i < midEnd && blocks.length < maxBlocks; i += blockSize) {
    const end = Math.min(midEnd, i + blockSize);
    const sliceText = lines.slice(i, end).join("\n");
    const digest = redactForDecision(sliceText).replace(/\s+/g, " ").trim().slice(0, 320);
    if (!digest) continue;
    blocks.push({
      id: `b${blocks.length + 1}`,
      startLine: i + 1,
      endLine: end,
      raw: sliceText,
      digest,
    });
  }
  if (blocks.length === 0) return [];

  const toolName = String(opts.toolName || "run_command");
  const cmdHint = opts.cmdHint ? ` (${redactForDecision(String(opts.cmdHint)).slice(0, 80)})` : "";
  const input = [
    `Tool output middle blocks from ${toolName}${cmdHint}:`,
    ...blocks.map((b) => `[${b.id} L${b.startLine}-L${b.endLine}] ${b.digest}`),
  ].join("\n");

  const questions = {};
  for (const b of blocks) {
    questions[`keep_${b.id}`] = {
      type: "noul",
      instructions: `Does middle block ${b.id} (L${b.startLine}-L${b.endLine}) contain critical non-redundant details, warnings, test assertions, schema definitions, or actionable findings that an engineer would need to re-read the spill file for if omitted?`,
      criteria: {
        true_description:
          "Contains unique errors, warnings, concrete failures, key metrics, or actionable diagnostics.",
        false_description: "Repetitive progress lines, passing test chatter, or boilerplate safe to omit.",
      },
    };
  }

  const model =
    String(opts.model || "").trim() ||
    String(env?.AGY_POSTTOOL_DECISION_MODEL || "").trim() ||
    shared.model ||
    DEFAULT_SEAM_MODEL;
  const baseUrl = String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(300, opts.timeoutMs)
    : DEFAULT_DECISION_FILTER_TIMEOUT_MS;
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : DEFAULT_DECISION_FILTER_THRESHOLD;

  const allowFallback = opts.allowFallback !== false;
  const candidateModels =
    allowFallback && model === DEFAULT_SEAM_MODEL ? [DEFAULT_SEAM_MODEL, "gemini-decision-1"] : [model];
  const startedAt = Date.now();
  const deadlineAt = startedAt + timeoutMs;

  try {
    let res = null;
    let rawText = "";
    for (let i = 0; i < candidateModels.length; i += 1) {
      const activeModel = candidateModels[i];
      const remainingMs = Math.max(300, deadlineAt - Date.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`timeout after ${remainingMs}ms`)), remainingMs);
      if (typeof timer.unref === "function") timer.unref();
      try {
        res = await fetchFn(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({ model: activeModel, input, questions }),
          signal: controller.signal,
        });
        rawText = await res.text();
      } finally {
        clearTimeout(timer);
      }
      const canFallback =
        !res.ok &&
        (res.status === 404 || res.status === 429) &&
        i + 1 < candidateModels.length &&
        deadlineAt - Date.now() >= 400;
      if (!canFallback) break;
    }
    if (!res?.ok) return [];
    const parsed = JSON.parse(rawText);
    if (parsed?.prompt_feedback?.block_reason || !parsed?.answers) return [];

    const scored = [];
    for (const b of blocks) {
      const ans = parsed.answers[`keep_${b.id}`];
      const p = ans?.noul;
      const conf = typeof ans?.confidence === "number" && Number.isFinite(ans.confidence) ? ans.confidence : null;
      // Spread-aware confidence guard: fail-safe keep borderline uncertain blocks (conf < 0.72, p >= 0.35)
      const lowConfKeep = conf !== null && conf < 0.72 && typeof p === "number" && Number.isFinite(p) && p >= 0.35;
      if (typeof p === "number" && Number.isFinite(p) && (p >= threshold || lowConfKeep)) {
        scored.push({ block: b, p, lowConfKeep: lowConfKeep && p < threshold });
      }
    }
    scored.sort((a, b) => b.p - a.p || a.block.startLine - b.block.startLine);

    const out = [];
    let usedChars = 0;
    const maxBudget = Math.max(600, Math.floor((opts.maxChars ?? DEFAULT_MAX_CHARS) * 0.25));
    for (const { block, p, lowConfKeep } of scored.slice(0, 3)) {
      const clipped = block.raw.length > 420 ? `${block.raw.slice(0, 417)}...` : block.raw;
      const tag = lowConfKeep ? `p=${p.toFixed(2)}, uncertain` : `p=${p.toFixed(2)}`;
      const entry = `L${block.startLine}-L${block.endLine} (${tag}):\n${closeOpenCodeFence(clipped)}`;
      if (usedChars + entry.length > maxBudget && out.length > 0) break;
      out.push(entry);
      usedChars += entry.length;
    }
    return out;
  } catch {
    return [];
  }
}

export async function handlePostToolUseAsync(payload, env = process.env, opts = {}) {
  try {
    if (!parseBoolEnv(env.AGY_POSTTOOL_COMPRESS, true)) return {};
    const toolName = String(payload?.toolCall?.name || "").trim();
    if (toolName && !isCompressibleTool(toolName)) return {};

    const inlineResult = extractResultString(payload);
    if (!inlineResult) return {};

    const maxChars = parseIntClamped(env.AGY_POSTTOOL_MAX_CHARS, DEFAULT_MAX_CHARS, 2_000, 100_000);
    const offload = readTrustedAntigravityOffload(inlineResult, env, opts, payload);
    const sourceText = offload ? offload.rawText : inlineResult;
    if (sourceText.length <= maxChars) return {};

    const headLines = parseIntClamped(env.AGY_POSTTOOL_HEAD_LINES, DEFAULT_HEAD_LINES, 5, 200);
    const tailLines = parseIntClamped(env.AGY_POSTTOOL_TAIL_LINES, DEFAULT_TAIL_LINES, 5, 200);
    const maxSpills = parseIntClamped(env.AGY_POSTTOOL_MAX_SPILLS, DEFAULT_MAX_SPILLS, 5, 200);

    let spillPath = offload ? offload.spillPath : "";
    if (!spillPath) {
      const spillDir =
        opts.spillDir ||
        String(env.AGY_POSTTOOL_SPILL_DIR || "").trim() ||
        path.join(resolveDataDirs(env).baseDir, "spills");
      spillPath = persistSpill(spillDir, sourceText, payload, maxSpills);
    }

    let decisionBlocks = [];
    const minDecisionChars = parseIntClamped(
      env.AGY_POSTTOOL_DECISION_MIN_CHARS,
      DEFAULT_DECISION_FILTER_MIN_CHARS,
      4_000,
      200_000,
    );
    if (
      sourceText.length >= minDecisionChars &&
      classifyOutputKind(sourceText) === "log" &&
      resolvePostToolDecisionEnabled(env, opts)
    ) {
      const remainingMs = Number.isFinite(opts.deadlineAt) ? Math.floor(opts.deadlineAt - Date.now() - 400) : null;
      if (remainingMs === null || remainingMs >= 400) {
        const requestedTimeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_DECISION_FILTER_TIMEOUT_MS;
        decisionBlocks = await selectHighSalienceMiddleBlocks(sourceText, env, {
          ...opts,
          ...(remainingMs !== null ? { timeoutMs: Math.min(requestedTimeout, remainingMs) } : {}),
          maxChars,
          headLines,
          tailLines,
          toolName,
          cmdHint: payload?.toolCall?.args?.CommandLine || "",
        });
      }
    }

    const compressed = compressToolResult(sourceText, {
      maxChars,
      headLines,
      tailLines,
      spillPath,
      decisionBlocks,
    });
    if (!compressed) return {};
    return { overwriteResult: compressed };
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
