/**
 * Transcript parser, command classifier, and token/hygiene aggregator for `token-audit`.
 */

import fs from "node:fs";
import path from "node:path";
import { EDIT_TOOLS, isSubagentTranscript, stripBom, VERIFY_CMD_RE } from "../../../scripts/host-compat.mjs";

const BUILTIN_SUBAGENTS = new Set(["self", "research", "image-generator", "browser"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SPILL_OUTPUT_PATH_RE = /[/\\]\.system_generated[/\\]steps[/\\]\d+[/\\]output\.txt$/i;
const TASK_LOG_PATH_RE = /[/\\]\.system_generated[/\\]tasks[/\\][^/\\]+\.log$/i;
const HIGH_CONTEXT_IMAGE_THRESHOLD = 150_000;
const CACHE_DROP_MIN_PREV = 25_000;
const CACHE_DROP_MIN_UNCACHED = 25_000;
const IDLE_WAKEUP_MIN_SEC = 1_500;
const COMPACT_PREMATURE_SEC = 300;
const COMPACT_DORMANT_SEC = 86_400;
const COMPACT_LOW_SAVING_RATIO = 0.5;
const COMPRESSED_HEADER_RE =
  /^\[Compressed by workflow-hygiene@[^:]+:\s*([\d,]+)\s+chars\s*\/\s*[\d,]+\s+lines\s*->\s*([\d,]+)\s+chars\b/m;
const OVERSIZED_STEP_BYTES = 10_240;
const LOOP_WARN_THRESHOLD = 3;
const LOOP_CRITICAL_THRESHOLD = 6;
const LAZY_MCP_TOOLS = new Set(["call_mcp_tool", "list_resources", "read_resource"]);
const READ_FILE_TOOLS = new Set(["read_file", "view_file"]);

export const BILLABLE_CACHE_WEIGHT = 0.1;
export const BILLABLE_OUT_WEIGHT = 5;

const WRAPPER_PATTERNS = [
  /^set\s+-[a-zA-Z0-9+-]+(?:\s+-o\s+\S+|\s+pipefail)*\s*(?:&&|;|\r?\n)+\s*/,
  /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;|\r?\n)+\s*/,
  /^Set-Location\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;|\r?\n)+\s*/i,
  /^env\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/,
  /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/,
];

const MUTATING_SHELL_RE =
  /\b(?:(?:biome|prettier|eslint|ruff)\b[^\r\n;&|]*(?:--write|--fix)|cargo\s+fmt\b(?![^\r\n;&|]*--check)|git\s+(?:checkout|switch|reset|pull|merge|rebase|stash|apply|cherry-pick|restore|clean|rm|mv)\b|(?:sed|perl)\s+-i\b|(?:mv|cp|rm|touch|mkdir|tee|patch|chmod|chown)\s|(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|remove|update)\b|pip3?\s+install\b)/i;

const CMD_CLASSIFIERS = [
  [(c) => c.includes("codex exec") || c.includes("codex review"), "codex"],
  [(c) => c.includes("gh run watch"), "gh_run_watch"],
  [(c) => c.includes("gh run ") || c.includes("gh pr "), "gh_other"],
  [(c) => c.includes("gitnexus"), "gitnexus"],
  [(c) => c.includes("just gate"), "just_gate"],
  [(c) => c.includes("cargo deny"), "cargo_deny"],
  [(c) => c.includes("cargo clippy"), "cargo_clippy"],
  [(c) => c.includes("cargo check"), "cargo_check"],
  [(c) => c.includes("cargo test") || c.includes("cargo nextest"), "cargo_test"],
  [(c) => /\b(?:pnpm\s+test|npm\s+test|node\s+--test|pytest)\b/i.test(c), "test_runner"],
  [(c) => /^git\s+grep\b/i.test(c), "grep_rg"],
  [(c) => /^git\s+/i.test(c), "git"],
  [(c) => /\b(?:python3?\s+(?:-c\b|-(?:\s|$))|node\s+-e\b)/i.test(c), "inline_script"],
  [(c) => /\b(preflight|governor|harness)\b/i.test(c), "harness_reports"],
  [(c) => /\b(rg|grep|Select-String)\b/i.test(c), "grep_rg"],
  [(c) => /^(ls|dir|Get-ChildItem)\b/i.test(c), "ls"],
];

export function inc(map, key, by = 1) {
  map.set(key, (map.get(key) || 0) + by);
}

export function topEntries(map, limit) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function stableJson(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => stableJson(v)).join(",")}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(",")}}`;
}

function summarizeReadToolLabel(name, args) {
  const p = String(args.Path || args.AbsolutePath || "");
  return p ? `${name}:${path.basename(p)}` : name;
}

function summarizeToolLabel(name, args) {
  if (name === "run_command") return `run_command:${classifyCmd(args.CommandLine || "")}`;
  if (name === "call_mcp_tool") return `mcp:${args.ServerName || "?"}/${args.ToolName || "?"}`;
  if (READ_FILE_TOOLS.has(name)) return summarizeReadToolLabel(name, args);
  return name || "unknown";
}

function unwrapArg(val) {
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return val;
  }
}

function isPlainRecord(raw) {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function parseArgsObj(raw) {
  if (!isPlainRecord(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapArg(v);
  }
  return out;
}

function stripOnce(s) {
  for (const re of WRAPPER_PATTERNS) {
    const next = s.replace(re, "").trimStart();
    if (next !== s) return next;
  }
  return s;
}

function stripCommandWrappers(raw) {
  let s = String(raw || "").trim();
  for (;;) {
    const next = stripOnce(s);
    if (next === s) return s;
    s = next;
  }
}

function hasShellOperator(unquoted) {
  return /&&|\|\||[;|]/.test(unquoted);
}

export function isChainedShellCmd(cmd) {
  const s = String(cmd || "").trim();
  if (s.includes("\n")) return true;
  const unquoted = s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  return hasShellOperator(unquoted);
}

export function isPotentiallyMutatingShellCmd(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw) return false;
  const unquoted = raw.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  if (MUTATING_SHELL_RE.test(unquoted)) return true;
  const withoutSafeRedir = unquoted.replace(/\d*>&\d+|\d*>>?\s*\/dev\/null\b/g, "");
  return /(?:^|[^<])>>?/.test(withoutSafeRedir);
}

function normalizeReadPath(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/\\/g, "/");
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
}

function normalizeVerifyCmd(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ");
}

export function classifyCmd(cmd) {
  const c = stripCommandWrappers(cmd);
  for (const [matchFn, label] of CMD_CLASSIFIERS) {
    if (matchFn(c)) return label;
  }
  return "other";
}

function makeRoleBucket() {
  return {
    sessions: 0,
    turns: 0,
    toolTurns: 0,
    singleToolTurns: 0,
    uncachedIn: 0,
    cacheRead: 0,
    outTok: 0,
    billableEq: 0,
  };
}

function createAuditAccumulator() {
  return {
    totalTurns: 0,
    toolTurns: 0,
    zeroToolTurns: 0,
    singleToolTurns: 0,
    singleChainedCmdTurns: 0,
    genuineSingleToolTurns: 0,
    singleStreaksGe3: 0,
    maxSingleStreak: 0,
    singleToolKinds: new Map(),
    genuineSingleToolKinds: new Map(),
    singleCmdKinds: new Map(),
    uncachedIn: 0,
    cacheRead: 0,
    outTok: 0,
    singleUncachedIn: 0,
    singleCacheRead: 0,
    zeroToolCacheRead: 0,
    turnCacheReads: [],
    checkpoints: 0,
    rootStats: makeRoleBucket(),
    subagentStats: makeRoleBucket(),
    subagentModels: new Map(),
    subagentRequestedModels: new Map(),
    rootTurn1Tokens: [],
    cacheDrops: {
      count: 0,
      uncachedIn: 0,
      under120s: { count: 0, uncachedIn: 0 },
      over120s: { count: 0, uncachedIn: 0 },
      unknown: { count: 0, uncachedIn: 0 },
      idleWakeupDrains: { count: 0, uncachedIn: 0 },
      planModeDrops: { count: 0, uncachedIn: 0 },
      byCause: { system_wakeup: 0, user_input: 0, tool_step: 0, other: 0 },
      offenders: [],
    },
    planModeCalls: 0,
    promptMotifs: new Map(),
    modelSwitches: 0,
    compressorHits: 0,
    compressorSavedChars: 0,
    compactions: {
      total: 0,
      measured: 0,
      lowSaving: 0,
      premature: 0,
      dormant: 0,
      totalBefore: 0,
      totalAfter: 0,
      events: [],
    },
    bySurface: new Map(),
    loopSignals: { streaksGe3: 0, streaksGe6: 0, maxRepeat: 0, topSignatures: new Map() },
    readTotal: 0,
    readSmall: 0,
    redundantUnchangedReads: 0,
    highCtxImageReads: 0,
    spillRereads: 0,
    readPerFile: new Map(),
    redundantReadFiles: new Map(),
    skillReads: new Map(),
    cmdTotal: 0,
    cmdNonzero: 0,
    redundantVerifyReruns: 0,
    redundantVerifyCmds: new Map(),
    justGateTotal: 0,
    justGateFail: 0,
    grepCmds: 0,
    cbmCalls: 0,
    mcpServerCalls: new Map(),
    eagerMcpToolNames: new Set(),
    manageStatusPolls: 0,
    manageStatusStandaloneTurns: 0,
    scheduleStandaloneTurns: 0,
    mcpIndexStatusPolls: 0,
    editTotal: 0,
    editErrors: 0,
    defineSubagentCalls: 0,
    subagentBuiltinCalls: 0,
    subagentCustomCalls: new Map(),
    oversizedStepFiles: 0,
    oversizedStepBytes: 0,
    oversizedByKind: new Map(),
    oversizedCountByKind: new Map(),
  };
}

function getSurfaceBucket(bySurface, surf) {
  const key = surf || "unknown";
  let b = bySurface.get(key);
  if (!b) {
    b = {
      sessions: 0,
      turns: 0,
      toolTurns: 0,
      genuineSingleToolTurns: 0,
      modelSwitches: 0,
      editTotal: 0,
      editErrors: 0,
    };
    bySurface.set(key, b);
  }
  return b;
}

function createSessionState(item, acc) {
  const tpath = item.path;
  const convId = path.basename(path.dirname(path.dirname(path.dirname(tpath))));
  const stepsDir = path.join(path.dirname(path.dirname(tpath)), "steps");
  const isSub = isSubagentTranscript(tpath);
  const roleBucket = isSub ? acc.subagentStats : acc.rootStats;
  roleBucket.sessions += 1;
  const surfBucket = getSurfaceBucket(acc.bySurface, item.surface);
  surfBucket.sessions += 1;
  return {
    tpath,
    convId,
    stepsDir,
    isSub,
    roleBucket,
    surfBucket,
    pending: [],
    loadedReads: new Map(),
    passedVerifyCmds: new Set(),
    prevPlanner: null,
    prevModel: "",
    prevNonPlannerCause: "other",
    sessionTurns: 0,
    subModel: "",
    lastActiveTokens: 0,
    lastPlannerTs: Number.NaN,
    prevCkptTs: Number.NaN,
    sessionStartTs: Number.NaN,
    pendingCompaction: null,
    currentGenuineStreak: 0,
    lastTurnSig: "",
    lastTurnLabel: "",
    currentLoopCount: 0,
  };
}

function flushSessionStreak(sess, acc) {
  if (sess.currentGenuineStreak >= 3) acc.singleStreaksGe3 += 1;
  if (sess.currentGenuineStreak > acc.maxSingleStreak) acc.maxSingleStreak = sess.currentGenuineStreak;
  sess.currentGenuineStreak = 0;
}

function flushSessionLoop(sess, acc) {
  if (sess.currentLoopCount >= LOOP_WARN_THRESHOLD) {
    acc.loopSignals.streaksGe3 += 1;
    inc(acc.loopSignals.topSignatures, sess.lastTurnLabel || "unknown", sess.currentLoopCount);
  }
  if (sess.currentLoopCount >= LOOP_CRITICAL_THRESHOLD) acc.loopSignals.streaksGe6 += 1;
  if (sess.currentLoopCount > acc.loopSignals.maxRepeat) acc.loopSignals.maxRepeat = sess.currentLoopCount;
  sess.lastTurnSig = "";
  sess.lastTurnLabel = "";
  sess.currentLoopCount = 0;
}

function handleCheckpointEvent(ev, sess, acc) {
  acc.checkpoints += 1;
  acc.compactions.total += 1;
  const ckptTs = ev.created_at ? Date.parse(ev.created_at) : Number.NaN;
  sess.pendingCompaction = {
    convId: sess.convId.slice(0, 8),
    step: ev.step_index ?? sess.sessionTurns,
    beforeTokens: sess.lastActiveTokens,
    ckptTs,
    prevTs: sess.lastPlannerTs,
    prevCkptTs: sess.prevCkptTs,
    sessionStartTs: sess.sessionStartTs,
  };
  if (!Number.isNaN(ckptTs)) sess.prevCkptTs = ckptTs;
  sess.prevPlanner = null;
  sess.prevModel = "";
  sess.prevNonPlannerCause = "other";
  sess.loadedReads.clear();
  sess.passedVerifyCmds.clear();
  flushSessionStreak(sess, acc);
  flushSessionLoop(sess, acc);
}

function elapsedSec(endTs, startTs) {
  if (Number.isNaN(endTs) || Number.isNaN(startTs)) return Number.NaN;
  return (endTs - startTs) / 1000;
}

function isPrematureCompaction(pc, refTs) {
  const sincePrevCkpt = elapsedSec(refTs, pc.prevCkptTs);
  if (!Number.isNaN(sincePrevCkpt)) return sincePrevCkpt <= COMPACT_PREMATURE_SEC;
  const sinceStart = elapsedSec(refTs, pc.sessionStartTs);
  return !Number.isNaN(sinceStart) && sinceStart <= COMPACT_PREMATURE_SEC;
}

function measureCompactionRatio(compactions, beforeTokens, activeNow) {
  if (beforeTokens <= 0) return false;
  compactions.measured += 1;
  compactions.totalBefore += beforeTokens;
  compactions.totalAfter += activeNow;
  const isLowSaving = activeNow / beforeTokens > COMPACT_LOW_SAVING_RATIO;
  if (isLowSaving) compactions.lowSaving += 1;
  return isLowSaving;
}

function recordPendingCompaction(sess, acc, activeNow, curTs) {
  const pc = sess.pendingCompaction;
  if (pc === null) return;
  const refTs = !Number.isNaN(pc.ckptTs) ? pc.ckptTs : curTs;
  const idleGap = elapsedSec(refTs, pc.prevTs);
  const isPremature = isPrematureCompaction(pc, refTs);
  const isDormant = !Number.isNaN(idleGap) && idleGap >= COMPACT_DORMANT_SEC;
  const isLowSaving = measureCompactionRatio(acc.compactions, pc.beforeTokens, activeNow);
  if (isPremature) acc.compactions.premature += 1;
  if (isDormant) acc.compactions.dormant += 1;
  acc.compactions.events.push({
    convId: pc.convId,
    step: pc.step,
    beforeTokens: pc.beforeTokens,
    afterTokens: activeNow,
    lowSaving: isLowSaving,
    premature: isPremature,
    dormant: isDormant,
  });
  sess.pendingCompaction = null;
}

function bucketCacheDropGap(cacheDrops, gapSec, uIn, cause) {
  if (Number.isNaN(gapSec)) {
    cacheDrops.unknown.count += 1;
    cacheDrops.unknown.uncachedIn += uIn;
    return;
  }
  if (gapSec < 120) {
    cacheDrops.under120s.count += 1;
    cacheDrops.under120s.uncachedIn += uIn;
    return;
  }
  cacheDrops.over120s.count += 1;
  cacheDrops.over120s.uncachedIn += uIn;
  if (cause === "system_wakeup" && gapSec >= IDLE_WAKEUP_MIN_SEC) {
    cacheDrops.idleWakeupDrains.count += 1;
    cacheDrops.idleWakeupDrains.uncachedIn += uIn;
  }
}

function isCacheDrop(prev, uIn, uCr) {
  if (prev === null || prev.cacheRead < CACHE_DROP_MIN_PREV) return false;
  return uIn > CACHE_DROP_MIN_UNCACHED && uCr < prev.cacheRead * 0.7;
}

function isPlanModeToolList(tools) {
  return Array.isArray(tools) && tools.some((t) => t === "enter_plan_mode" || t === "exit_plan_mode");
}

function recordCacheDropIfNeeded(dropCtx, sess, acc) {
  const { ev, uIn, uCr, curTs, curToolLabels } = dropCtx;
  if (!isCacheDrop(sess.prevPlanner, uIn, uCr)) return;

  const { cacheDrops } = acc;
  cacheDrops.count += 1;
  cacheDrops.uncachedIn += uIn;
  cacheDrops.byCause[sess.prevNonPlannerCause] = (cacheDrops.byCause[sess.prevNonPlannerCause] || 0) + 1;
  if (isPlanModeToolList(sess.prevPlanner.tools) || isPlanModeToolList(curToolLabels)) {
    cacheDrops.planModeDrops.count += 1;
    cacheDrops.planModeDrops.uncachedIn += uIn;
  }
  const gapSec = elapsedSec(curTs, sess.prevPlanner.ts);
  bucketCacheDropGap(cacheDrops, gapSec, uIn, sess.prevNonPlannerCause);
  cacheDrops.offenders.push({
    convId: sess.convId.slice(0, 8),
    step: ev.step_index ?? sess.sessionTurns,
    uncachedIn: uIn,
    prevCacheRead: sess.prevPlanner.cacheRead,
    gapSec: Number.isNaN(gapSec) ? null : Math.round(gapSec),
    cause: sess.prevNonPlannerCause,
    prevTools: sess.prevPlanner.tools,
    curTools: curToolLabels,
  });
}

function recordStandalonePollTool(name0, args0, acc) {
  if (name0 === "manage_task" && args0.Action === "status") {
    acc.manageStatusStandaloneTurns += 1;
  } else if (name0 === "schedule") {
    acc.scheduleStandaloneTurns += 1;
  }
}

function isChainedCommandCall(name, args) {
  return name === "run_command" && isChainedShellCmd(args.CommandLine || "");
}

function recordSingleToolMetrics(turnCtx, sess, acc) {
  const { tc0, uIn, uCr } = turnCtx;
  acc.singleToolTurns += 1;
  sess.roleBucket.singleToolTurns += 1;
  const name0 = tc0.name || "unknown";
  inc(acc.singleToolKinds, name0);
  const args0 = parseArgsObj(tc0.args);
  recordStandalonePollTool(name0, args0, acc);

  if (isChainedCommandCall(name0, args0)) {
    acc.singleChainedCmdTurns += 1;
    flushSessionStreak(sess, acc);
    return;
  }
  acc.genuineSingleToolTurns += 1;
  sess.surfBucket.genuineSingleToolTurns += 1;
  acc.singleUncachedIn += uIn;
  acc.singleCacheRead += uCr;
  inc(acc.genuineSingleToolKinds, name0);
  sess.currentGenuineStreak += 1;
  if (name0 === "run_command") inc(acc.singleCmdKinds, classifyCmd(args0.CommandLine || ""));
}

function isTrackableReadPath(filePath, normPath, byteOffset) {
  if (!normPath || byteOffset > 0) return false;
  return !SPILL_OUTPUT_PATH_RE.test(filePath) && !TASK_LOG_PATH_RE.test(filePath);
}

function computeReadRange(targs) {
  const s = targs.StartLine;
  const e = targs.EndLine;
  const isWhole = !Number.isInteger(s) && !Number.isInteger(e);
  const start = Number.isInteger(s) ? s : 1;
  const end = Number.isInteger(e) ? e : start + 799;
  return { start, end, isWhole };
}

function isReadRangeCovered(prevEntry, range) {
  if (range.isWhole) return prevEntry.wholeRead;
  return prevEntry.ranges.some((r) => r.start <= range.start && r.end >= range.end);
}

function trackLoadedReadRange(filePath, targs, sess, acc) {
  const normPath = normalizeReadPath(filePath);
  if (!isTrackableReadPath(filePath, normPath, Number(targs.ByteOffset || 0))) return null;

  const rangeEntry = computeReadRange(targs);
  const prevEntry = sess.loadedReads.get(normPath) || { wholeRead: false, ranges: [] };
  if (isReadRangeCovered(prevEntry, rangeEntry)) {
    acc.redundantUnchangedReads += 1;
    inc(acc.redundantReadFiles, `${filePath} (${sess.convId.slice(0, 8)})`);
    return null;
  }
  if (rangeEntry.isWhole) prevEntry.wholeRead = true;
  prevEntry.ranges.push(rangeEntry);
  sess.loadedReads.set(normPath, prevEntry);
  return { normPath, rangeEntry };
}

function isSmallLineSlice(targs) {
  const s = targs.StartLine;
  const e = targs.EndLine;
  if (!Number.isInteger(s) || !Number.isInteger(e)) return false;
  return e - s + 1 <= 150;
}

function isHighContextImageRead(filePath, activeTokens) {
  return activeTokens >= HIGH_CONTEXT_IMAGE_THRESHOLD && IMAGE_EXTS.has(path.extname(filePath).toLowerCase());
}

function recordReadFileTool(targs, sess, acc, activeTokens) {
  const filePath = String(targs.Path || targs.AbsolutePath || "");
  const skillMatch = /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i.exec(filePath);
  if (skillMatch?.[1]) inc(acc.skillReads, skillMatch[1].toLowerCase());
  acc.readTotal += 1;
  inc(acc.readPerFile, `${filePath} (${sess.convId.slice(0, 8)})`);
  if (SPILL_OUTPUT_PATH_RE.test(filePath)) acc.spillRereads += 1;
  if (isHighContextImageRead(filePath, activeTokens)) acc.highCtxImageReads += 1;
  if (isSmallLineSlice(targs)) acc.readSmall += 1;
  return trackLoadedReadRange(filePath, targs, sess, acc);
}

function recordRunCommandTool(targs, sess, acc) {
  acc.cmdTotal += 1;
  const cmdLine = String(targs.CommandLine || "");
  const kind = classifyCmd(cmdLine);
  if (kind === "just_gate") acc.justGateTotal += 1;
  if (kind === "grep_rg") acc.grepCmds += 1;
  if (isPotentiallyMutatingShellCmd(cmdLine)) {
    sess.loadedReads.clear();
    sess.passedVerifyCmds.clear();
    return { kind, meta: null };
  }
  if (!VERIFY_CMD_RE.test(cmdLine)) return { kind, meta: null };
  const normCmd = normalizeVerifyCmd(cmdLine);
  if (sess.passedVerifyCmds.has(normCmd)) {
    acc.redundantVerifyReruns += 1;
    inc(acc.redundantVerifyCmds, kind);
  }
  return { kind, meta: { verifyNormCmd: normCmd } };
}

function recordInvokeSubagent(targs, acc) {
  const subType = String(targs.TypeName || "").trim();
  if (BUILTIN_SUBAGENTS.has(subType)) acc.subagentBuiltinCalls += 1;
  else inc(acc.subagentCustomCalls, subType || "<empty>");
  inc(acc.subagentRequestedModels, String(targs.Model || "inherit").trim() || "inherit");
}

function isCbmIndexStatusPoll(targs) {
  return targs.ToolName === "index_repository" && targs.Arguments?.status === true;
}

function recordLazyMcpCall(name, targs, acc) {
  const srv = String(targs.ServerName || "").trim();
  if (srv) inc(acc.mcpServerCalls, srv);
  if (name !== "call_mcp_tool" || srv !== "codebase-memory-mcp") return;
  acc.cbmCalls += 1;
  if (isCbmIndexStatusPoll(targs)) acc.mcpIndexStatusPolls += 1;
}

function recordMcpOrSubagentTool(name, targs, acc) {
  if (name === "define_subagent") {
    acc.defineSubagentCalls += 1;
    return;
  }
  if (name === "invoke_subagent") {
    recordInvokeSubagent(targs, acc);
    return;
  }
  if (LAZY_MCP_TOOLS.has(name)) {
    recordLazyMcpCall(name, targs, acc);
    return;
  }
  if (!name.startsWith("mcp_")) return;
  acc.eagerMcpToolNames.add(name);
  if (name.startsWith("mcp_codebase-memory-mcp_")) acc.cbmCalls += 1;
}

function recordEditTool(name, targs, sess, acc) {
  if (name === "edit_file") {
    acc.editTotal += 1;
    sess.surfBucket.editTotal += 1;
  }
  const editPath = normalizeReadPath(targs.Path || targs.TargetFile || targs.path || "");
  if (editPath) sess.loadedReads.delete(editPath);
  sess.passedVerifyCmds.clear();
}

function recordToolCall(tc, sess, acc, activeTokens) {
  const name = tc.name || "";
  const targs = parseArgsObj(tc.args);
  if (READ_FILE_TOOLS.has(name)) {
    sess.pending.push([name, name, recordReadFileTool(targs, sess, acc, activeTokens)]);
    return;
  }
  if (name === "run_command") {
    const { kind, meta } = recordRunCommandTool(targs, sess, acc);
    sess.pending.push([name, kind, meta]);
    return;
  }
  if (name === "manage_task" && targs.Action === "status") acc.manageStatusPolls += 1;
  else if (name === "enter_plan_mode" || name === "exit_plan_mode") acc.planModeCalls += 1;
  else if (EDIT_TOOLS.has(name)) recordEditTool(name, targs, sess, acc);
  else recordMcpOrSubagentTool(name, targs, acc);
  sess.pending.push([name, name, null]);
}

function updateTurnLoopState(toolCalls, curToolLabels, sess, acc) {
  const turnSig = toolCalls.map((tc) => `${tc.name || ""}:${stableJson(parseArgsObj(tc.args))}`).join("|");
  const turnLabel = curToolLabels.join("+") || "unknown";
  if (turnSig === sess.lastTurnSig) {
    sess.currentLoopCount += 1;
    return;
  }
  flushSessionLoop(sess, acc);
  sess.lastTurnSig = turnSig;
  sess.lastTurnLabel = turnLabel;
  sess.currentLoopCount = 1;
}

function recordModelTelemetry(ev, sess, acc) {
  if (!ev.model) return;
  const curModel = String(ev.model);
  if (sess.isSub) sess.subModel = curModel;
  if (sess.prevModel && curModel !== sess.prevModel) {
    acc.modelSwitches += 1;
    sess.surfBucket.modelSwitches += 1;
  }
  sess.prevModel = curModel;
}

function updateTokenTotals(tokens, sess, acc) {
  const { uIn, uCr, uOut } = tokens;
  acc.uncachedIn += uIn;
  acc.cacheRead += uCr;
  acc.outTok += uOut;
  sess.roleBucket.uncachedIn += uIn;
  sess.roleBucket.cacheRead += uCr;
  sess.roleBucket.outTok += uOut;
  sess.roleBucket.billableEq += uIn + uCr * BILLABLE_CACHE_WEIGHT + uOut * BILLABLE_OUT_WEIGHT;
  acc.turnCacheReads.push(uCr);
}

function recordRootTurn1IfNeeded(sess, acc, activeNow) {
  if (sess.sessionTurns !== 1 || sess.isSub) return;
  if (activeNow > 0) acc.rootTurn1Tokens.push(activeNow);
}

function extractTurnTokens(ev) {
  return {
    uIn: Number(ev.input_tokens || 0),
    uCr: Number(ev.cache_read_tokens || 0),
    uOut: Number(ev.output_tokens || 0),
  };
}

function parseEventTimestamp(ev) {
  return ev.created_at ? Date.parse(ev.created_at) : Number.NaN;
}

function recordTurnCounters(sess, acc) {
  acc.totalTurns += 1;
  sess.sessionTurns += 1;
  sess.roleBucket.turns += 1;
  sess.surfBucket.turns += 1;
}

function recordZeroToolTurn(uCr, sess, acc) {
  acc.zeroToolTurns += 1;
  acc.zeroToolCacheRead += uCr;
  flushSessionStreak(sess, acc);
  flushSessionLoop(sess, acc);
}

function recordActiveToolTurn(turnCtx, sess, acc) {
  const { toolCalls, curToolLabels, tokens } = turnCtx;
  updateTurnLoopState(toolCalls, curToolLabels, sess, acc);
  acc.toolTurns += 1;
  sess.roleBucket.toolTurns += 1;
  sess.surfBucket.toolTurns += 1;
  if (toolCalls.length === 1) {
    recordSingleToolMetrics({ tc0: toolCalls[0], uIn: tokens.uIn, uCr: tokens.uCr }, sess, acc);
  } else {
    flushSessionStreak(sess, acc);
  }
  for (const tc of toolCalls) {
    recordToolCall(tc, sess, acc, tokens.uIn + tokens.uCr);
  }
}

function handlePlannerResponseEvent(ev, sess, acc) {
  recordTurnCounters(sess, acc);
  const tokens = extractTurnTokens(ev);
  const activeNow = tokens.uIn + tokens.uCr;
  const curTs = parseEventTimestamp(ev);
  if (Number.isNaN(sess.sessionStartTs) && !Number.isNaN(curTs)) sess.sessionStartTs = curTs;

  recordPendingCompaction(sess, acc, activeNow, curTs);
  sess.lastActiveTokens = activeNow;
  if (!Number.isNaN(curTs)) sess.lastPlannerTs = curTs;

  updateTokenTotals(tokens, sess, acc);
  recordRootTurn1IfNeeded(sess, acc, activeNow);
  recordModelTelemetry(ev, sess, acc);

  const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
  const curToolLabels = toolCalls.slice(0, 3).map((tc) => summarizeToolLabel(tc.name || "", parseArgsObj(tc.args)));
  recordCacheDropIfNeeded({ ev, uIn: tokens.uIn, uCr: tokens.uCr, curTs, curToolLabels }, sess, acc);
  sess.prevPlanner = { cacheRead: tokens.uCr, ts: curTs, tools: curToolLabels };
  sess.prevNonPlannerCause = "other";

  sess.pending.length = 0;
  if (toolCalls.length === 0) {
    recordZeroToolTurn(tokens.uCr, sess, acc);
    return;
  }
  recordActiveToolTurn({ toolCalls, curToolLabels, tokens }, sess, acc);
}

function isCompressibleTool(tname) {
  if (tname === "run_command" || tname === "call_mcp_tool") return true;
  return tname.startsWith("mcp_");
}

function isValidReduction(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return false;
  return before > after;
}

function recordCompressionSavings(tname, content, acc) {
  if (!isCompressibleTool(tname)) return;
  const compMatch = COMPRESSED_HEADER_RE.exec(content);
  if (!compMatch) return;
  const before = Number.parseInt(compMatch[1].replace(/,/g, ""), 10);
  const after = Number.parseInt(compMatch[2].replace(/,/g, ""), 10);
  if (!isValidReduction(before, after)) return;
  acc.compressorHits += 1;
  acc.compressorSavedChars += before - after;
}

function recordOversizedStepFile(stepsDir, stepIdx, label, acc) {
  if (stepIdx == null) return;
  const outTxt = path.join(stepsDir, String(stepIdx), "output.txt");
  try {
    const sz = fs.statSync(outTxt).size;
    if (sz > OVERSIZED_STEP_BYTES) {
      inc(acc.oversizedByKind, label, sz);
      inc(acc.oversizedCountByKind, label, 1);
    }
  } catch {
    // ignore missing step output file
  }
}

function rollbackFailedReadRange(sess, meta) {
  const entry = sess.loadedReads.get(meta.normPath);
  if (!entry) return;
  const idx = entry.ranges.indexOf(meta.rangeEntry);
  if (idx >= 0) entry.ranges.splice(idx, 1);
  entry.wholeRead = entry.ranges.some((r) => r.isWhole);
  if (!entry.wholeRead && entry.ranges.length === 0) sess.loadedReads.delete(meta.normPath);
}

function hasStepError(status, errStr) {
  return status === "ERROR" || Boolean(errStr);
}

function isCommandFailure(content, status, errStr) {
  if (hasStepError(status, errStr)) return true;
  const m = /Command exited with code (\d+)/.exec(content);
  return Boolean(m && m[1] !== "0");
}

function handleGenericRunCommand(ctx, sess, acc) {
  if (isCommandFailure(ctx.content, ctx.status, ctx.errStr)) {
    acc.cmdNonzero += 1;
    if (ctx.kind === "just_gate") acc.justGateFail += 1;
  } else if (ctx.meta?.verifyNormCmd) {
    sess.passedVerifyCmds.add(ctx.meta.verifyNormCmd);
  }
  recordOversizedStepFile(sess.stepsDir, ctx.stepIdx, ctx.kind, acc);
}

function isEditTargetMiss(content) {
  const lower = content.toLowerCase();
  return lower.includes("target") && lower.includes("not found");
}

function shouldRollbackRead(ctx, failed) {
  if (!failed || !ctx.meta?.normPath) return false;
  return READ_FILE_TOOLS.has(ctx.tname);
}

function isEditError(ctx, failed) {
  if (ctx.tname !== "edit_file") return false;
  return failed || isEditTargetMiss(ctx.content);
}

function handleGenericOtherTool(ctx, sess, acc) {
  const failed = hasStepError(ctx.status, ctx.errStr);
  if (shouldRollbackRead(ctx, failed)) rollbackFailedReadRange(sess, ctx.meta);
  if (isEditError(ctx, failed)) {
    acc.editErrors += 1;
    sess.surfBucket.editErrors += 1;
  }
  recordOversizedStepFile(sess.stepsDir, ctx.stepIdx, `tool:${ctx.tname || "unknown"}`, acc);
}

function handleGenericEvent(ev, sess, acc) {
  sess.prevNonPlannerCause = "tool_step";
  if (sess.pending.length === 0) return;
  const [tname, kind, meta] = sess.pending.shift();
  const content = String(ev.content || "");
  recordCompressionSavings(tname, content, acc);
  const ctx = {
    tname,
    kind,
    meta,
    content,
    status: String(ev.status || ""),
    errStr: String(ev.error || ""),
    stepIdx: ev.step_index,
  };
  if (tname === "run_command") handleGenericRunCommand(ctx, sess, acc);
  else handleGenericOtherTool(ctx, sess, acc);
}

function scanSessionOversizedSteps(stepsDir, acc) {
  if (!fs.existsSync(stepsDir) || !fs.statSync(stepsDir).isDirectory()) return;
  for (const entry of fs.readdirSync(stepsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const outFile = path.join(stepsDir, entry.name, "output.txt");
    try {
      const sz = fs.statSync(outFile).size;
      if (sz > OVERSIZED_STEP_BYTES) {
        acc.oversizedStepFiles += 1;
        acc.oversizedStepBytes += sz;
      }
    } catch {
      // ignore missing output file
    }
  }
}

function extractPromptMotif(rawContent) {
  const cleaned = String(rawContent || "")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .trim();
  const req = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(cleaned);
  const body = (req ? req[1] : cleaned).trim().replace(/\s+/g, " ");
  if (!body) return "";
  const slash = /^(\/[a-zA-Z0-9_:-]+)/.exec(body);
  if (slash) return slash[1];
  return body.length >= 60 ? `${body.slice(0, 60)}...` : "";
}

function recordUserInputMotif(ev, sess, acc) {
  if (sess.isSub) return;
  const motif = extractPromptMotif(ev.content);
  if (motif) inc(acc.promptMotifs, motif);
}

function dispatchTranscriptEvent(ev, sess, acc) {
  const evType = ev.type || "";
  if (evType === "CHECKPOINT") {
    handleCheckpointEvent(ev, sess, acc);
  } else if (evType === "USER_INPUT") {
    sess.prevNonPlannerCause = "user_input";
    sess.passedVerifyCmds.clear();
    recordUserInputMotif(ev, sess, acc);
    flushSessionStreak(sess, acc);
    flushSessionLoop(sess, acc);
  } else if (evType === "SYSTEM_MESSAGE") {
    sess.prevNonPlannerCause = String(ev.content || "").includes("[Message]") ? "system_wakeup" : "other";
  } else if (evType === "PLANNER_RESPONSE") {
    handlePlannerResponseEvent(ev, sess, acc);
  } else if (evType === "GENERIC") {
    handleGenericEvent(ev, sess, acc);
  }
}

function parseJsonLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function auditSingleTranscript(item, acc) {
  const sess = createSessionState(item, acc);
  const lines = stripBom(fs.readFileSync(sess.tpath, "utf8")).split(/\r?\n/);
  for (const rawLine of lines) {
    const ev = parseJsonLine(rawLine);
    if (ev) dispatchTranscriptEvent(ev, sess, acc);
  }
  flushSessionStreak(sess, acc);
  flushSessionLoop(sess, acc);
  if (sess.isSub && sess.sessionTurns > 0) inc(acc.subagentModels, sess.subModel || "unknown");
  scanSessionOversizedSteps(sess.stepsDir, acc);
}

export function auditTranscriptFiles(transcriptEntries) {
  const acc = createAuditAccumulator();
  for (const item of transcriptEntries) {
    auditSingleTranscript(item, acc);
  }
  acc.rootStats.billableEq = Math.round(acc.rootStats.billableEq);
  acc.subagentStats.billableEq = Math.round(acc.subagentStats.billableEq);
  acc.cacheDrops.offenders.sort((a, b) => b.uncachedIn - a.uncachedIn);

  return {
    sessionsCount: transcriptEntries.length,
    sessionsLabels: transcriptEntries.map((e) => {
      const cid = path.basename(path.dirname(path.dirname(path.dirname(e.path)))).slice(0, 8);
      return `${cid}(${e.surface})`;
    }),
    ...acc,
  };
}
