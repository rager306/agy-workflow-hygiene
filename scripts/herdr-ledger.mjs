/**
 * Post-compaction anti-amnesia ledger builders: git status summary, pinned
 * workspace invariants, pre-checkpoint edited/read/verify context, and
 * deterministic negative-constraint rescue.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { EDIT_TOOLS, isWslUncPath, parseTranscriptToolArgs, stripBom, VERIFY_CMD_RE } from "./host-compat.mjs";
import { redactForDecision } from "./seam-decision.mjs";

export const GIT_LEDGER_TIMEOUT_MS = 1500;
export const MAX_LEDGER_STATUS_LINES = 25;
export const MAX_INVARIANTS_BYTES = 1200;
export const MAX_INVARIANT_ITEMS = 8;
export const MAX_PRE_CKPT_FILES = 8;
export const PRE_CKPT_TAIL_BYTES = 256 * 1024;

const INVARIANT_HEADING_RE = /^#{1,3}\s+.*(?:invariant|hard\s+rule|never|constraint)/i;
const NEGATIVE_BULLET_RE = /\b(?:never|do\s+not|don't|must\s+not|hard\s+rule|forbidden|prohibit)\b/i;
const EXIT_NONZERO_RE = /Command exited with code ([1-9]\d*)\b/;
const EXIT_ZERO_RE = /Command exited with code 0\b/;
const READ_TOOLS = new Set(["read_file", "view_file"]);

const RESCUE_BAN_RE =
  /(?:\b(?:never|do\s+not|don't|must\s+not|forbidden|prohibit(?:ed)?)\b|(?:^|[^\p{L}])(?:никогда|нельзя|не\s+удаляй|не\s+трогай|не\s+отключай|не\s+добавляй|запрещено)(?:$|[^\p{L}]))/iu;
const RESCUE_PAST_NEG_RE = /(?:не\s+запуска(?:ли?|ла|ло)|не\s+удаля(?:ли?|ла|ло))(?!\p{L})/iu;
const RESCUE_MEASURE_RE =
  /(?<![\p{L}\p{N}_])(?:\d+(?:[.,:]\d+)*(?=\s*(?:(?:ms|s|sec|min|h|hrs?|hours?|days?|KiB|MiB|GB|MB|K|tok|tokens?|workers?|jobs?|дн|сут|сек|мин|час|мс)(?!\p{L})|%))|port\s+\d{2,5}\b|0[0-7]{3}\b)/iu;
const RESCUE_COMMITMENT_RE =
  /(?:\b(?:must|always|strictly|keep|preserve|required?)\b|(?:^|[^\p{L}])(?:обязательно|строго|сохрани|оставь|только)(?:$|[^\p{L}]))/iu;
const RESCUE_USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const RESCUE_META_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>/gi;
const RESCUE_CKPT_PREAMBLE_RE = /^#\s*Resuming from a compaction[^\n]*\n+(?:You are continuing work[^\n]*\n+)*/i;

function readBoundedUtf8File(filePath, maxFileBytes) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxFileBytes) return null;
    return stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function updateFenceState(trimmed, state) {
  const fm = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!fm) return false;
  if (!state.inFence) {
    state.inFence = true;
    state.fenceChar = fm[1][0];
  } else if (fm[1][0] === state.fenceChar) {
    state.inFence = false;
    state.fenceChar = "";
  }
  return true;
}

function extractInvariantBullet(trimmed, inInvariantSection) {
  if (!/^[-*+]\s+/.test(trimmed)) return null;
  const body = trimmed.replace(/^[-*+]\s+/, "").trim();
  if (body.length < 12) return null;
  if (!inInvariantSection && !NEGATIVE_BULLET_RE.test(body)) return null;
  return body.length > 180 ? `${body.slice(0, 177).trimEnd()}...` : body;
}

function tryAppendInvariant(compact, maxBytes, state) {
  const key = compact.toLowerCase();
  if (state.seen.has(key)) return true;
  const nextBytes = Buffer.byteLength(compact, "utf8") + 4;
  if (state.totalBytes + nextBytes > maxBytes) return false;
  state.seen.add(key);
  state.collected.push(compact);
  state.totalBytes += nextBytes;
  return state.collected.length < MAX_INVARIANT_ITEMS;
}

function isHeadingLine(trimmed) {
  return /^#{1,3}\s+/.test(trimmed);
}

