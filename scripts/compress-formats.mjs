import { readPluginVersion } from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

// Keep default strictly below Antigravity's 10,240-byte offload cliff so inline
// results AND offloaded `steps/*/output.txt` previews get compressed cleanly.
export const DEFAULT_MAX_CHARS = 6_000;
export const DEFAULT_HEAD_LINES = 35;
export const DEFAULT_TAIL_LINES = 25;
export const DEFAULT_MAX_DIAGNOSTIC_LINES = 25;

const DIAGNOSTIC_LINE_RE =
  /(?:^|\b)(?:[A-Za-z]*error(?:\[|:|\s)|failed|failure|panic|exception|fatal|traceback|command exited with code [1-9]\d*|not ok \d+|test result:\s*FAILED|FAIL\b|ERR!)/i;
const WARNING_LINE_RE = /(?:^|\b)warning(?:\[[^\]]*\]|:|\s)/i;
const GREP_LINE_RE = /^((?:[A-Za-z]:[\\/])?[^\s:][^:\n]{0,220}):([1-9]\d*):(.*)$/;
const GREP_PATH_LIKE_RE = /(?:[\\/]|(?:\.[A-Za-z0-9]{1,10})$)/;
const TIMESTAMP_PREFIX_RE = /^(?:\d{1,4}|\d{4}-\d{2}-\d{2}[T ]\d{2})$/;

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
  "findings",
  "issues",
  "warnings",
  "results",
  "items",
  "matches",
  "files",
  "score",
  "health",
  "start",
  "end",
]);

