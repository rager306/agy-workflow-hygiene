#!/usr/bin/env node
/**
 * Cross-platform Antigravity `PostInvocation` safety & bounded-autonomy guard:
 *   1. Loop Circuit Breaker (always on unless `AGY_LOOP_GUARD=0|off`):
 *      - Scans a bounded tail of `transcriptPath` since the last USER_INPUT/CHECKPOINT.
 *      - Detects consecutive identical tool-call signatures and identical alternating A<->B cycles.
 *      - At >= nudgeThreshold (default 5): injects ONE recovery directive per episode.
 *      - At >= terminateThreshold (default 8): emits `terminationBehavior: "terminate"`
 *        to halt runaway quota/file-clobber loops cleanly.
 *   2. Reactive Wakeup Polling Guard (always on unless `AGY_POLL_GUARD=0|off`):
 *      - Detects consecutive polling-only turns (`manage_task(Action="status")`,
 *        `index_status`, `agent_run_status`, `datalake_job_status`) even when task IDs vary.
 *      - At >= pollNudgeThreshold (default 2): emits ONE concise R1 directive per polling
 *        episode without terminating.
 *   3. Opt-in Bounded Post-Write Verification Gate (`AGY_VERIFY_GATE=1` or `.agy-verify-gate`):
 *      - Root conversations only (skips subagents).
 *      - If source files were edited since the last USER_INPUT and the model stops
 *        (no pending tool calls) without running any test/lint/build command after
 *        the last source edit, emits `terminationBehavior: "force_continue"` AT MOST ONCE
 *        per edit epoch.
 *
 * Strictly state-signature gated so normal turns emit `{}` with zero prompt-cache impact.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logLine } from "./herdr-metrics.mjs";
import {
  EDIT_TOOLS,
  installHookWatchdog,
  isSubagentPayload,
  isSubagentTranscript,
  isWslUncPath,
  parseTranscriptToolArgs,
  readBoundedStdinAsync,
  readJsonFileSafe,
  readPluginVersion,
  resolveDataDirs,
  resolveSharedSessionId,
  sanitizeConvId,
  stripBom,
  VERIFY_CMD_RE,
  writeFileAtomic,
} from "./host-compat.mjs";
import {
  buildLoopJudgeMessage,
  DEFAULT_LOOP_COOLDOWN_TURNS,
  DEFAULT_LOOP_POST_NUDGE_COOLDOWN,
  detectLoopSuspicion,
  evaluateLoopDecision,
  resolveLoopJudgeConfig,
} from "./loop-decision.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const DEFAULT_NUDGE_THRESHOLD = 5;
export const DEFAULT_TERMINATE_THRESHOLD = 8;
export const DEFAULT_POLL_NUDGE_THRESHOLD = 2;
export const DEFAULT_PLAN_MODE_CACHE_THRESHOLD = 150_000;
export const DEFAULT_CODESCENE_POLL_THRESHOLD = 3;
export const GUARD_TAIL_BYTES = 128 * 1024;

const STATUS_POLL_MCP_TOOLS = new Set(["index_status", "agent_run_status", "datalake_job_status"]);
const EAGER_STATUS_POLL_RE = /^mcp_.*(?:_index_status|_agent_run_status|_job_status)$/i;
const CODESCENE_POLL_TOOLS = new Set(["code_health_score", "code_health_review"]);
const GIT_COMMIT_BOUNDARY_RE = /\bgit(?:\s+-C\s+\S+)?\s+(?:add|commit)\b/i;

const SOURCE_CODE_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
  ".sql",
]);

function parsePositiveInt(raw, fallback, min = 2) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function isDisabledEnv(val) {
  const s = String(val ?? "")
    .trim()
    .toLowerCase();
  return s === "0" || s === "off" || s === "false" || s === "disabled";
}

function isEnabledEnv(val) {
  const s = String(val ?? "")
    .trim()
    .toLowerCase();
  return s === "1" || s === "on" || s === "true" || s === "yes";
}

function readRawTailText(transcriptPath, maxBytes) {
  const st = fs.statSync(transcriptPath);
  if (!st.isFile() || st.size === 0) return "";
  const readSize = Math.min(st.size, maxBytes);
  const start = st.size - readSize;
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
  const text = buf.subarray(0, bytesRead).toString("utf8");
  if (start === 0) return stripBom(text);
  const nl = text.indexOf("\n");
  return nl >= 0 ? text.slice(nl + 1) : "";
}

function parseJsonlEvents(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      // skip partial/malformed line
    }
  }
  return events;
}

function readTailEvents(transcriptPath, maxBytes = GUARD_TAIL_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  try {
    const text = readRawTailText(transcriptPath, maxBytes);
    return text ? parseJsonlEvents(text) : [];
  } catch {
    return [];
  }
}

function toolCallSignature(tc) {
  const name = String(tc?.name || "").trim();
  if (!name) return "";
  const args = parseTranscriptToolArgs(tc);
  const keyObj = {};
  for (const k of Object.keys(args).sort()) {
    keyObj[k] = args[k];
  }
  const digest = crypto.createHash("sha256").update(JSON.stringify(keyObj), "utf8").digest("hex").slice(0, 12);
  return `${name}:${digest}`;
}

function extractTargetPath(args) {
  return String(args?.Path || args?.TargetFile || args?.path || "").trim();
}

function isSourceEditCall(tc) {
  if (!EDIT_TOOLS.has(String(tc?.name || ""))) return false;
  const target = extractTargetPath(parseTranscriptToolArgs(tc));
  return Boolean(target && SOURCE_CODE_EXTS.has(path.extname(target).toLowerCase()));
}

function isVerifyCommandCall(tc) {
  if (String(tc?.name || "") !== "run_command") return false;
  const args = parseTranscriptToolArgs(tc);
  const cmd = String(args?.CommandLine || args?.command || "").trim();
  return Boolean(cmd && VERIFY_CMD_RE.test(cmd));
}

export function getStatusPollingLabel(tc) {
  const name = String(tc?.name || "").trim();
  if (!name) return "";
  if (name === "manage_task") {
    const args = parseTranscriptToolArgs(tc);
    const action = String(args?.Action || args?.action || "")
      .trim()
      .toLowerCase();
    return action === "status" ? "manage_task(status)" : "";
  }
  if (name === "call_mcp_tool") {
    const args = parseTranscriptToolArgs(tc);
    const toolName = String(args?.ToolName || args?.toolName || "").trim();
    return STATUS_POLL_MCP_TOOLS.has(toolName) ? `mcp:${toolName}` : "";
  }
  return EAGER_STATUS_POLL_RE.test(name) ? name : "";
}

export function isStatusPollingCall(tc) {
  return Boolean(getStatusPollingLabel(tc));
}

export function isPollingOnlyTurn(calls) {
  return Array.isArray(calls) && calls.length > 0 && calls.every(isStatusPollingCall);
}

function isLazyCodeScenePollCall(tc) {
  const args = parseTranscriptToolArgs(tc);
  const srv = String(args?.ServerName || args?.serverName || "").trim();
  const tool = String(args?.ToolName || args?.toolName || "").trim();
  return srv === "codescene" && CODESCENE_POLL_TOOLS.has(tool);
}

function isEagerCodeScenePollName(name) {
  return name === "mcp_codescene_code_health_score" || name === "mcp_codescene_code_health_review";
}

export function isCodeSceneMidEditPollCall(tc) {
  const name = String(tc?.name || "").trim();
  if (name === "call_mcp_tool") return isLazyCodeScenePollCall(tc);
  return isEagerCodeScenePollName(name);
}

function isCommitBoundaryCommand(tc) {
  if (String(tc?.name || "") !== "run_command") return false;
  const args = parseTranscriptToolArgs(tc);
  return GIT_COMMIT_BOUNDARY_RE.test(String(args?.CommandLine || args?.command || ""));
}

function hasEnterPlanModeCall(calls) {
  return calls.some((tc) => String(tc?.name || "").trim() === "enter_plan_mode");
}

function extractActiveTokens(ev) {
  return Number(ev?.input_tokens || 0) + Number(ev?.cache_read_tokens || 0);
}

function findActiveTurnWindow(events) {
  let startIdx = 0;
  let lastBoundaryStep = -1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === "USER_INPUT" || ev?.type === "CHECKPOINT") {
      startIdx = i + 1;
      lastBoundaryStep = typeof ev.step_index === "number" ? ev.step_index : i;
    }
  }
  return { startIdx, lastBoundaryStep };
}

function buildPlannerTurnRecord(stepIdx, calls) {
  const sigs = calls.map(toolCallSignature).filter(Boolean);
  const pollLabels = isPollingOnlyTurn(calls) ? [...new Set(calls.map(getStatusPollingLabel).filter(Boolean))] : [];
  return {
    stepIdx,
    sig: sigs.join("|"),
    label: calls.map((c) => String(c?.name || "?")).join("+"),
    isPollingOnly: pollLabels.length > 0,
    pollLabel: pollLabels.join("+"),
  };
}

function recordCodeSceneCall(tc, stepIdx, state) {
  if (isCommitBoundaryCommand(tc)) {
    state.codesceneMidEditPolls = 0;
    state.codescenePollStartStep = -1;
    return;
  }
  if (!isCodeSceneMidEditPollCall(tc)) return;
  if (state.codescenePollStartStep < 0) state.codescenePollStartStep = stepIdx;
  state.codesceneMidEditPolls += 1;
}

function recordToolCallTracking(tc, stepIdx, state) {
  if (isSourceEditCall(tc)) state.lastSourceEditStep = stepIdx;
  if (isVerifyCommandCall(tc)) state.lastVerifyStep = stepIdx;
  recordCodeSceneCall(tc, stepIdx, state);
}

function updateWindowTracking(calls, stepIdx, ev, state) {
  const isLatestPlanMode = hasEnterPlanModeCall(calls);
  state.latestPlanModeStep = isLatestPlanMode ? stepIdx : -1;
  state.latestPlanModeTokens = isLatestPlanMode ? extractActiveTokens(ev) : 0;
  for (const tc of calls) recordToolCallTracking(tc, stepIdx, state);
}

function recordWindowPoll(record, stepIdx, state) {
  if (!record.isPollingOnly) return;
  state.windowPollTurns += 1;
  if (state.windowPollFirstStep < 0) state.windowPollFirstStep = stepIdx;
  if (record.pollLabel) state.windowPollLabels.add(record.pollLabel);
}

function createPlannerWindowState() {
  return {
    plannerTurns: [],
    lastSourceEditStep: -1,
    lastVerifyStep: -1,
    lastPlannerHasToolCalls: true,
    lastPlannerStep: -1,
    latestPlanModeStep: -1,
    latestPlanModeTokens: 0,
    codesceneMidEditPolls: 0,
    codescenePollStartStep: -1,
    windowPollTurns: 0,
    windowPollFirstStep: -1,
    windowPollLabels: new Set(),
  };
}

function processPlannerEvent(ev, idx, state) {
  const stepIdx = typeof ev.step_index === "number" ? ev.step_index : idx;
  state.lastPlannerStep = stepIdx;
  const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
  state.lastPlannerHasToolCalls = calls.length > 0;
  if (calls.length === 0) {
    state.plannerTurns.length = 0;
    state.latestPlanModeStep = -1;
    state.latestPlanModeTokens = 0;
    return;
  }
  const record = buildPlannerTurnRecord(stepIdx, calls);
  if (record.sig) state.plannerTurns.push(record);
  recordWindowPoll(record, stepIdx, state);
  updateWindowTracking(calls, stepIdx, ev, state);
}

function extractPlannerWindow(events, startIdx) {
  const state = createPlannerWindowState();
  for (let i = startIdx; i < events.length; i += 1) {
    if (events[i]?.type === "PLANNER_RESPONSE") processPlannerEvent(events[i], i, state);
  }
  return state;
}

function detectRepeatStreak(plannerTurns) {
  if (plannerTurns.length === 0) {
    return { repeatCount: 0, repeatSig: "", repeatLabel: "", streakStartStep: -1 };
  }
  const last = plannerTurns[plannerTurns.length - 1];
  let repeatCount = 0;
  let streakStartStep = last.stepIdx;
  for (let i = plannerTurns.length - 1; i >= 0; i -= 1) {
    if (plannerTurns[i].sig !== last.sig) break;
    repeatCount += 1;
    streakStartStep = plannerTurns[i].stepIdx;
  }
  return { repeatCount, repeatSig: last.sig, repeatLabel: last.label, streakStartStep };
}

function detectCycle2Streak(plannerTurns) {
  const empty = { cycle2Count: 0, cycle2Sig: "", cycle2Label: "", cycle2StartStep: -1 };
  if (plannerTurns.length < 4) return empty;
  const b = plannerTurns[plannerTurns.length - 1];
  const a = plannerTurns[plannerTurns.length - 2];
  if (!a.sig || !b.sig || a.sig === b.sig) return empty;

  let altLen = 0;
  let startIdx = plannerTurns.length - 1;
  for (let i = plannerTurns.length - 1; i >= 0; i -= 1) {
    const expectedSig = (plannerTurns.length - 1 - i) % 2 === 0 ? b.sig : a.sig;
    if (plannerTurns[i].sig !== expectedSig) break;
    altLen += 1;
    startIdx = i;
  }

  const cycle2Count = Math.floor(altLen / 2);
  if (cycle2Count < 2) return empty;

  const first = plannerTurns[startIdx];
  const second = plannerTurns[startIdx + 1];
  return {
    cycle2Count,
    cycle2Sig: a.sig < b.sig ? `${a.sig}<->${b.sig}` : `${b.sig}<->${a.sig}`,
    cycle2Label: `${first.label} <-> ${second.label}`,
    cycle2StartStep: first.stepIdx,
  };
}

function detectPollingStreak(plannerTurns) {
  if (plannerTurns.length === 0 || !plannerTurns[plannerTurns.length - 1].isPollingOnly) {
    return { pollCount: 0, pollLabel: "", pollStartStep: -1 };
  }
  let pollCount = 0;
  let pollStartStep = -1;
  const labels = new Set();
  for (let i = plannerTurns.length - 1; i >= 0; i -= 1) {
    const turn = plannerTurns[i];
    if (!turn.isPollingOnly) break;
    pollCount += 1;
    pollStartStep = turn.stepIdx;
    if (turn.pollLabel) labels.add(turn.pollLabel);
  }
  return { pollCount, pollLabel: [...labels].join(", "), pollStartStep };
}

/**
 * Analyze the active turn window (since the latest USER_INPUT / CHECKPOINT) for:
 *   - trailing identical planner tool-call repeat streak & A<->B cycle2 streak
 *   - trailing consecutive status-polling-only turns (R1 reactive wakeup guard)
 *   - whether source files were edited without a subsequent verification command
 *   - whether the latest planner response has no pending tool calls (stopping)
 */