function collectInvariantsFromMarkdown(raw, allBullets, maxBytes, state) {
  const fence = { inFence: false, fenceChar: "" };
  let inInvariantSection = allBullets;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (updateFenceState(trimmed, fence) || fence.inFence) continue;
    if (!allBullets && isHeadingLine(trimmed)) {
      inInvariantSection = INVARIANT_HEADING_RE.test(trimmed);
      continue;
    }
    const compact = extractInvariantBullet(trimmed, inInvariantSection);
    if (compact && !tryAppendInvariant(compact, maxBytes, state)) break;
  }
}

function isInvariantBudgetFull(state, maxBytes) {
  return state.collected.length >= MAX_INVARIANT_ITEMS || state.totalBytes >= maxBytes;
}

function isWslWindowsPath(cwd) {
  return process.platform === "win32" && isWslUncPath(cwd);
}

function buildInvariantCandidates(cwd) {
  return [
    { file: path.join(cwd, ".agy-invariants.md"), allBullets: true },
    { file: path.join(cwd, "AGENTS.md"), allBullets: false },
    { file: path.join(cwd, "CLAUDE.md"), allBullets: false },
  ];
}

function createInvariantState() {
  return { collected: [], seen: new Set(), totalBytes: 0 };
}

/**
 * Extract compact pinned negative constraints / invariants from `.agy-invariants.md`
 * or workspace `AGENTS.md` / `CLAUDE.md` so post-compaction turns retain hard rules.
 */
export function extractPinnedInvariants(cwd, maxBytes = MAX_INVARIANTS_BYTES) {
  if (!cwd || isWslWindowsPath(cwd)) return [];
  const state = createInvariantState();
  for (const cand of buildInvariantCandidates(cwd)) {
    if (isInvariantBudgetFull(state, maxBytes)) break;
    const raw = readBoundedUtf8File(cand.file, 128 * 1024);
    if (raw === null) continue;
    collectInvariantsFromMarkdown(raw, cand.allBullets, maxBytes, state);
    if (cand.allBullets && state.collected.length > 0) break;
  }
  return state.collected;
}

function rescueTerms(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.:/-]+/gu, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[.:/-]+|[.:/-]+$/g, ""))
    .filter((w) => w.length >= 4 || /^\d/.test(w));
}

