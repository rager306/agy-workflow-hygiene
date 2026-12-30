/**
 * Clean-room zero-dependency format-aware chunk-boundary folding and
 * line-aligned outward-expanding diagnostic excerpts for `workflow-hygiene`.
 *
 * Format-aware chunk boundaries (Markdown heading breadcrumbs, unified diff
 * hunk folding, timestamp/level log blocks) and outward line-aligned context
 * expansion are conceptually inspired by `Domush/antigravity-plugin-context-mode`
 * (MIT License, Copyright (c) 2026 Phillip Webber), reimplemented from scratch
 * for Node >= 20 ESM with zero MCP tools and zero SQLite dependencies.
 */

const MARKDOWN_HEADING_RE = /^(#{1,4})\s+(.+)$/;
const LOG_TIMESTAMP_RE =
  /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?|\[\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?=\s|:))/;
const LOG_PREFIX_LEVEL_RE =
  /^(?:\[(?:FATAL|PANIC|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|TRACE)\]|(?:FATAL|PANIC|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|TRACE)(?::|\s+\|?))/i;
const LOG_CONTINUATION_RE =
  /^(?:\s{2,}|\t|\s*(?:at\s+\S|-->\s|\|\s|\d+\s*\||Caused by:|Traceback\b|File\s+"|note:|help:|\^+))/;
const FAST_DIAG_HINT_RE = /(?:error|fail|panic|exception|fatal|traceback|not ok |err!|command exited)/i;
const STRUCTURED_LOG_LEVEL_RE =
  /^(?:(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?|\[\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\s*[:|-]?\s*\[?(FATAL|PANIC|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|TRACE)\b|\[?(FATAL|PANIC|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|TRACE)(?:\]|:|\s+\|?))/i;

const ERROR_TOKENS = new Set(["ERROR", "ERR", "FATAL", "PANIC"]);
const WARN_TOKENS = new Set(["WARN", "WARNING"]);
const DIGIT_PREFIX_HINTS = [
  ["INFO", "info"],
  ["DEBUG", "info"],
  ["TRACE", "info"],
  ["ERROR", "error"],
  ["FATAL", "error"],
  ["PANIC", "error"],
  ["WARN", "warn"],
];

const MAX_LINE_CLIP = 240;
const MAX_DIFF_SAMPLE_CHARS = 140;
const MAX_BREADCRUMB_CHARS = 120;
const MAX_OUTWARD_WINDOWS = 4;
const MAX_DOWNWARD_LINES = 8;
const MAX_UPWARD_LINES = 2;

export function clipSingleLine(ln, maxLen = MAX_LINE_CLIP) {
  const s = String(ln ?? "");
  return s.length > maxLen ? `${s.slice(0, Math.max(8, maxLen - 3))}...` : s;
}

function isDigitOrBracketCode(c0) {
  return (c0 >= 48 && c0 <= 57) || c0 === 91;
}

function isAsciiLetterCode(c0) {
  return (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
}

function isLogStartCandidate(ln) {
  if (!ln) return false;
  const c0 = ln.charCodeAt(0);
  return isDigitOrBracketCode(c0) || isAsciiLetterCode(c0);
}

export function isStructuredLogStart(ln) {
  if (!isLogStartCandidate(ln)) return false;
  return LOG_TIMESTAMP_RE.test(ln) || LOG_PREFIX_LEVEL_RE.test(ln);
}

export function isLogContinuationLine(ln) {
  if (!ln) return false;
  return LOG_CONTINUATION_RE.test(ln);
}

function classifyDigitPrefixLevel(head) {
  for (const [needle, bucket] of DIGIT_PREFIX_HINTS) {
    if (head.includes(needle)) return bucket;
  }
  return null;
}

function mapLevelTokenToBucket(tok) {
  if (ERROR_TOKENS.has(tok)) return "error";
  if (WARN_TOKENS.has(tok)) return "warn";
  return "info";
}

function classifyStructuredLogLine(ln) {
  if (!ln || ln.length < 5) return null;
  if (!isLogStartCandidate(ln)) return null;
  const head = ln.length > 64 ? ln.slice(0, 64) : ln;
  if (isDigitOrBracketCode(ln.charCodeAt(0))) {
    const fast = classifyDigitPrefixLevel(head);
    if (fast) return fast;
  }
  const m = STRUCTURED_LOG_LEVEL_RE.exec(head);
  return m ? mapLevelTokenToBucket((m[1] || m[2]).toUpperCase()) : null;
}

function formatLogLevelSummary(counts) {
  const total = counts.error + counts.warn + counts.info;
  if (total < 4) return "";
  const parts = [];
  if (counts.error > 0) parts.push(`ERROR=${counts.error}`);
  if (counts.warn > 0) parts.push(`WARN=${counts.warn}`);
  if (counts.info > 0) parts.push(`INFO=${counts.info}`);
  return `[Omitted log blocks: ${parts.join(", ")}]`;
}

export function summarizeOmittedLogLevels(lines, range) {
  const start = Math.max(0, range.start);
  const end = Math.min(lines.length, range.end);
  const counts = { error: 0, warn: 0, info: 0 };
  for (let i = start; i < end; i += 1) {
    const bucket = classifyStructuredLogLine(lines[i]);
    if (bucket) counts[bucket] += 1;
  }
  return formatLogLevelSummary(counts);
}

function pushBreadcrumbHeading(stack, level, title) {
  while (stack.length > 0 && stack[stack.length - 1].level >= level) {
    stack.pop();
  }
  const label = `${"#".repeat(level)} ${title.trim()}`;
  stack.push({ level, label });
  return stack.map((h) => h.label).join(" > ");
}

function parseBreadcrumbEntry(ln, lineIdx, stack) {
  if (ln.charCodeAt(0) !== 35) return "";
  const m = MARKDOWN_HEADING_RE.exec(ln);
  if (!m) return "";
  const crumb = pushBreadcrumbHeading(stack, m[1].length, m[2]);
  return `L${lineIdx + 1}: ${clipSingleLine(crumb, MAX_BREADCRUMB_CHARS)}`;
}

export function extractMarkdownBreadcrumbs(lines, outlineCap, updateFenceState) {
  const headings = [];
  const stack = [];
  let outlineChars = 0;
  let openFence = "";
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    const nextFence = updateFenceState(openFence, ln);
    if (nextFence !== openFence) {
      openFence = nextFence;
      continue;
    }
    if (openFence) continue;
    const entry = parseBreadcrumbEntry(ln, i, stack);
    if (!entry) continue;
    if (outlineChars + entry.length + 1 > outlineCap && headings.length > 0) break;
    headings.push(entry);
    outlineChars += entry.length + 1;
    if (headings.length >= 25) break;
  }
  return headings;
}

function pushBoundedDiffSample(list, ln, limit) {
  if (list.length < limit) list.push(clipSingleLine(ln, MAX_DIFF_SAMPLE_CHARS));
}

function createDiffHunk(header, lineNo) {
  return { header: clipSingleLine(header, 120), lineNo, added: 0, removed: 0, sample: [] };
}

function ensureActiveHunk(fileEntry, ln, lineNo) {
  if (!ln.startsWith("@@ ")) return false;
  fileEntry.totalHunks += 1;
  if (fileEntry.hunks.length < 8) {
    const hunk = createDiffHunk(ln, lineNo);
    fileEntry.hunks.push(hunk);
    fileEntry.activeHunk = hunk;
  } else {
    fileEntry.activeHunk = null;
  }
  return true;
}

function applyHunkDelta(fileEntry, ln, isAdd) {
  if (fileEntry.activeHunk) {
    if (isAdd) fileEntry.activeHunk.added += 1;
    else fileEntry.activeHunk.removed += 1;
    pushBoundedDiffSample(fileEntry.activeHunk.sample, ln, 3);
    return;
  }
  pushBoundedDiffSample(fileEntry.fallbackSample, ln, 4);
}

function recordDiffChangeLine(fileEntry, ln) {
  const isAdd = ln.startsWith("+") && !ln.startsWith("+++");
  const isDel = !isAdd && ln.startsWith("-") && !ln.startsWith("---");
  if (!isAdd && !isDel) return;
  if (isAdd) fileEntry.added += 1;
  else fileEntry.removed += 1;
  applyHunkDelta(fileEntry, ln, isAdd);
}

function isNewDiffFileHeader(ln, hasCurrent) {
  if (ln.startsWith("diff --git ")) return true;
  return !hasCurrent && ln.startsWith("+++ b/");
}

function createDiffFileEntry(ln, lineNo) {
  return {
    header: clipSingleLine(ln, 180),
    lineNo,
    added: 0,
    removed: 0,
    totalHunks: 0,
    hunks: [],
    activeHunk: null,
    fallbackSample: [],
  };
}

export function parseDiffFilesWithHunks(lines) {
  const files = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (isNewDiffFileHeader(ln, Boolean(current))) {
      current = createDiffFileEntry(ln, i + 1);
      files.push(current);
    } else if (current && !ensureActiveHunk(current, ln, i + 1)) {
      recordDiffChangeLine(current, ln);
    }
  }
  return files;
}

function resolveDiffPerFileLimits(fileCount) {
  if (fileCount <= 2) return { maxHunks: 6, maxSamplesPerHunk: 3 };
  if (fileCount <= 6) return { maxHunks: 3, maxSamplesPerHunk: 2 };
  return { maxHunks: 2, maxSamplesPerHunk: 2 };
}

function formatSingleDiffHunk(hunk, maxSamples) {
  const out = [`  L${hunk.lineNo}: ${hunk.header} (+${hunk.added}/-${hunk.removed})`];
  for (const s of hunk.sample.slice(0, maxSamples)) out.push(`    ${s}`);
  return out;
}

function formatDiffFileWithHunks(fileEntry, limits) {
  const blockLines = [`L${fileEntry.lineNo}: ${fileEntry.header} (+${fileEntry.added}/-${fileEntry.removed})`];
  const shown = fileEntry.hunks.slice(0, limits.maxHunks);
  for (const hunk of shown) {
    blockLines.push(...formatSingleDiffHunk(hunk, limits.maxSamplesPerHunk));
  }
  if (shown.length === 0) {
    for (const s of fileEntry.fallbackSample.slice(0, 4)) blockLines.push(`  ${s}`);
  } else if (fileEntry.totalHunks > shown.length) {
    blockLines.push(`  ... (+${fileEntry.totalHunks - shown.length} more hunk(s) omitted)`);
  }
  return blockLines.join("\n");
}

export function compressDiffWithHunks(lines, maxChars) {
  const files = parseDiffFilesWithHunks(lines);
  if (files.length === 0) return null;
  const budget = Math.max(1500, Math.floor(maxChars * 0.82));
  const limits = resolveDiffPerFileLimits(files.length);
  const out = [`[Diff digest: ${files.length} file(s)]`];
  let used = out[0].length;
  let shownFiles = 0;
  for (const f of files) {
    const block = formatDiffFileWithHunks(f, limits);
    if (used + block.length + 1 > budget && shownFiles > 0) {
      out.push(`... [+${files.length - shownFiles} more file(s) omitted; inspect full log]`);
      break;
    }
    out.push(block);
    used += block.length + 1;
    shownFiles += 1;
  }
  return out.join("\n");
}

function formatNumberedLine(index, ln) {
  return `L${index + 1}: ${clipSingleLine(ln)}`;
}

function findDiagnosticAnchorIndices(lines, range, searchOpts) {
  const { maxDiag, pattern, fastHintRe } = searchOpts;
  const anchors = [];
  const seen = new Set();
  for (let i = range.start; i < range.end; i += 1) {
    const ln = lines[i];
    if (fastHintRe && !fastHintRe.test(ln)) continue;
    if (!pattern.test(ln)) continue;
    const trimmed = ln.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    anchors.push(i);
    if (anchors.length >= maxDiag) break;
  }
  return anchors;
}

function shouldExpandDownLine(ln, anchorWasStructured, added) {
  if (!ln.trim()) return false;
  if (isLogContinuationLine(ln)) return true;
  if (added >= 2) return false;
  if (anchorWasStructured && isStructuredLogStart(ln)) return false;
  return !anchorWasStructured;
}

function shouldExpandUpLine(ln, anchorWasStructured, added) {
  if (!ln.trim()) return false;
  if (added >= 1 && !isLogContinuationLine(ln)) return false;
  return !(anchorWasStructured && isStructuredLogStart(ln));
}

function expandDownward(lines, state, range, windowBudget) {
  let added = 0;
  while (added < MAX_DOWNWARD_LINES && state.hi + 1 < range.end) {
    const nextLn = lines[state.hi + 1];
    if (!shouldExpandDownLine(nextLn, state.structured, added)) break;
    const cost = formatNumberedLine(state.hi + 1, nextLn).length + 1;
    if (state.used + cost > windowBudget) break;
    state.hi += 1;
    state.used += cost;
    added += 1;
  }
}

function expandUpward(lines, state, range, windowBudget) {
  let added = 0;
  while (added < MAX_UPWARD_LINES && state.lo - 1 >= range.start) {
    const prevLn = lines[state.lo - 1];
    if (!shouldExpandUpLine(prevLn, state.structured, added)) break;
    const cost = formatNumberedLine(state.lo - 1, prevLn).length + 1;
    if (state.used + cost > windowBudget) break;
    state.lo -= 1;
    state.used += cost;
    added += 1;
  }
}

function expandOutwardWindow(lines, anchorIdx, range, windowBudget) {
  const state = {
    lo: anchorIdx,
    hi: anchorIdx,
    used: formatNumberedLine(anchorIdx, lines[anchorIdx]).length,
    structured: isStructuredLogStart(lines[anchorIdx]),
  };
  expandDownward(lines, state, range, windowBudget);
  expandUpward(lines, state, range, windowBudget);
  return { lo: state.lo, hi: state.hi };
}

function mergeLineWindows(windows) {
  if (windows.length <= 1) return windows;
  const sorted = [...windows].sort((a, b) => a.lo - b.lo);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.lo <= prev.hi + 1) prev.hi = Math.max(prev.hi, cur.hi);
    else merged.push(cur);
  }
  return merged;
}

function renderSingleWindow(lines, windowBounds) {
  const rendered = [];
  for (let i = windowBounds.lo; i <= windowBounds.hi; i += 1) {
    rendered.push(formatNumberedLine(i, lines[i]));
  }
  return rendered.join("\n");
}

function renderMergedWindows(lines, windows, diagCap) {
  const blocks = [];
  let chars = 0;
  for (const w of windows) {
    const block = renderSingleWindow(lines, w);
    const sepCost = blocks.length > 0 ? 5 : 0;
    if (chars + sepCost + block.length > diagCap && blocks.length > 0) break;
    blocks.push(block);
    chars += sepCost + block.length;
  }
  return { blocks, chars };
}

export function collectOutwardDiagnosticExcerpts(lines, range, opts) {
  const { diagCap, maxDiag, errorRe, warningRe } = opts;
  let anchors = findDiagnosticAnchorIndices(lines, range, { maxDiag, pattern: errorRe, fastHintRe: FAST_DIAG_HINT_RE });
  if (anchors.length === 0) {
    anchors = findDiagnosticAnchorIndices(lines, range, { maxDiag, pattern: warningRe, fastHintRe: null });
  }
  if (anchors.length === 0) return { blocks: [], anchorCount: 0, chars: 0, expanded: false };

  const expandCount = Math.min(anchors.length, MAX_OUTWARD_WINDOWS);
  const perWindowBudget = Math.max(220, Math.min(680, Math.floor((diagCap * 0.75) / expandCount)));
  const rawWindows = anchors.map((idx, i) =>
    i < expandCount ? expandOutwardWindow(lines, idx, range, perWindowBudget) : { lo: idx, hi: idx },
  );
  const merged = mergeLineWindows(rawWindows);
  const expanded = merged.some((w) => w.hi > w.lo);
  const { blocks, chars } = renderMergedWindows(lines, merged, diagCap);
  return { blocks, anchorCount: anchors.length, chars, expanded };
}

function sliceSingleLineToBudget(ln, safeCharCap, safeByteCap) {
  let slice = ln.slice(0, safeCharCap);
  while (slice.length > 0 && Buffer.byteLength(slice, "utf8") > safeByteCap) {
    slice = slice.slice(0, Math.floor(slice.length * 0.85));
  }
  return slice;
}

function fitBodyToCharAndByteLimit(body, charLimit, byteLimit, closeFenceFn) {
  const marker = "\n... [truncated to fit budget]";
  const safeCharCap = Math.max(40, charLimit - marker.length - 8);
  const safeByteCap = Math.max(40, byteLimit - marker.length - 8);
  const lines = body.split(/\r?\n/);
  const kept = [];
  let chars = 0;
  let bytes = 0;

  for (const ln of lines) {
    const lnBytes = Buffer.byteLength(ln, "utf8");
    const sep = kept.length > 0 ? 1 : 0;
    if (chars + ln.length + sep > safeCharCap || bytes + lnBytes + sep > safeByteCap) {
      if (kept.length === 0) kept.push(sliceSingleLineToBudget(ln, safeCharCap, safeByteCap));
      break;
    }
    kept.push(ln);
    chars += ln.length + sep;
    bytes += lnBytes + sep;
  }

  return `${closeFenceFn(kept.join("\n"))}${marker}`;
}

export function clampFinalCompressedOutput(header, body, maxChars, closeFenceFn) {
  const maxBytes = maxChars <= 6_000 ? maxChars : Math.max(maxChars, 6_000);
  const combined = `${header}\n${body}`;
  if (combined.length <= maxChars && Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  const availChars = maxChars - header.length - 1;
  const availBytes = maxBytes - Buffer.byteLength(header, "utf8") - 1;
  if (availChars <= 48 || availBytes <= 48) {
    return combined.slice(0, Math.max(64, maxChars));
  }
  return `${header}\n${fitBodyToCharAndByteLimit(body, availChars, availBytes, closeFenceFn)}`;
}
