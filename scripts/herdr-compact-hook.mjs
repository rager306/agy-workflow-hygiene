#!/usr/bin/env node
/**
 * Cross-platform Antigravity (AGY) lifecycle hook:
 *   1. PreInvocation (Ubuntu CLI, Windows IDE, Windows+WSL):
 *      - After a new CHECKPOINT, injects a deterministic workspace git ledger
 *        (branch + modified/untracked summary) so post-compaction turns do not
 *        hallucinate evicted file state.
 *      - Inside Herdr (HERDR_ENV=1), renders a 0-token Context Guard warning in
 *        the TUI when active tokens cross 85% of the turn-boundary threshold.
 *   2. Stop (Herdr on Linux/WSL only — instant no-op on Windows / non-Herdr):
 *      - When fullyIdle=true, terminationReason=NO_TOOL_CALL, HERDR_ENV=1,
 *        HERDR_PANE_ID is set, and conversation is root (not subagent):
 *        consumes an explicit compact-seam request OR triggers threshold
 *        compaction once active tokens >= threshold (default 360K).
 *      - Spawns a detached `dispatch` worker so `Stop` returns immediately.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyHcSelfLabels, validateHcTerminalId } from "./hc-self-labels.mjs";
import {
  EMPTY_PROMPT_PREFIXES,
  handleDispatch,
  handleDispatchAsync,
  isPromptReadyAndEmpty,
  OVERLAY_MARKERS,
  resolveDispatchBackend,
} from "./herdr-dispatch.mjs";
import {
  buildPostCompactionLedgerMessage,
  collectGitLedger,
  extractPinnedInvariants,
  extractPreCheckpointContext,
  GIT_LEDGER_TIMEOUT_MS,
  MAX_INVARIANT_ITEMS,
  MAX_INVARIANTS_BYTES,
  MAX_LEDGER_STATUS_LINES,
  MAX_PRE_CKPT_FILES,
  PRE_CKPT_TAIL_BYTES,
  rescuePreCheckpointConstraints,
} from "./herdr-ledger.mjs";
import {
  AUTO_RESUME_MARKER,
  consumeExplicitRequest,
  DEFAULT_COMPACT_INSTRUCTIONS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_HARD_CEILING_STR,
  DEFAULT_MAX_AUTO_RESUMES,
  DEFAULT_MID_TURN_LIMIT,
  DEFAULT_THRESHOLD_STR,
  DEFAULT_THRESHOLD_WINDOW_RATIO,
  DISPATCH_COOLDOWN_SECONDS,
  isAutonomousCommandInput,
  isAutoResumeCompactInput,
  isCompactInput,
  isGoOrderInput,
  loadConvState,
  logLine,
  MAX_AUTO_RESUMES_CAP,
  MAX_COMPACT_DELAY_SECONDS,
  normalizeUserText,
  parseTokenSpec,
  REQUEST_MAX_AGE_SECONDS,
  readTranscriptMetrics,
  resolveAutoResumeEnabled,
  resolveBaseWindow,
  resolveCompactDelaySec,
  resolveCompactInstructions,
  resolveHardCeiling,
  resolveMaxAutoResumes,
  resolveMidTurnLimit,
  resolveThreshold,
  saveConvState,
  scanLinesForMetrics,
  WARNING_THRESHOLD_RATIO,
} from "./herdr-metrics.mjs";
import {
  classifyTranscriptOwnership,
  installHookWatchdog,
  isSubagentPayload,
  isSubagentTranscript,
  readBoundedStdinAsync,
  resolveDataDirs,
  sanitizeConvId,
} from "./host-compat.mjs";
import { hasGeminiApiKey, resolveSeamDecisionEnabled, resolveSeamMinTokens } from "./seam-decision.mjs";

export {
  AUTO_RESUME_MARKER,
  collectGitLedger,
  consumeExplicitRequest,
  DEFAULT_COMPACT_INSTRUCTIONS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_HARD_CEILING_STR,
  DEFAULT_MAX_AUTO_RESUMES,
  DEFAULT_MID_TURN_LIMIT,
  DEFAULT_THRESHOLD_STR,
  DEFAULT_THRESHOLD_WINDOW_RATIO,
  DISPATCH_COOLDOWN_SECONDS,
  EMPTY_PROMPT_PREFIXES,
  extractPinnedInvariants,
  extractPreCheckpointContext,
  GIT_LEDGER_TIMEOUT_MS,
  handleDispatch,
  handleDispatchAsync,
  isAutonomousCommandInput,
  isAutoResumeCompactInput,
  isCompactInput,
  isGoOrderInput,
  isPromptReadyAndEmpty,
  isSubagentPayload,
  isSubagentTranscript,
  MAX_AUTO_RESUMES_CAP,
  MAX_COMPACT_DELAY_SECONDS,
  MAX_INVARIANT_ITEMS,
  MAX_INVARIANTS_BYTES,
  MAX_LEDGER_STATUS_LINES,
  MAX_PRE_CKPT_FILES,
  normalizeUserText,
  OVERLAY_MARKERS,
  PRE_CKPT_TAIL_BYTES,
  parseTokenSpec,
  REQUEST_MAX_AGE_SECONDS,
  readTranscriptMetrics,
  rescuePreCheckpointConstraints,
  resolveAutoResumeEnabled,
  resolveCompactDelaySec,
  resolveCompactInstructions,
  resolveDispatchBackend,
  resolveHardCeiling,
  resolveMaxAutoResumes,
  resolveMidTurnLimit,
  resolveThreshold,
  sanitizeConvId,
  scanLinesForMetrics,
  WARNING_THRESHOLD_RATIO,
};

function systemStep(systemMessage) {
  // Omit `metadata` on systemMessage: agy >= 1.5.25 panics with Go protobuf
  // `type mismatch: cannot convert string to message` when `metadata.user_markdown` is set.
  return { systemMessage: { systemMessage } };
}

function shouldEmitCheckpointLedger(lastCkpt, state, metrics, compactCmd) {
  if (lastCkpt < 0 || lastCkpt <= (state.last_recovered_checkpoint_step ?? -1)) return false;
  return !compactCmd || lastCkpt > metrics.last_user_step;
}

function maybeInjectCheckpointLedger(ctx) {
  const { payload, tpath, metrics, state, hasPriorTracking, compactCmd } = ctx;
  const lastCkpt = metrics.last_checkpoint_step;
  if (!shouldEmitCheckpointLedger(lastCkpt, state, metrics, compactCmd)) {
    return { step: null, dirty: false };
  }
  state.last_recovered_checkpoint_step = lastCkpt;
  if (!hasPriorTracking && metrics.planner_turns_since_checkpoint > 0) {
    return { step: null, dirty: true };
  }
  return { step: systemStep(buildPostCompactionLedgerMessage(payload, tpath, lastCkpt)), dirty: true };
}

function resolveManagedTerminal(env) {
  const herdrPane = String(env.HERDR_PANE_ID || "").trim();
  if (env.HERDR_ENV === "1" && herdrPane) return { backend: "herdr", targetId: herdrPane };
  const hcId = String(env.HC_TERMINAL_ID || "").trim();
  if (hcId) return { backend: "hc", targetId: hcId };
  return null;
}

function isManagedTerminalEnv(env) {
  return env.HERDR_ENV === "1" || Boolean(String(env.HC_TERMINAL_ID || "").trim());
}

function buildSoftYieldMessage(activeK, threshK, env) {
  const limitK = Math.trunc(resolveMidTurnLimit(env) / 1000);
  const tail = isManagedTerminalEnv(env)
    ? `Finish the current atomic step and end your turn cleanly so Herdr Stop auto-\`/compact\` runs before the ${limitK}K mid-turn compaction limit.`
    : `Finish the current atomic step and suggest \`/compact\` or a handoff before hitting the ${limitK}K mid-turn compaction limit.`;
  return `[Context Boundary] Active context reached ${activeK}K / ${threshK}K tokens. ${tail}`;
}

function isWarningSuppressed(metrics, compactCmd) {
  if (!compactCmd) return false;
  return metrics.last_checkpoint_step <= metrics.last_user_step || metrics.planner_turns_since_checkpoint <= 1;
}

function isHerdrGuardDue(activeTokens, threshold, env) {
  if (!isManagedTerminalEnv(env)) return false;
  return activeTokens >= Math.trunc(threshold * WARNING_THRESHOLD_RATIO);
}

function maybeInjectThresholdNotice(metrics, state, env, compactCmd) {
  const lastCkpt = metrics.last_checkpoint_step;
  const threshold = resolveThreshold(env);
  if (threshold <= 0 || isWarningSuppressed(metrics, compactCmd)) return { step: null, dirty: false };

  const activeTokens = metrics.active_tokens;
  const activeK = Math.trunc(activeTokens / 1000);
  const threshK = Math.trunc(threshold / 1000);
  if (activeTokens >= threshold && state.last_soft_yield_checkpoint_step !== lastCkpt) {
    state.last_soft_yield_checkpoint_step = lastCkpt;
    state.last_warned_checkpoint_step = lastCkpt;
    return { step: systemStep(buildSoftYieldMessage(activeK, threshK, env)), dirty: true };
  }
  if (state.last_warned_checkpoint_step !== lastCkpt && isHerdrGuardDue(activeTokens, threshold, env)) {
    const pct = Math.round((100 * activeTokens) / threshold);
    state.last_warned_checkpoint_step = lastCkpt;
    const msg =
      `[Context Guard] Active context reached ${activeK}K / ${threshK}K (${pct}%) — ` +
      `Herdr auto-\`/compact\` will run at the next clean idle turn boundary once >= ${threshK}K.`;
    return { step: systemStep(msg), dirty: true };
  }
  return { step: null, dirty: false };
}

function updateTranscriptCursor(state, metrics) {
  const next = metrics.next_cursor_state;
  if (!next || next.last_scanned_offset === state.transcript_cursor?.last_scanned_offset) return false;
  state.transcript_cursor = next;
  return true;
}

function resolveHookIdentity(payload) {
  const convId = String(payload?.conversationId || "").trim();
  const tpath = String(payload?.transcriptPath || "").trim();
  if (!convId || !tpath || isSubagentTranscript(tpath)) return null;
  return { convId, tpath };
}

function maybeStampRootHcSelfLabels({ payload, id, state, env, opts }) {
  const terminalId = validateHcTerminalId(env?.HC_TERMINAL_ID);
  if (!terminalId || classifyTranscriptOwnership(id.tpath) !== "root") return false;
  if (state.hc_labeled_conv_id === id.convId && state.hc_labeled_terminal_id === terminalId) return false;
  const res = applyHcSelfLabels(payload, env, opts);
  if (!res.applied) return false;
  state.hc_labeled_conv_id = id.convId;
  state.hc_labeled_terminal_id = terminalId;
  return true;
}

function markPreInvocationSeen(state, metrics) {
  if (state.pre_invocation_seen || !metrics.saw_any) return false;
  state.pre_invocation_seen = true;
  return true;
}

function syncPreInvocationState({ payload, id, state, metrics, env, opts }) {
  let dirty = updateTranscriptCursor(state, metrics);
  if (maybeStampRootHcSelfLabels({ payload, id, state, env, opts })) dirty = true;
  if (markPreInvocationSeen(state, metrics)) dirty = true;
  return dirty;
}

export function handlePreInvocation(payload, env = process.env, opts = {}) {
  if (isSubagentPayload(payload, env)) return {};
  const id = resolveHookIdentity(payload);
  if (!id) return {};

  const compactCmd = isCompactInput(payload?.lastUserInput);
  const { stateDir } = resolveDataDirs(env);
  const state = loadConvState(stateDir, id.convId);
  const hasPriorTracking = state.pre_invocation_seen === true || state.last_recovered_checkpoint_step != null;
  const metrics = readTranscriptMetrics(id.tpath, state.transcript_cursor ?? null);
  const injectSteps = [];
  let stateDirty = syncPreInvocationState({ payload, id, state, metrics, env, opts });

  const ckptRes = maybeInjectCheckpointLedger({
    payload,
    tpath: id.tpath,
    metrics,
    state,
    hasPriorTracking,
    compactCmd,
  });
  if (ckptRes.step) injectSteps.push(ckptRes.step);
  if (ckptRes.dirty) stateDirty = true;

  const threshRes = maybeInjectThresholdNotice(metrics, state, env, compactCmd);
  if (threshRes.step) injectSteps.push(threshRes.step);
  if (threshRes.dirty) stateDirty = true;

  if (stateDirty) saveConvState(stateDir, id.convId, state);
  return injectSteps.length > 0 ? { injectSteps } : {};
}

function isSameStepWithinCooldown(state, metrics, nowSec, cooldownSec) {
  if (state.last_dispatch_checkpoint_step !== metrics.last_checkpoint_step) return false;
  if (state.last_dispatch_user_step !== metrics.last_user_step) return false;
  return nowSec - Number(state.last_dispatch_ts || 0) < cooldownSec;
}

function buildCompactCommandText(env, autoResumeSuffix = "") {
  const parts = [];
  const instructions = resolveCompactInstructions(env);
  if (instructions) parts.push(instructions);
  if (autoResumeSuffix) parts.push(autoResumeSuffix);
  return parts.length > 0 ? `/compact ${parts.join(" ")}` : "/compact";
}

function resetAutoResumeStreakOnFreshTurn(state, metrics) {
  const userStep = Number(metrics.last_user_step);
  const prevStep = Number(state.last_non_compact_user_step ?? -1);
  if (userStep <= prevStep || isCompactInput(metrics.last_user_text)) return false;
  state.last_non_compact_user_step = userStep;
  state.auto_resume_streak = 0;
  return true;
}

function hasActiveAutoWork(metrics) {
  if (metrics.active_auto_task !== true) return false;
  if (metrics.last_planner_terminal === true) return false;
  return Number(metrics.unfinished_steps_count || 0) > 0 || metrics.last_planner_pending_wave === true;
}

function hasActiveUnfinishedWork(metrics) {
  if (Number(metrics.unfinished_steps_count || 0) > 0) return true;
  if (metrics.active_go_task === true) return true;
  return hasActiveAutoWork(metrics);
}

function formatAutoCommandTag(metrics) {
  const cmd = String(metrics.active_auto_command || "").trim();
  return cmd ? ` (${cmd})` : "";
}

function formatUnfinishedStepsResume(metrics, titles) {
  const stepList = `remaining steps: ${titles.join("; ")}`;
  if (!metrics.active_auto_task) {
    return `${AUTO_RESUME_MARKER} Continue the unfinished task (${stepList}) from the post-compaction state ledger; verify workspace state first, do not pause for confirmation, and finish cleanly.`;
  }
  const cmd = String(metrics.active_auto_command || "").trim();
  const detail = cmd ? `${cmd}; ${stepList}` : stepList;
  return `${AUTO_RESUME_MARKER} Continue the active autonomous task (${detail}) from the post-compaction state ledger; verify workspace state first, do not pause for confirmation, and finish cleanly.`;
}

function formatGenericUnfinishedResume() {
  return `${AUTO_RESUME_MARKER} Continue the unfinished task from the post-compaction state ledger; verify workspace state first, do not pause for confirmation, and finish cleanly.`;
}

function formatAutoResumeSuffix(metrics) {
  const titles = Array.isArray(metrics.unfinished_step_titles) ? metrics.unfinished_step_titles : [];
  if (titles.length > 0) return formatUnfinishedStepsResume(metrics, titles);
  if (metrics.active_go_task) {
    return `${AUTO_RESUME_MARKER} Continue the active [GO] task from the post-compaction state ledger; verify workspace state, run verification gates, and reply [DELIVERED] or [BLOCKED] without pausing for confirmation.`;
  }
  if (metrics.active_auto_task) {
    return `${AUTO_RESUME_MARKER} Continue the active autonomous task${formatAutoCommandTag(metrics)} from the post-compaction state ledger; verify workspace state first, proceed with remaining planned waves/debt without pausing for confirmation, and finish cleanly.`;
  }
  return formatGenericUnfinishedResume();
}

function isZeroProgressAutoResume(metrics) {
  if (!isAutoResumeCompactInput(metrics.last_user_text)) return false;
  return Number(metrics.planner_turns_since_checkpoint || 0) <= 1;
}

function isAutoResumeCapped(state, env) {
  const maxResumes = resolveMaxAutoResumes(env);
  return maxResumes <= 0 || (Number(state.auto_resume_streak) || 0) >= maxResumes;
}

function resolveAutoResumeSuffix(metrics, state, env) {
  if (!resolveAutoResumeEnabled(env) || isAutoResumeCapped(state, env)) return "";
  if (isZeroProgressAutoResume(metrics)) return "";
  return hasActiveUnfinishedWork(metrics) ? formatAutoResumeSuffix(metrics) : "";
}

function planSeamCheckDispatch(ctx) {
  const { convId, stateDir, metrics, state, env, threshold, nowSec } = ctx;
  const { baseWindow } = resolveBaseWindow(env);
  const seamMinTokens = resolveSeamDecisionEnabled(env)
    ? resolveSeamMinTokens(env, threshold, parseTokenSpec, baseWindow)
    : 0;
  if (seamMinTokens <= 0 || metrics.active_tokens < seamMinTokens) return null;
  if (!hasGeminiApiKey(env)) return null;
  if (isSameStepWithinCooldown(state, metrics, nowSec, DISPATCH_COOLDOWN_SECONDS)) {
    logLine(
      stateDir,
      "hook.log",
      `stop conv=${convId.slice(0, 8)} skip duplicate seam-check (tokens=${metrics.active_tokens})`,
    );
    return null;
  }
  const resumeSuffix = resolveAutoResumeSuffix(metrics, state, env);
  return {
    commandText: buildCompactCommandText(env, resumeSuffix),
    reason: `seam-candidate(${metrics.active_tokens}>=${seamMinTokens})`,
    requestFile: "",
    delaySec: 0,
    seamCheck: true,
    autoResume: Boolean(resumeSuffix),
  };
}

function formatThresholdReason(activeTokens, threshold, delaySec, hardCeiling, configuredDelay) {
  if (delaySec > 0) return `threshold-delayed(${activeTokens}>=${threshold},delay=${delaySec}s)`;
  if (hardCeiling > 0 && activeTokens >= hardCeiling && configuredDelay > 0) {
    return `hard-ceiling(${activeTokens}>=${hardCeiling})`;
  }
  return `threshold(${activeTokens}>=${threshold})`;
}

function computeEffectiveDelay(activeTokens, hardCeiling, configuredDelay) {
  if (configuredDelay <= 0) return 0;
  if (hardCeiling > 0 && activeTokens >= hardCeiling) return 0;
  return configuredDelay;
}

function shouldSkipThresholdCooldown(ctx, delaySec, hardCeiling) {
  const prevDelaySec = Number(ctx.state.last_dispatch_delay_sec || 0);
  const effectiveCooldown = Math.max(DISPATCH_COOLDOWN_SECONDS, prevDelaySec > 0 ? prevDelaySec + 15 : 0);
  const isHardCeilingOverride =
    delaySec === 0 && prevDelaySec > 0 && hardCeiling > 0 && ctx.metrics.active_tokens >= hardCeiling;
  if (isHardCeilingOverride || ctx.state.last_dispatch_seam_only === true) return false;
  return isSameStepWithinCooldown(ctx.state, ctx.metrics, ctx.nowSec, effectiveCooldown);
}

function planThresholdDispatch(ctx) {
  const { convId, stateDir, metrics, state, env, threshold } = ctx;
  const activeTokens = metrics.active_tokens;
  const hardCeiling = resolveHardCeiling(env);
  const configuredDelay = resolveCompactDelaySec(env);
  const delaySec = computeEffectiveDelay(activeTokens, hardCeiling, configuredDelay);

  if (shouldSkipThresholdCooldown(ctx, delaySec, hardCeiling)) {
    logLine(stateDir, "hook.log", `stop conv=${convId.slice(0, 8)} skip duplicate dispatch (tokens=${activeTokens})`);
    return null;
  }
  const resumeSuffix = resolveAutoResumeSuffix(metrics, state, env);
  return {
    commandText: buildCompactCommandText(env, resumeSuffix),
    reason: formatThresholdReason(activeTokens, threshold, delaySec, hardCeiling, configuredDelay),
    requestFile: "",
    delaySec,
    seamCheck: false,
    autoResume: Boolean(resumeSuffix),
  };
}

function resolveStopDispatchPlan(ctx) {
  const { convId, paneId, requestDir, stateDir, metrics, env, nowSec } = ctx;
  // Peek without pre-deleting so detached dispatch failures do not silently lose the request
  const explicitReq = consumeExplicitRequest(requestDir, stateDir, convId, paneId, nowSec, { deleteNow: false });
  if (explicitReq !== null) {
    return {
      commandText: explicitReq.command,
      reason: `agent-request(${explicitReq.reason || "explicit"})`,
      requestFile: explicitReq._requestPath || "",
      delaySec: 0,
      seamCheck: false,
    };
  }
  const threshold = resolveThreshold(env);
  if (threshold <= 0) return null;
  const nextCtx = { ...ctx, threshold };
  return metrics.active_tokens < threshold ? planSeamCheckDispatch(nextCtx) : planThresholdDispatch(nextCtx);
}

function isEligibleStopPayload(payload, env) {
  if (!resolveManagedTerminal(env)) return false;
  if (payload?.fullyIdle !== true || payload?.terminationReason !== "NO_TOOL_CALL") return false;
  return !isSubagentPayload(payload);
}

function isPendingCompactTurn(payload, metrics) {
  const isCompactTurn = isCompactInput(payload?.lastUserInput) || isCompactInput(metrics.last_user_text);
  if (!isCompactTurn) return false;
  return metrics.last_checkpoint_step <= metrics.last_user_step || metrics.planner_turns_since_checkpoint === 0;
}

function buildDispatchArgv(ctx) {
  const { paneId, backend, convId, tpath, metrics, dispatchGen, plan } = ctx;
  return [
    fileURLToPath(import.meta.url),
    "dispatch",
    "--pane",
    paneId,
    "--conv",
    convId,
    "--transcript",
    tpath,
    "--expected-ckpt",
    String(metrics.last_checkpoint_step),
    "--expected-user-step",
    String(metrics.last_user_step),
    "--dispatch-gen",
    String(dispatchGen),
    "--command",
    plan.commandText,
    "--reason",
    plan.reason,
    ...(backend === "hc" ? ["--backend", "hc"] : []),
    ...(plan.delaySec > 0 ? ["--delay-sec", String(plan.delaySec)] : []),
    ...(plan.seamCheck ? ["--seam-check", "1"] : []),
    ...(plan.requestFile ? ["--request-file", plan.requestFile] : []),
  ];
}

function launchDispatchWorker(dispatchArgs, env, opts) {
  if (typeof opts.spawnDispatch === "function") {
    opts.spawnDispatch(dispatchArgs);
    return;
  }
  const child = spawn(process.execPath, dispatchArgs, {
    detached: true,
    stdio: "ignore",
    env,
    windowsHide: true,
  });
  child.unref();
}

function clearPendingRequestFile(requestDir, convId) {
  const safe = sanitizeConvId(convId);
  if (!safe) return;
  try {
    fs.rmSync(path.join(requestDir, `${safe}.json`), { force: true });
  } catch {
    // fail open
  }
}

function recordStopDispatchState(state, metrics, plan, nowSec) {
  const dispatchGen = (Number(state.last_dispatch_gen) || 0) + 1;
  state.last_dispatch_checkpoint_step = metrics.last_checkpoint_step;
  state.last_dispatch_user_step = metrics.last_user_step;
  state.last_dispatch_ts = nowSec;
  state.last_dispatch_delay_sec = plan.delaySec;
  state.last_dispatch_seam_only = plan.seamCheck;
  state.last_dispatch_gen = dispatchGen;
  if (plan.autoResume) state.auto_resume_streak = (Number(state.auto_resume_streak) || 0) + 1;
  return dispatchGen;
}

function syncStopMetricsState(stateDir, convId, tpath) {
  const state = loadConvState(stateDir, convId);
  const metrics = readTranscriptMetrics(tpath, state.transcript_cursor ?? null);
  const cursorDirty = updateTranscriptCursor(state, metrics);
  const streakDirty = resetAutoResumeStreakOnFreshTurn(state, metrics);
  if (cursorDirty || streakDirty) saveConvState(stateDir, convId, state);
  return { state, metrics };
}

export function handleStop(payload, env = process.env, opts = {}) {
  if (!isEligibleStopPayload(payload, env)) return {};
  const id = resolveHookIdentity(payload);
  if (!id) return {};

  const term = resolveManagedTerminal(env);
  const paneId = term.targetId;
  const { stateDir, requestDir } = resolveDataDirs(env);
  const { state, metrics } = syncStopMetricsState(stateDir, id.convId, id.tpath);
  if (isPendingCompactTurn(payload, metrics)) {
    clearPendingRequestFile(requestDir, id.convId);
    return {};
  }

  const nowSec = opts.nowSec ?? Date.now() / 1000;
  const plan = resolveStopDispatchPlan({
    convId: id.convId,
    paneId,
    requestDir,
    stateDir,
    metrics,
    state,
    env,
    nowSec,
  });
  if (!plan) return {};

  const dispatchGen = recordStopDispatchState(state, metrics, plan, nowSec);
  saveConvState(stateDir, id.convId, state);
  launchDispatchWorker(
    buildDispatchArgv({
      paneId,
      backend: term.backend,
      convId: id.convId,
      tpath: id.tpath,
      metrics,
      dispatchGen,
      plan,
    }),
    env,
    opts,
  );
  const resumeTag = plan.autoResume ? " auto_resume=1" : "";
  logLine(
    stateDir,
    "hook.log",
    `stop conv=${id.convId.slice(0, 8)} pane=${paneId} backend=${term.backend} spawned dispatch reason=${plan.reason}${resumeTag}`,
  );
  return {};
}

async function readStdinPayloadAsync() {
  const raw = (await readBoundedStdinAsync()).trim();
  if (!raw) return {};
  const data = JSON.parse(raw);
  return data && typeof data === "object" ? data : {};
}

export async function runCli(modeArg, restArgs = []) {
  const mode = modeArg || process.argv[2];
  const rest = modeArg ? restArgs : process.argv.slice(3);
  const { stateDir } = resolveDataDirs(process.env);
  const stopWatchdog = mode === "dispatch" ? () => {} : installHookWatchdog(mode === "stop" ? 9_000 : 4_500);
  try {
    if (mode === "dispatch") return await handleDispatchAsync(rest, process.env);
    if (mode !== "pre-invocation" && mode !== "stop") {
      process.stdout.write("{}\n");
      return 0;
    }
    const payload = await readStdinPayloadAsync();
    const out =
      mode === "pre-invocation" ? handlePreInvocation(payload, process.env) : handleStop(payload, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    logLine(stateDir, "hook.log", `error mode=${mode || "unknown"} exc=${String(err)}`);
    if (mode !== "dispatch") process.stdout.write("{}\n");
    return 0;
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  runCli().then((code) => {
    process.exitCode = code;
  });
}