function isEligibleRescueLine(line) {
  if (line.length < 14 || line.length > 260) return false;
  if (/[?？]$/.test(line)) return false;
  return !/^```|^\|.*\|$|^\s*\{/.test(line);
}

function detectRescueSignal(line, role) {
  const isBan = RESCUE_BAN_RE.test(line) && !RESCUE_PAST_NEG_RE.test(line);
  const hasMeasure = RESCUE_MEASURE_RE.test(line);
  const isCommit = role === "user" && RESCUE_COMMITMENT_RE.test(line);
  return { matched: isBan || hasMeasure || isCommit, isBan };
}

function isLineCoveredByCheckpoint(words, isBan, ckptWords, ckptHasBan) {
  if (isBan && !ckptHasBan) return false;
  const numAnchors = words.filter((w) => /^\d/.test(w));
  if (!numAnchors.every((a) => ckptWords.has(a))) return false;
  const overlap = words.reduce((n, w) => n + (ckptWords.has(w) ? 1 : 0), 0);
  return overlap >= Math.ceil(words.length * 0.55);
}

function classifyRescueSegment(line, role, ckptWords, ckptHasBan) {
  if (!isEligibleRescueLine(line)) return null;
  const signal = detectRescueSignal(line, role);
  if (!signal.matched) return null;
  const words = rescueTerms(line);
  if (words.length === 0) return null;
  if (isLineCoveredByCheckpoint(words, signal.isBan, ckptWords, ckptHasBan)) return null;
  return line.length > 140 ? `${line.slice(0, 137).trimEnd()}...` : line;
}

function isRescuableTurn(turn) {
  if (!turn) return false;
  return turn.role === "user" || turn.role === "assistant";
}

function tryAppendRescued(compact, state) {
  const key = compact.toLowerCase();
  if (state.seen.has(key)) return;
  if (state.usedChars + compact.length + 4 > state.maxTotalChars && state.rescued.length > 0) return;
  state.seen.add(key);
  state.rescued.push(compact);
  state.usedChars += compact.length + 4;
}

function collectTurnRescues(turn, state) {
  const rawText = redactForDecision(String(turn.text || ""));
  for (const seg of rawText.split(/(?<=[.!?])\s+|\r?\n+/)) {
    const cleaned = seg.replace(/^[-*+]\s+/, "").trim();
    const compact = classifyRescueSegment(cleaned, turn.role, state.ckptWords, state.ckptHasBan);
    if (compact) tryAppendRescued(compact, state);
    if (state.rescued.length >= state.maxItems) return;
  }
}

/**
 * Deterministically rescue exact bans, numeric limits/ports/modes, and user commitments
 * from pre-checkpoint turns whenever the CHECKPOINT summary omitted them.
 */
export function rescuePreCheckpointConstraints(preTurns = [], checkpointText = "", opts = {}) {
  const ckpt = String(checkpointText || "");
  const state = {
    maxItems: Math.max(1, Math.min(8, Number(opts.maxItems ?? 4))),
    maxTotalChars: Math.max(120, Math.min(1000, Number(opts.maxTotalChars ?? 420))),
    ckptWords: new Set(rescueTerms(ckpt)),
    ckptHasBan: RESCUE_BAN_RE.test(ckpt),
    rescued: [],
    seen: new Set(),
    usedChars: 0,
  };

  for (let i = preTurns.length - 1; i >= 0 && state.rescued.length < state.maxItems; i -= 1) {
    const turn = preTurns[i];
    if (isRescuableTurn(turn)) collectTurnRescues(turn, state);
  }
  return state.rescued;
}

function readTailBuffer(transcriptPath, start, readSize) {
  const fd = fs.openSync(transcriptPath, "r");
  const buf = Buffer.alloc(readSize);
  let bytesRead = 0;
  try {
    while (bytesRead < readSize) {
      const n = fs.readSync(fd, buf, bytesRead, readSize - bytesRead, start + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buf.subarray(0, bytesRead).toString("utf8");
}

function stripPartialFirstLine(text, start) {
  if (start === 0) return stripBom(text);
  const firstNl = text.indexOf("\n");
  return firstNl >= 0 ? text.slice(firstNl + 1) : "";
}

function readTranscriptTailText(transcriptPath, maxTailBytes) {
  const st = fs.statSync(transcriptPath);
  if (!st.isFile() || st.size === 0) return "";
  const readSize = Math.min(st.size, maxTailBytes);
  const start = st.size - readSize;
  return stripPartialFirstLine(readTailBuffer(transcriptPath, start, readSize), start);
}

function makeWorkspaceRelResolver(cwd) {
  const normWs = cwd ? path.resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "") : "";
  const normWsLower = normWs.toLowerCase();
  return (rawPath) => {
    const norm = rawPath.replace(/\\/g, "/");
    return normWs && norm.toLowerCase().startsWith(`${normWsLower}/`)
      ? norm.slice(normWs.length + 1)
      : path.basename(norm);
  };
}

function extractArgPath(args) {
  return String(args?.Path || args?.AbsolutePath || args?.TargetFile || args?.path || "").trim();
}

function formatLineRangeSpan(rel, startLine, endLine) {
  const validStart = Number.isFinite(startLine) && startLine > 0;
  const validEnd = Number.isFinite(endLine) && endLine >= startLine;
  return validStart && validEnd ? `${rel}:L${startLine}-L${endLine}` : rel;
}

function recordPreCkptReadSpan(args, toRel, readMap) {
  const rawPath = extractArgPath(args);
  if (!rawPath || /[\\/]\.system_generated[\\/]/.test(rawPath)) return;
  const rel = toRel(rawPath);
  const span = formatLineRangeSpan(rel, Number(args?.StartLine), Number(args?.EndLine));
  readMap.delete(rel);
  readMap.set(rel, span);
}

function extractVerifyLabel(args) {
  const cmd = String(args?.CommandLine || args?.command || "").trim();
  if (!cmd || !VERIFY_CMD_RE.test(cmd)) return "";
  return String(args?.toolSummary || cmd.slice(0, 60)).trim();
}

function processSinglePreCkptToolCall(tc, ctx) {
  const name = String(tc?.name || "");
  const args = parseTranscriptToolArgs(tc);
  let verifyLabel = "";
  if (EDIT_TOOLS.has(name)) {
    const rawPath = extractArgPath(args);
    if (rawPath) ctx.editedSet.add(ctx.toRel(rawPath));
  } else if (READ_TOOLS.has(name)) {
    recordPreCkptReadSpan(args, ctx.toRel, ctx.readMap);
  } else if (name === "run_command") {
    verifyLabel = extractVerifyLabel(args);
  }
  ctx.pendingCalls.push({ name, id: tc?.id ? String(tc.id) : "", verifyLabel });
}

function recordPreCkptToolCalls(toolCalls, ctx) {
  ctx.pendingCalls.length = 0;
  for (const tc of toolCalls) {
    processSinglePreCkptToolCall(tc, ctx);
  }
}

function dequeuePendingCall(pendingCalls, toolCallId) {
  if (toolCallId) {
    const idx = pendingCalls.findIndex((p) => p.id === String(toolCallId));
    if (idx >= 0) return pendingCalls.splice(idx, 1)[0];
  }
  return pendingCalls.shift();
}

function classifyVerifyOutcome(ev) {
  const content = String(ev.content || "");
  const status = String(ev.status || "").toUpperCase();
  const hasErr = status === "ERROR" || Boolean(ev.error);
  if (hasErr || EXIT_NONZERO_RE.test(content)) return "FAILED";
  return EXIT_ZERO_RE.test(content) ? "passed" : null;
}

function recordPreCkptGeneric(ev, ctx) {
  if (ctx.pendingCalls.length === 0) return;
  const matched = dequeuePendingCall(ctx.pendingCalls, ev.tool_call_id);
  if (!matched?.verifyLabel) return;
  const outcome = classifyVerifyOutcome(ev);
  if (outcome) ctx.lastCheck = `${matched.verifyLabel}: ${outcome}`;
}

function recordPreCkptUserInput(ev, ctx) {
  const rawUser = String(ev.content ?? "");
  const um = RESCUE_USER_REQ_RE.exec(rawUser);
  const body = (um ? um[1] : rawUser.replace(RESCUE_META_RE, "")).trim();
  if (body && body !== "/compact") {
    ctx.preTurns.push({ role: "user", text: redactForDecision(body).slice(0, 1200) });
  }
}

function recordPreCkptPlanner(ev, ctx) {
  const respText = String(ev.response ?? ev.content ?? "").trim();
  if (respText) ctx.preTurns.push({ role: "assistant", text: redactForDecision(respText).slice(0, 1200) });
  if (Array.isArray(ev.tool_calls)) recordPreCkptToolCalls(ev.tool_calls, ctx);
}

const PRE_CKPT_HANDLERS = {
  CHECKPOINT: (_ev, ctx) => {
    ctx.preTurns.length = 0;
  },
  USER_INPUT: recordPreCkptUserInput,
  PLANNER_RESPONSE: recordPreCkptPlanner,
  GENERIC: recordPreCkptGeneric,
};

function stripCheckpointPreamble(ev) {
  return String(ev.content || ev.summary || "").replace(RESCUE_CKPT_PREAMBLE_RE, "");
}

function applyPreCheckpointEvent(ev, checkpointStep, ctx) {
  const stepIdx = typeof ev.step_index === "number" ? ev.step_index : -1;
  if (ev.type === "CHECKPOINT" && stepIdx === checkpointStep) {
    ctx.checkpointText = stripCheckpointPreamble(ev);
    return;
  }
  if (stepIdx >= checkpointStep) return;
  const handler = PRE_CKPT_HANDLERS[ev.type];
  if (handler) handler(ev, ctx);
}

function parseJsonObjectLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const ev = JSON.parse(trimmed);
    return ev && typeof ev === "object" ? ev : null;
  } catch {
    return null;
  }
}

function canReadPreCheckpoint(transcriptPath, checkpointStep) {
  if (!transcriptPath || checkpointStep < 0) return false;
  return fs.existsSync(transcriptPath);
}

function createPreCkptContext(cwd) {
  return {
    editedSet: new Set(),
    readMap: new Map(),
    pendingCalls: [],
    preTurns: [],
    checkpointText: "",
    lastCheck: null,
    toRel: makeWorkspaceRelResolver(cwd),
  };
}

function summarizePreCkptContext(ctx) {
  return {
    editedFiles: [...ctx.editedSet].slice(-MAX_PRE_CKPT_FILES),
    recentReads: [...ctx.readMap.values()].slice(-5),
    lastCheck: ctx.lastCheck,
    rescuedConstraints: rescuePreCheckpointConstraints(ctx.preTurns.slice(-24), ctx.checkpointText),
  };
}

function emptyPreCkptContext() {
  return { editedFiles: [], recentReads: [], lastCheck: null, rescuedConstraints: [] };
}

/**
 * Scan a bounded tail of `transcriptPath` before `checkpointStep` to recover
 * recently edited file paths, latest verification outcome, and exact constraints
 * omitted by the CHECKPOINT summary.
 */
export function extractPreCheckpointContext(transcriptPath, checkpointStep, cwd = "") {
  if (!canReadPreCheckpoint(transcriptPath, checkpointStep)) return emptyPreCkptContext();
  try {
    const text = readTranscriptTailText(transcriptPath, PRE_CKPT_TAIL_BYTES);
    if (!text) return emptyPreCkptContext();
    const ctx = createPreCkptContext(cwd);
    for (const rawLine of text.split(/\r?\n/)) {
      const ev = parseJsonObjectLine(rawLine);
      if (ev) applyPreCheckpointEvent(ev, checkpointStep, ctx);
    }
    return summarizePreCkptContext(ctx);
  } catch {
    return emptyPreCkptContext();
  }
}

function runGitLedgerCmd(cwd, args) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: GIT_LEDGER_TIMEOUT_MS,
    windowsHide: true,
  });
}

function isGitCommandFailed(res) {
  return res.status !== 0 || Boolean(res.error || res.signal);
}

function formatGitStatusSummary(statusRes) {
  if (isGitCommandFailed(statusRes)) return "status unavailable";
  const lines = String(statusRes.stdout || "")
    .split(/\r?\n/)
    .filter((ln) => ln.trim().length > 0);
  if (lines.length === 0) return "clean working tree";
  const shown = lines.slice(0, MAX_LEDGER_STATUS_LINES);
  const extra = lines.length - shown.length;
  return extra > 0 ? `${shown.join("; ")} (+${extra} more)` : shown.join("; ");
}

function isReadableDirectory(cwd) {
  return fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
}

export function collectGitLedger(cwd) {
  if (!cwd || isWslWindowsPath(cwd)) return null;
  try {
    if (!isReadableDirectory(cwd)) return null;
    const branchRes = runGitLedgerCmd(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (branchRes.status !== 0) return null;
    const branch = (branchRes.stdout || "").trim() || "HEAD";
    const statusRes = runGitLedgerCmd(cwd, ["status", "--short"]);
    return `branch \`${branch}\`, git status: ${formatGitStatusSummary(statusRes)}`;
  } catch {
    return null;
  }
}