function updateFenceState(openFence, line) {
  const m = /^(`{3,}|~{3,})/.exec(String(line || "").trim());
  if (!m) return openFence;
  const marker = m[1];
  if (!openFence) return marker[0].repeat(marker.length);
  if (marker[0] === openFence[0] && marker.length >= openFence.length) return "";
  return openFence;
}

export function activeFenceAt(lines, endIdx) {
  let openFence = "";
  const limit = Math.min(endIdx, lines.length);
  for (let i = 0; i < limit; i += 1) {
    openFence = updateFenceState(openFence, lines[i]);
  }
  return openFence;
}

export function closeOpenCodeFence(text, initialFence = "") {
  let openFence = initialFence;
  for (const line of String(text || "").split(/\r?\n/)) {
    openFence = updateFenceState(openFence, line);
  }
  const body = initialFence ? `${initialFence}\n${text}` : text;
  return openFence ? `${body}\n${openFence}` : body;
}

function isJsonText(trimmed) {
  const wrappedObj = trimmed.startsWith("{") && trimmed.endsWith("}");
  const wrappedArr = trimmed.startsWith("[") && trimmed.endsWith("]");
  if (!wrappedObj && !wrappedArr) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function isMarkdownDocument(trimmed) {
  if (DIAGNOSTIC_LINE_RE.test(trimmed)) return false;
  let openFence = "";
  let h1Count = 0;
  let subHeadingCount = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const nextFence = updateFenceState(openFence, line);
    if (nextFence !== openFence) {
      openFence = nextFence;
      continue;
    }
    if (openFence) continue;
    if (/^#{2,4}\s+\S/.test(line)) subHeadingCount += 1;
    else if (/^#\s+\S/.test(line)) h1Count += 1;
  }
  return subHeadingCount >= 2 && h1Count + subHeadingCount >= 3;
}

function isDiffText(trimmed) {
  if (/^diff --git /m.test(trimmed)) return true;
  return /^--- a\//m.test(trimmed) && /^\+\+\+ b\//m.test(trimmed);
}

function matchGrepLine(ln) {
  const m = GREP_LINE_RE.exec(ln);
  if (!m) return null;
  const file = m[1];
  if (TIMESTAMP_PREFIX_RE.test(file) || !GREP_PATH_LIKE_RE.test(file)) return null;
  return m;
}

function isGrepText(trimmed) {
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 12) return false;
  const sample = lines.slice(0, 60);
  let matched = 0;
  for (const ln of sample) {
    if (matchGrepLine(ln)) matched += 1;
  }
  return matched / sample.length >= 0.6;
}

export function classifyOutputKind(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "flat";
  if (isJsonText(trimmed)) return "json";
  if (isDiffText(trimmed)) return "diff";
  if (isGrepText(trimmed)) return "grep";
  if (isMarkdownDocument(trimmed)) return "markdown";
  return "log";
}

function isJsonPrimitive(val) {
  if (val === null) return true;
  return typeof val === "boolean" || typeof val === "number";
}

function summarizeJsonString(val) {
  if (val.length <= 160) return val;
  const omitted = val.length - 120;
  return `${val.slice(0, 80)}... [${omitted} chars omitted] ...${val.slice(-40)}`;
}

function summarizeJsonArray(val, depth, maxItems) {
  if (depth >= 2) return `[Array(${val.length})]`;
  const sample = val.slice(0, maxItems).map((item) => summarizeJsonValue(item, depth + 1, 2));
  if (val.length > maxItems) sample.push(`... (+${val.length - maxItems} more items)`);
  return sample;
}

function summarizeJsonObject(val, depth) {
  const keys = Object.keys(val);
  if (depth >= 2) {
    const suffix = keys.length > 5 ? ", ..." : "";
    return `{Object(${keys.length} keys: ${keys.slice(0, 5).join(", ")}${suffix})}`;
  }
  const ordered = [
    ...keys.filter((k) => PRIORITY_JSON_KEYS.has(k.toLowerCase())),
    ...keys.filter((k) => !PRIORITY_JSON_KEYS.has(k.toLowerCase())),
  ];
  const limit = depth === 0 ? 18 : 10;
  const childMaxItems = depth === 0 ? 3 : 2;
  const out = {};
  for (const k of ordered.slice(0, limit)) {
    out[k] = summarizeJsonValue(val[k], depth + 1, childMaxItems);
  }
  if (ordered.length > limit) out._omittedKeys = `${ordered.length - limit} more keys`;
  return out;
}

function summarizeJsonValue(val, depth = 0, maxItems = 3) {
  if (isJsonPrimitive(val)) return val;
  if (typeof val === "string") return summarizeJsonString(val);
  if (Array.isArray(val)) return summarizeJsonArray(val, depth, maxItems);
  if (typeof val === "object") return summarizeJsonObject(val, depth);
  return String(val);
}

function formatBoundedJsonSkeleton(skeleton, maxChars) {
  const rendered = JSON.stringify(skeleton, null, 2);
  const budget = Math.max(1200, Math.floor(maxChars * 0.85));
  if (rendered.length <= budget) return `[JSON skeleton]\n${rendered}`;
  const compact = JSON.stringify(skeleton);
  if (compact.length <= budget) return `[JSON skeleton]\n${compact}`;
  const headB = Math.max(400, Math.floor(budget * 0.6));
  const tailB = Math.max(200, Math.floor(budget * 0.3));
  const omitted = Math.max(0, compact.length - headB - tailB);
  return `[JSON skeleton]\n${compact.slice(0, headB)}\n... [${omitted.toLocaleString("en-US")} chars omitted] ...\n${compact.slice(-tailB)}`;
}

function looksLikeJsonText(str) {
  return str.startsWith("{") || str.startsWith("[");
}

function tryParseJsonBlock(text) {
  const trimmed = text.trim();
  if (!trimmed || !looksLikeJsonText(trimmed)) return trimmed;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function extractMcpTextBlocks(parsed) {
  const blocks = Array.isArray(parsed) ? parsed : parsed?.content;
  if (!Array.isArray(blocks) || blocks.length === 0) return null;
  if (!blocks.every((b) => b?.type === "text" && typeof b.text === "string")) return null;
  return blocks;
}

function unwrapMcpTextEnvelope(parsed) {
  const blocks = extractMcpTextBlocks(parsed);
  if (!blocks) return parsed;
  if (blocks.length === 1) {
    const inner = blocks[0].text.trim();
    return inner && looksLikeJsonText(inner) ? tryParseJsonBlock(inner) : parsed;
  }
  return blocks.map((b) => tryParseJsonBlock(b.text));
}

function compressJsonPayload(text, maxChars) {
  try {
    const parsed = unwrapMcpTextEnvelope(JSON.parse(text.trim()));
    const skeleton = summarizeJsonValue(parsed, 0, 3);
    return formatBoundedJsonSkeleton(skeleton, maxChars);
  } catch {
    return null;
  }
}

function formatGrepFileBlock(f) {
  const noun = f.count === 1 ? "match" : "matches";
  return [`${f.file} (${f.count} ${noun})`, ...f.samples].join("\n");
}

function getOrCreateGrepEntry(byFile, file) {
  let entry = byFile.get(file);
  if (!entry) {
    entry = { file, count: 0, samples: [] };
    byFile.set(file, entry);
  }
  return entry;
}

function appendGrepSample(entry, lineNo, text) {
  if (entry.samples.length < 2) {
    entry.samples.push(`  L${lineNo}: ${text.trim().slice(0, 120)}`);
  }
}

function groupGrepMatches(lines) {
  const byFile = new Map();
  let totalMatches = 0;
  for (const ln of lines) {
    const m = matchGrepLine(ln);
    if (!m) continue;
    totalMatches += 1;
    const entry = getOrCreateGrepEntry(byFile, m[1]);
    entry.count += 1;
    appendGrepSample(entry, m[2], m[3]);
  }
  return { byFile, totalMatches };
}

function compressGrepPayload(lines, maxChars) {
  const { byFile, totalMatches } = groupGrepMatches(lines);
  if (byFile.size === 0) return null;
  const sorted = [...byFile.values()].sort((a, b) => b.count - a.count);
  const budget = Math.max(1500, Math.floor(maxChars * 0.85));
  const out = [`[Grep digest: ${totalMatches} matches across ${sorted.length} file(s)]`];
  let used = out[0].length;
  let shownFiles = 0;
  for (const f of sorted) {
    const block = formatGrepFileBlock(f);
    if (used + block.length + 1 > budget && shownFiles > 0) {
      out.push(`... [+${sorted.length - shownFiles} more file(s) omitted; narrow path or inspect full log]`);
      break;
    }
    out.push(block);
    used += block.length + 1;
    shownFiles += 1;
  }
  return out.join("\n");
}

function pushBoundedSample(list, ln, limit) {
  if (list.length < limit) list.push(ln.slice(0, 140));
}

function recordDiffLine(current, ln) {
  if (ln.startsWith("@@ ")) {
    if (current.hunks.length < 4) current.hunks.push(ln.slice(0, 120));
    return;
  }
  if (ln.startsWith("+") && !ln.startsWith("+++")) {
    current.added += 1;
    pushBoundedSample(current.sample, ln, 6);
    return;
  }
  if (ln.startsWith("-") && !ln.startsWith("---")) {
    current.removed += 1;
    pushBoundedSample(current.sample, ln, 6);
  }
}

function isNewDiffFileLine(ln, hasCurrent) {
  if (ln.startsWith("diff --git ")) return true;
  return !hasCurrent && ln.startsWith("+++ b/");
}

function parseDiffFiles(lines) {
  const files = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (isNewDiffFileLine(ln, Boolean(current))) {
      current = { header: ln, lineNo: i + 1, added: 0, removed: 0, hunks: [], sample: [] };
      files.push(current);
    } else if (current) {
      recordDiffLine(current, ln);
    }
  }
  return files;
}

function formatDiffFileBlock(f) {
  const blockLines = [`L${f.lineNo}: ${f.header} (+${f.added}/-${f.removed})`];
  for (const h of f.hunks) blockLines.push(`  ${h}`);
  for (const s of f.sample.slice(0, 4)) blockLines.push(`  ${s}`);
  return blockLines.join("\n");
}

function compressDiffPayload(lines, maxChars) {
  const files = parseDiffFiles(lines);
  if (files.length === 0) return null;
  const budget = Math.max(1500, Math.floor(maxChars * 0.85));
  const out = [`[Diff digest: ${files.length} file(s)]`];
  let used = out[0].length;
  for (const f of files) {
    const block = formatDiffFileBlock(f);
    if (used + block.length + 1 > budget) {
      out.push(`... [+${files.length - (out.length - 1)} more file(s) omitted; inspect full log]`);
      break;
    }
    out.push(block);
    used += block.length + 1;
  }
  return out.join("\n");
}

function extractMarkdownHeadings(lines, outlineCap) {
  const headings = [];
  let outlineChars = 0;
  let openFence = "";
  for (let i = 0; i < lines.length; i += 1) {
    const nextFence = updateFenceState(openFence, lines[i]);
    if (nextFence !== openFence) {
      openFence = nextFence;
      continue;
    }
    if (openFence || !/^#{1,4}\s+\S/.test(lines[i])) continue;
    const entry = `L${i + 1}: ${lines[i].trim().slice(0, 100)}`;
    if (outlineChars + entry.length + 1 > outlineCap && headings.length > 0) break;
    headings.push(entry);
    outlineChars += entry.length + 1;
    if (headings.length >= 25) break;
  }
  return headings;
}

function selectHeadLines(lines, maxCount, charBudget) {
  const kept = [];
  let used = 0;
  const limit = Math.min(maxCount, lines.length);
  for (let i = 0; i < limit; i += 1) {
    const ln = lines[i];
    if (used + ln.length + 1 > charBudget && kept.length > 0) break;
    kept.push(ln);
    used += ln.length + 1;
  }
  return { lines: kept, chars: used };
}

function selectTailLines(lines, floorIdx, charBudget) {
  const kept = [];
  let used = 0;
  let startIdx = lines.length;
  for (let i = lines.length - 1; i >= floorIdx; i -= 1) {
    const ln = lines[i];
    if (used + ln.length + 1 > charBudget && kept.length > 0) break;
    kept.push(ln);
    used += ln.length + 1;
    startIdx = i;
  }
  kept.reverse();
  return { lines: kept, chars: used, startIdx };
}

function compressMarkdownPayload(lines, maxChars) {
  const budget = Math.max(1200, Math.floor(maxChars * 0.8));
  const headings = extractMarkdownHeadings(lines, Math.max(300, Math.floor(budget * 0.4)));
  const outline = `[Markdown outline (${headings.length} headings)]\n${headings.join("\n")}`;
  const remaining = Math.max(250, budget - outline.length - 60);
  const head = selectHeadLines(lines, 25, Math.floor(remaining * 0.6));
  const tailFloor = Math.max(head.lines.length, lines.length - 15);
  const tail = selectTailLines(lines, tailFloor, Math.floor(remaining * 0.35));
  const tailFence = activeFenceAt(lines, tail.startIdx);
  return `${outline}\n\n[Head]\n${closeOpenCodeFence(head.lines.join("\n"))}\n\n[Tail]\n${closeOpenCodeFence(tail.lines.join("\n"), tailFence)}`;
}

function formatDiagnosticEntry(lineNo, ln) {
  const clipped = ln.length > 260 ? `${ln.slice(0, 257)}...` : ln;
  return `L${lineNo}: ${clipped}`;
}

function collectMatchingLines(lines, range, limits, pattern) {
  const kept = [];
  const seen = new Set();
  let chars = 0;
  for (let i = range.start; i < range.end; i += 1) {
    const ln = lines[i];
    if (!pattern.test(ln)) continue;
    const trimmed = ln.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const entry = formatDiagnosticEntry(i + 1, ln);
    if (chars + entry.length + 1 > limits.diagCap && kept.length > 0) break;
    kept.push(entry);
    chars += entry.length + 1;
    if (kept.length >= limits.maxDiag) break;
  }
  return { lines: kept, chars };
}

function collectDiagnosticLines(lines, range, diagCap, maxDiag) {
  const limits = { diagCap, maxDiag };
  const errors = collectMatchingLines(lines, range, limits, DIAGNOSTIC_LINE_RE);
  if (errors.lines.length > 0) return errors;
  return collectMatchingLines(lines, range, limits, WARNING_LINE_RE);
}

function pushClippedFallback(fitted, textBlk, blockBudget) {
  if (fitted.length === 0 && blockBudget >= 140) {
    fitted.push(`${textBlk.slice(0, blockBudget - 4)}...`);
  }
}

function fitDecisionBlocks(decisionBlocks, blockBudget) {
  if (!Array.isArray(decisionBlocks) || decisionBlocks.length === 0) return [];
  const fitted = [];
  let used = 0;
  for (const blk of decisionBlocks) {
    const textBlk = String(blk || "");
    if (!textBlk) continue;
    if (used + textBlk.length + 5 > blockBudget) {
      pushClippedFallback(fitted, textBlk, blockBudget);
      break;
    }
    fitted.push(textBlk);
    used += textBlk.length + 5;
  }
  return fitted;
}

function appendMiddleSummary(parts, omittedCount, diagLines, fitted) {
  parts.push(`\n... [${omittedCount.toLocaleString("en-US")} middle lines omitted] ...`);
  if (diagLines.length > 0) {
    parts.push(`[Key diagnostic lines (${diagLines.length})]\n${diagLines.join("\n")}`);
  }
  if (fitted.length > 0) {
    parts.push(`[Key middle blocks (Decision 2, ${fitted.length})]\n${fitted.join("\n---\n")}`);
  }
}

function compressLogPayload(lines, opts) {
  const hardCap = Math.max(1500, Math.floor(opts.maxChars * 0.85));
  const head = selectHeadLines(lines, opts.headLines, Math.max(300, Math.floor(hardCap * 0.3)));
  const tailFloor = Math.max(head.lines.length, lines.length - opts.tailLines);
  const tail = selectTailLines(lines, tailFloor, Math.max(300, Math.floor(hardCap * 0.25)));

  const omittedStart = head.lines.length;
  const omittedEnd = lines.length - tail.lines.length;
  const diagCap = Math.max(400, hardCap - head.chars - tail.chars - 120);
  const diag = collectDiagnosticLines(lines, { start: omittedStart, end: omittedEnd }, diagCap, opts.maxDiag);

  const parts = [closeOpenCodeFence(head.lines.join("\n"))];
  const actualOmitted = Math.max(0, omittedEnd - omittedStart);
  if (actualOmitted > 0) {
    const blockBudget = Math.max(0, hardCap - head.chars - tail.chars - diag.chars - 180);
    const fitted = fitDecisionBlocks(opts.decisionBlocks, blockBudget);
    appendMiddleSummary(parts, actualOmitted, diag.lines, fitted);
  }
  if (tail.lines.length > 0) {
    const tailFence = activeFenceAt(lines, omittedEnd);
    parts.push(`\n[Tail (${tail.lines.length} lines)]\n${closeOpenCodeFence(tail.lines.join("\n"), tailFence)}`);
  }
  return parts.join("\n");
}

function compressFlatText(text, maxChars) {
  const headBudget = Math.max(400, Math.floor(maxChars * 0.45));
  const tailBudget = Math.max(200, Math.floor(maxChars * 0.25));
  const omitted = Math.max(0, text.length - headBudget - tailBudget);
  return `${text.slice(0, headBudget)}\n... [${omitted.toLocaleString("en-US")} chars omitted] ...\n${text.slice(-tailBudget)}`;
}

function buildStructuredBody(kind, text, lines, maxChars) {
  if (kind === "json") return compressJsonPayload(text, maxChars);
  if (kind === "diff") return compressDiffPayload(lines, maxChars);
  if (kind === "grep") return compressGrepPayload(lines, maxChars);
  if (kind === "markdown") return compressMarkdownPayload(lines, maxChars);
  return null;
}

function buildFallbackBody(text, lines, opts, maxChars) {
  if (lines.length <= 6) return compressFlatText(text, maxChars);
  return compressLogPayload(lines, {
    maxChars,
    headLines: opts.headLines ?? DEFAULT_HEAD_LINES,
    tailLines: opts.tailLines ?? DEFAULT_TAIL_LINES,
    maxDiag: opts.maxDiagnosticLines ?? DEFAULT_MAX_DIAGNOSTIC_LINES,
    decisionBlocks: opts.decisionBlocks,
  });
}

export function compressToolResult(rawText, opts = {}) {
  const text = String(rawText ?? "");
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  if (text.length <= maxChars) return null;

  const lines = text.split(/\r?\n/);
  const body =
    buildStructuredBody(classifyOutputKind(text), text, lines, maxChars) ||
    buildFallbackBody(text, lines, opts, maxChars);

  const savedPct = Math.max(0, Math.round((1 - body.length / text.length) * 100));
  const spillNote = opts.spillPath ? ` Full log: ${opts.spillPath}` : "";
  const header = `[Compressed by workflow-hygiene@${PLUGIN_VERSION}: ${text.length.toLocaleString("en-US")} chars / ${lines.length.toLocaleString("en-US")} lines -> ${body.length.toLocaleString("en-US")} chars (-${savedPct}%).${spillNote}]`;
  const finalText = `${header}\n${body}`;

  // Never overwrite unless we actually achieve meaningful reduction (>= 15%)
  return finalText.length >= Math.floor(text.length * 0.85) ? null : finalText;
}