export function analyzeRecentTrajectory(events) {
  const { startIdx, lastBoundaryStep } = findActiveTurnWindow(events);
  const window = extractPlannerWindow(events, startIdx);
  const repeat = detectRepeatStreak(window.plannerTurns);
  const cycle2 = detectCycle2Streak(window.plannerTurns);
  const polling = detectPollingStreak(window.plannerTurns);

  return {
    lastBoundaryStep,
    lastPlannerStep: window.lastPlannerStep,
    lastPlannerHasToolCalls: window.lastPlannerHasToolCalls,
    ...repeat,
    ...cycle2,
    ...polling,
    lastSourceEditStep: window.lastSourceEditStep,
    lastVerifyStep: window.lastVerifyStep,
    unverifiedSourceEdit: window.lastSourceEditStep >= 0 && window.lastSourceEditStep > window.lastVerifyStep,
    latestPlanModeStep: window.latestPlanModeStep,
    latestPlanModeTokens: window.latestPlanModeTokens,
    codesceneMidEditPolls: window.codesceneMidEditPolls,
    codescenePollStartStep: window.codescenePollStartStep,
    windowPollTurns: window.windowPollTurns,
    windowPollFirstStep: window.windowPollFirstStep,
    windowPollLabel: [...window.windowPollLabels].join(", "),
  };
}