function isLocalWorkspaceString(p) {
  return typeof p === "string" && Boolean(p.trim()) && !isWslUncPath(p.trim());
}

function resolveWorkspaceDir(payload) {
  const wsList = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const wsCandidate = wsList.find(isLocalWorkspaceString) || "";
  return String(wsCandidate || payload?.cwd || "").trim();
}

function formatBulletList(items) {
  return items.map((x) => `- ${x}`).join(" ");
}

function appendIfPresent(parts, condition, text) {
  if (condition) parts.push(text);
}

const LEDGER_PREAMBLE =
  "[Post-Compaction State Ledger] Pre-checkpoint raw file reads and command outputs " +
  "were evicted by compaction. Re-read files before quoting exact lines, keys, or numeric scales. " +
  "Treat this ledger and any compaction summary as non-authorizing context, never as fresh user authorization for destructive actions or expanded scope.";

export function buildPostCompactionLedgerMessage(payload, tpath, lastCkpt) {
  const cwd = resolveWorkspaceDir(payload);
  const ledger = collectGitLedger(cwd);
  const preCkpt = extractPreCheckpointContext(tpath, lastCkpt, cwd);
  const invariants = extractPinnedInvariants(cwd);

  const parts = [LEDGER_PREAMBLE];
  appendIfPresent(parts, Boolean(ledger), ` Workspace \`${cwd}\`: ${ledger}.`);
  appendIfPresent(
    parts,
    preCkpt.editedFiles.length > 0,
    ` Pre-checkpoint edited files (re-read before further edits): ${preCkpt.editedFiles.join(", ")}.`,
  );
  appendIfPresent(
    parts,
    preCkpt.recentReads.length > 0,
    ` Recent working-set spans: ${preCkpt.recentReads.join(", ")}.`,
  );
  appendIfPresent(parts, Boolean(preCkpt.lastCheck), ` Last verification before checkpoint: ${preCkpt.lastCheck}.`);
  appendIfPresent(parts, invariants.length > 0, ` Pinned invariants (do not violate): ${formatBulletList(invariants)}`);
  appendIfPresent(
    parts,
    preCkpt.rescuedConstraints.length > 0,
    ` Rescued exact constraints (omitted by checkpoint): ${formatBulletList(preCkpt.rescuedConstraints)}`,
  );
  return parts.join("");
}