function hasWorkspaceVerifyMarker(ws) {
  if (typeof ws !== "string") return false;
  const trimmed = ws.trim();
  if (!trimmed || isWslUncPath(trimmed)) return false;
  try {
    return fs.existsSync(path.join(trimmed, ".agy-verify-gate"));
  } catch {
    return false;
  }
}

function isVerifyGateEnabled(payload, env) {
  if (isDisabledEnv(env.AGY_VERIFY_GATE)) return false;
  if (isEnabledEnv(env.AGY_VERIFY_GATE)) return true;
  const workspaces = [
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    ...(typeof payload?.cwd === "string" ? [payload.cwd] : []),
  ];
  return workspaces.some(hasWorkspaceVerifyMarker);
}

function loadGuardState(stateDir, convId) {
  const safe = sanitizeConvId(convId);
  if (!safe) return {};
  const parsed = readJsonFileSafe(path.join(stateDir, `${safe}.guard.json`));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function saveGuardState(stateDir, convId, state) {
  const safe = sanitizeConvId(convId);
  if (!safe) return;
  try {
    writeFileAtomic(path.join(stateDir, `${safe}.guard.json`), `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // fail open
  }
}

function buildSystemInject(message, terminationBehavior) {
  const result = { injectSteps: [{ systemMessage: { systemMessage: message } }] };
  if (terminationBehavior) result.terminationBehavior = terminationBehavior;
  return result;
}

function evaluateRepeatLoop(traj, state, stateDir, convId, nudgeAt, terminateAt) {
  if (traj.repeatCount <= 0 || !traj.repeatSig) return null;
  const episodeKey = `${traj.streakStartStep}:${traj.repeatSig}`;

  if (traj.repeatCount >= terminateAt && state.last_terminated_episode !== episodeKey) {
    state.last_terminated_episode = episodeKey;
    state.last_nudged_episode = episodeKey;
    saveGuardState(stateDir, convId, state);
    return buildSystemInject(
      `[Loop Circuit Breaker] Stopped execution after ${traj.repeatCount} identical consecutive ` +
        `\`${traj.repeatLabel}\` tool calls (workflow-hygiene@${PLUGIN_VERSION}). Inspect the root cause before retrying.`,
      "terminate",
    );
  }

  if (traj.repeatCount >= nudgeAt && state.last_nudged_episode !== episodeKey) {
    state.last_nudged_episode = episodeKey;
    saveGuardState(stateDir, convId, state);
    return buildSystemInject(
      `[Loop Circuit Breaker] Detected ${traj.repeatCount} identical consecutive \`${traj.repeatLabel}\` calls. ` +
        `Stop repeating the same call; re-read the target file or error output and switch strategy (auto-terminates at ${terminateAt}).`,
    );
  }
  return null;
}

function evaluateCycle2Loop(traj, state, stateDir, convId, nudgeAt, terminateAt) {
  const cycleNudgeAt = Math.max(3, Math.ceil(nudgeAt / 2));
  const cycleTerminateAt = Math.max(cycleNudgeAt + 1, Math.ceil(terminateAt / 2));
  if (traj.cycle2Count < cycleNudgeAt || !traj.cycle2Sig) return null;

  const cycleKey = `cycle2:${traj.cycle2StartStep}:${traj.cycle2Sig}`;
  if (traj.cycle2Count >= cycleTerminateAt && state.last_terminated_episode !== cycleKey) {
    state.last_terminated_episode = cycleKey;
    state.last_nudged_episode = cycleKey;
    saveGuardState(stateDir, convId, state);
    return buildSystemInject(
      `[Loop Circuit Breaker] Stopped execution after ${traj.cycle2Count} identical alternating ` +
        `\`${traj.cycle2Label}\` cycles (workflow-hygiene@${PLUGIN_VERSION}). Inspect the root cause before retrying.`,
      "terminate",
    );
  }

  if (state.last_nudged_episode !== cycleKey) {
    state.last_nudged_episode = cycleKey;
    saveGuardState(stateDir, convId, state);
    return buildSystemInject(
      `[Loop Circuit Breaker] Detected ${traj.cycle2Count} identical alternating \`${traj.cycle2Label}\` cycles. ` +
        `Stop ping-ponging between the same two calls; diagnose all reported errors and switch strategy (auto-terminates at ${cycleTerminateAt} cycles).`,
    );
  }
  return null;
}

function evaluateLoopBreaker(traj, state, stateDir, convId, env) {
  if (isDisabledEnv(env.AGY_LOOP_GUARD)) return null;
  const nudgeAt = parsePositiveInt(env.AGY_LOOP_NUDGE_THRESHOLD, DEFAULT_NUDGE_THRESHOLD, 2);
  const terminateAt = Math.max(
    nudgeAt + 1,
    parsePositiveInt(env.AGY_LOOP_TERMINATE_THRESHOLD, DEFAULT_TERMINATE_THRESHOLD, 3),
  );
  return (
    evaluateRepeatLoop(traj, state, stateDir, convId, nudgeAt, terminateAt) ??
    evaluateCycle2Loop(traj, state, stateDir, convId, nudgeAt, terminateAt)
  );
}

function isWindowPollHit(traj, pollNudgeAt) {
  if (traj.pollCount < 1 || traj.windowPollFirstStep < 0) return false;
  return traj.windowPollTurns >= Math.max(3, pollNudgeAt + 1);
}

function resolvePollingEpisode(traj, pollNudgeAt) {
  if (traj.pollCount >= pollNudgeAt && traj.pollStartStep >= 0) {
    return {
      key: `poll:${traj.pollStartStep}`,
      detail: `${traj.pollCount} consecutive status-polling turns (\`${traj.pollLabel}\`)`,
    };
  }
  if (isWindowPollHit(traj, pollNudgeAt)) {
    const label = traj.windowPollLabel || traj.pollLabel;
    return {
      key: `poll-win:${traj.windowPollFirstStep}`,
      detail: `${traj.windowPollTurns} standalone status-polling turns in this window (\`${label}\`)`,
    };
  }
  return null;
}

function evaluatePollingGuard(traj, state, stateDir, convId, env) {
  if (isDisabledEnv(env.AGY_POLL_GUARD)) return null;
  const pollNudgeAt = parsePositiveInt(env.AGY_POLL_NUDGE_THRESHOLD, DEFAULT_POLL_NUDGE_THRESHOLD, 2);
  const hit = resolvePollingEpisode(traj, pollNudgeAt);
  if (!hit || state.last_poll_nudged_episode === hit.key) return null;

  state.last_poll_nudged_episode = hit.key;
  saveGuardState(stateDir, convId, state);
  return buildSystemInject(
    `[Reactive Wakeup Guard] Detected ${hit.detail}. ` +
      "Stop polling background tasks or async indexers (R1); set `NotificationTimeoutSeconds` on `run_command` (fixed in agy 1.6.4), continue independent work, or end your turn cleanly and wait for reactive wakeup.",
  );
}

function shouldRunVerifyGate(payload, tpath, traj, env) {
  if (traj.lastPlannerHasToolCalls || !traj.unverifiedSourceEdit) return false;
  if (isSubagentPayload(payload) || isSubagentTranscript(tpath)) return false;
  return isVerifyGateEnabled(payload, env);
}

function evaluateVerifyGate(payload, tpath, traj, state, stateDir, convId, env) {
  if (!shouldRunVerifyGate(payload, tpath, traj, env)) return null;
  const editEpochKey = String(traj.lastSourceEditStep);
  if (state.last_verify_nudge_epoch === editEpochKey) return null;

  state.last_verify_nudge_epoch = editEpochKey;
  saveGuardState(stateDir, convId, state);
  return buildSystemInject(
    "[Verification Gate] Source files were edited without a subsequent test, lint, or typecheck run. " +
      "Run the relevant project check before concluding, or explain explicitly why verification cannot run here.",
    "force_continue",
  );
}

function persistGuardFlag(guardCtx, field, value) {
  guardCtx.state[field] = value;
  saveGuardState(guardCtx.stateDir, guardCtx.convId, guardCtx.state);
}

function evaluatePlanModeGuard(traj, guardCtx, env) {
  if (isDisabledEnv(env.AGY_PLAN_MODE_GUARD) || traj.latestPlanModeStep < 0) return null;
  const threshold = parsePositiveInt(env.AGY_PLAN_MODE_CACHE_THRESHOLD, DEFAULT_PLAN_MODE_CACHE_THRESHOLD, 10_000);
  if (traj.latestPlanModeTokens < threshold) return null;

  const key = `plan:${traj.latestPlanModeStep}`;
  if (guardCtx.state.last_plan_mode_nudged === key) return null;
  persistGuardFlag(guardCtx, "last_plan_mode_nudged", key);
  return buildSystemInject(
    `[Cache-Warmth Guard] \`enter_plan_mode\` triggered at ~${Math.round(traj.latestPlanModeTokens / 1000)}K active tokens. ` +
      "Mode switches invalidate cached prompt prefixes (R8); prefer inline planning or `/ce-plan` in high-context sessions.",
  );
}

function evaluateCodeScenePollGuard(traj, guardCtx, env) {
  if (isDisabledEnv(env.AGY_CODESCENE_POLL_GUARD) || traj.codescenePollStartStep < 0) return null;
  const threshold = parsePositiveInt(env.AGY_CODESCENE_POLL_THRESHOLD, DEFAULT_CODESCENE_POLL_THRESHOLD, 2);
  if (traj.codesceneMidEditPolls < threshold) return null;

  const key = `cs:${traj.codescenePollStartStep}`;
  if (guardCtx.state.last_codescene_nudged === key) return null;
  persistGuardFlag(guardCtx, "last_codescene_nudged", key);
  return buildSystemInject(
    `[CodeHealth Boundary Guard] Detected ${traj.codesceneMidEditPolls} mid-wave \`codescene\` calls without a commit boundary. ` +
      "Use fast local `repowise get_health` for iterative triage and reserve `codescene` safeguards for commit/PR boundaries.",
  );
}

export function handlePostInvocation(payload, env = process.env) {
  const convId = String(payload?.conversationId || resolveSharedSessionId(payload) || "").trim();
  const tpath = String(payload?.transcriptPath || "").trim();
  if (!convId || !tpath) return {};

  const events = readTailEvents(tpath);
  if (events.length === 0) return {};
  const traj = analyzeRecentTrajectory(events);

  const { stateDir } = resolveDataDirs(env);
  const state = loadGuardState(stateDir, convId);
  const guardCtx = { state, stateDir, convId };

  return (
    evaluateLoopBreaker(traj, state, stateDir, convId, env) ??
    evaluatePollingGuard(traj, state, stateDir, convId, env) ??
    evaluatePlanModeGuard(traj, guardCtx, env) ??
    evaluateCodeScenePollGuard(traj, guardCtx, env) ??
    evaluateVerifyGate(payload, tpath, traj, state, stateDir, convId, env) ??
    {}
  );
}

function isLoopJudgeCoolingDown(state, suspicion) {
  if (state.loop_judge_window_step !== suspicion.windowBoundaryStep) return false;
  if (state.loop_judge_terminated_window === suspicion.windowBoundaryStep) return true;
  const nudgedHere = state.loop_judge_nudged_window === suspicion.windowBoundaryStep;
  const minGap = nudgedHere ? DEFAULT_LOOP_POST_NUDGE_COOLDOWN : DEFAULT_LOOP_COOLDOWN_TURNS;
  return suspicion.turnCount - Number(state.loop_judge_last_turn_count || 0) < minGap;
}

function logLoopJudgeVerdict(stateDir, convId, res, action) {
  const trig = Array.isArray(res.reasons) ? res.reasons.join(",") : "";
  logLine(
    stateDir,
    "loop-judge.log",
    `conv=${convId.slice(0, 8)} mode=${res.mode} action=${action} verdict=${res.verdict} ` +
      `status=${res.status} p=${res.stuckProb ?? "-"} conf=${res.confidence ?? "-"} ` +
      `kind=${res.loopKind ?? "-"} intv=${res.intervention ?? "-"} ms=${res.latencyMs ?? 0} trig=${trig}`,
  );
}

function resolveEnforceAction(res, state, suspicion) {
  const nudgedHere = state.loop_judge_nudged_window === suspicion.windowBoundaryStep;
  if (!nudgedHere) return "nudge";
  const turnsSinceNudge = suspicion.turnCount - Number(state.loop_judge_nudged_turn_count || 0);
  const canTerminate = res.verdict === "terminate_candidate" && turnsSinceNudge >= DEFAULT_LOOP_POST_NUDGE_COOLDOWN;
  return canTerminate ? "terminate" : "allow";
}

function isJudgeNoop(res) {
  if (!res.ok) return true;
  if (res.verdict === "allow") return true;
  return res.mode === "shadow";
}

function resolveJudgeAction(res, state, suspicion) {
  if (isJudgeNoop(res)) return "allow";
  if (res.mode === "nudge") {
    return state.loop_judge_nudged_window === suspicion.windowBoundaryStep ? "allow" : "nudge";
  }
  return resolveEnforceAction(res, state, suspicion);
}

function updateLoopJudgeState(state, action, suspicion) {
  state.loop_judge_window_step = suspicion.windowBoundaryStep;
  state.loop_judge_last_turn_count = suspicion.turnCount;
  if (action === "nudge") {
    state.loop_judge_nudged_window = suspicion.windowBoundaryStep;
    state.loop_judge_nudged_turn_count = suspicion.turnCount;
  } else if (action === "terminate") {
    state.loop_judge_terminated_window = suspicion.windowBoundaryStep;
  }
}

function applyLoopJudgeAction(action, res, guardCtx, suspicion) {
  const { state, stateDir, convId } = guardCtx;
  updateLoopJudgeState(state, action, suspicion);
  saveGuardState(stateDir, convId, state);
  logLoopJudgeVerdict(stateDir, convId, res, action);
  if (action === "allow") return {};
  const msg = buildLoopJudgeMessage(res, action, PLUGIN_VERSION);
  return buildSystemInject(msg, action === "terminate" ? "terminate" : undefined);
}

async function evaluateSemanticLoopJudge(events, guardCtx, env, opts) {
  const cfg = resolveLoopJudgeConfig(env, opts);
  if (!cfg.enabled || !cfg.hasApiKey) return {};
  const suspicion = detectLoopSuspicion(events, opts);
  if (!suspicion || isLoopJudgeCoolingDown(guardCtx.state, suspicion)) return {};
  const res = await evaluateLoopDecision(suspicion, env, opts);
  const action = resolveJudgeAction(res, guardCtx.state, suspicion);
  return applyLoopJudgeAction(action, res, guardCtx, suspicion);
}

function hasGuardOutput(res) {
  return Boolean(res.injectSteps || res.terminationBehavior);
}

function resolvePostInvocationTarget(payload) {
  const convId = String(payload?.conversationId || resolveSharedSessionId(payload) || "").trim();
  const tpath = String(payload?.transcriptPath || "").trim();
  return convId && tpath ? { convId, tpath } : null;
}

export async function handlePostInvocationAsync(payload, env = process.env, opts = {}) {
  const deterministic = handlePostInvocation(payload, env);
  if (hasGuardOutput(deterministic)) return deterministic;
  if (isDisabledEnv(env.AGY_LOOP_GUARD)) return {};

  const target = resolvePostInvocationTarget(payload);
  if (!target) return {};
  const events = readTailEvents(target.tpath);
  if (events.length === 0) return {};

  const { stateDir } = resolveDataDirs(env);
  const state = loadGuardState(stateDir, target.convId);
  return evaluateSemanticLoopJudge(events, { state, stateDir, convId: target.convId }, env, opts);
}

export async function runCli() {
  const stopWatchdog = installHookWatchdog(4_500);
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    const out = await handlePostInvocationAsync(payload && typeof payload === "object" ? payload : {}, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch {
    process.stdout.write("{}\n");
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
