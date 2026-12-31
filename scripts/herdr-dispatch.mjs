/**
 * Herdr pane prompt-safety inspection and detached `/compact` dispatch workers.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  AUTO_RESUME_MARKER,
  loadConvState,
  logLine,
  MAX_COMPACT_DELAY_SECONDS,
  readTranscriptMetrics,
} from "./herdr-metrics.mjs";
import { resolveDataDirs, stripBom } from "./host-compat.mjs";
import { detectLoopSuspicion, evaluateLoopDecision, resolveLoopJudgeConfig } from "./loop-decision.mjs";
import { evaluateSeamDecision, resolveSeamThreshold } from "./seam-decision.mjs";

const DISPATCH_SETTLE_MS = 600;
const DISPATCH_WAIT_TIMEOUT_MS = 15_000;
const DISPATCH_WAIT_TIMEOUT_SEC = 15;
const DISPATCH_WAIT_PROC_MS = 20_000;
const DISPATCH_READ_LINES = 30;
const IDLE_STATES = new Set(["idle", "done"]);

export const OVERLAY_MARKERS = [
  "esc Close",
  "esc to cancel",
  "Enter to select",
  "pgup/pgdown",
  "Do you want to",
  "Allow once",
  "Allow always",
  "Yes, allow",
  "Approve plan",
];

export const EMPTY_PROMPT_PREFIXES = [
  "Auto mode:",
  "Default mode:",
  "Plan mode:",
  "Accept-edits mode:",
  "Ask before",
  "Nothing to compact yet.",
  "Context compacted",
  "Type a message",
  "Send a message",
];

const RULE_LINE_RE = /^─{20,}$/;
const STATUS_BANNER_RE = /^●\s+(?:Swarm\(|Agent\(|Running|Background|Thinking|Waiting)/i;

function findOpenOverlayMarker(lines) {
  const tailFooter = lines
    .filter((ln) => ln.trim().length > 0)
    .slice(-6)
    .join("\n");
  return OVERLAY_MARKERS.find((marker) => tailFooter.includes(marker)) || null;
}

function collectRuleIndices(lines) {
  const indices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (RULE_LINE_RE.test(lines[i].trim())) indices.push(i);
  }
  return indices;
}

function extractPromptBoxLines(lines, ruleIndices) {
  // Walk backwards through rule-delimited frames so an active Swarm/status banner
  // rendered below or beside the prompt box is not mistaken for an unsent user draft.
  for (let k = ruleIndices.length - 1; k >= 1; k -= 1) {
    const rawBox = lines
      .slice(ruleIndices[k - 1] + 1, ruleIndices[k])
      .map((ln) => ln.trim())
      .filter((ln) => ln.length > 0);
    if (rawBox.length > 0 && rawBox.every((ln) => STATUS_BANNER_RE.test(ln))) continue;
    return rawBox.filter((ln) => !STATUS_BANNER_RE.test(ln));
  }
  return null;
}

function classifySinglePromptLine(rawLine) {
  const promptLine = rawLine.startsWith(">") ? rawLine.slice(1).trim() : rawLine;
  if (!promptLine) return [true, "empty_prompt"];
  const placeholder = EMPTY_PROMPT_PREFIXES.find((prefix) => promptLine.startsWith(prefix));
  if (placeholder) return [true, `placeholder(${placeholder})`];
  return [false, `user_draft(${JSON.stringify(promptLine.slice(0, 40))})`];
}

export function isPromptReadyAndEmpty(screenText) {
  const lines = String(screenText ?? "")
    .split(/\r?\n/)
    .map((ln) => ln.replace(/\s+$/, ""));
  const overlay = findOpenOverlayMarker(lines);
  if (overlay) return [false, `overlay_open(${overlay})`];

  const ruleIndices = collectRuleIndices(lines);
  if (ruleIndices.length < 2) return [false, "prompt_box_not_found"];

  const bodyLines = extractPromptBoxLines(lines, ruleIndices);
  if (bodyLines === null) return [false, "prompt_box_not_found"];
  if (bodyLines.length === 0) return [true, "empty_box"];
  if (bodyLines.length > 1) return [false, `multiline_draft(${bodyLines.length} lines)`];
  return classifySinglePromptLine(bodyLines[0]);
}

function runBin(bin, args, execOpts) {
  const spawnFn = typeof execOpts.spawnFn === "function" ? execOpts.spawnFn : spawnSync;
  return spawnFn(bin, args, {
    encoding: "utf8",
    timeout: execOpts.timeoutMs,
    env: execOpts.env,
    shell: false,
    windowsHide: true,
  });
}

function runHerdr(args, timeoutMs = 10_000, env = process.env, spawnFn = null) {
  const herdrBin = env.HERDR_BIN_PATH || "herdr";
  return runBin(herdrBin, args, { timeoutMs, env, spawnFn });
}

function runHc(args, timeoutMs = 10_000, env = process.env, spawnFn = null) {
  const primary = env.HC_BIN_PATH || "herdr-core";
  const res = runBin(primary, args, { timeoutMs, env, spawnFn });
  if (!env.HC_BIN_PATH && res?.error?.code === "ENOENT") {
    return runBin("hc", args, { timeoutMs, env, spawnFn });
  }
  return res;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isNextFlagValue(argv, idx) {
  return idx + 1 < argv.length && !argv[idx + 1].startsWith("--");
}

function isSeparateValueFlag(token, argv, idx) {
  if (!token.startsWith("--") || token.includes("=")) return false;
  return isNextFlagValue(argv, idx);
}

function parseDispatchArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) {
      out[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    if (isNextFlagValue(argv, i)) {
      out[key] = argv[i + 1];
      i += 1;
    } else {
      out[key] = "1";
    }
  }
  return out;
}

function replaceDispatchFlag(argv, flagName, newValue) {
  const out = [];
  let replaced = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === flagName) {
      out.push(flagName, newValue);
      if (isNextFlagValue(argv, i)) i += 1;
      replaced = true;
    } else if (token.startsWith(`${flagName}=`)) {
      out.push(`${flagName}=${newValue}`);
      replaced = true;
    } else if (isSeparateValueFlag(token, argv, i)) {
      out.push(token, argv[i + 1]);
      i += 1;
    } else {
      out.push(token);
    }
  }
  if (!replaced) out.push(flagName, newValue);
  return out;
}

function parseIntOrZero(raw) {
  return Number.parseInt(raw || "0", 10) || 0;
}

function hasHerdrPaneEnv(env) {
  return env.HERDR_ENV === "1" && Boolean(String(env.HERDR_PANE_ID || "").trim());
}

function resolveDispatchBackend(args, env) {
  const explicit = String(args.backend || "")
    .trim()
    .toLowerCase();
  if (explicit === "hc" || explicit === "herdr") return explicit;
  if (hasHerdrPaneEnv(env)) return "herdr";
  return String(env.HC_TERMINAL_ID || "").trim() ? "hc" : "herdr";
}

function parseDispatchContext(argv, env) {
  const args = parseDispatchArgs(argv);
  const { stateDir } = resolveDataDirs(env);
  return {
    args,
    stateDir,
    backend: resolveDispatchBackend(args, env),
    paneId: args.pane || "",
    convId: args.conv || "",
    tpath: args.transcript || "",
    expectedCkpt: Number(args["expected-ckpt"]),
    expectedUserStep: Number(args["expected-user-step"]),
    expectedGen: parseIntOrZero(args["dispatch-gen"]),
    commandText: args.command || "/compact",
    reason: args.reason || "auto",
    requestFile: args["request-file"] || "",
    delaySec: Math.max(0, Math.min(MAX_COMPACT_DELAY_SECONDS, parseIntOrZero(args["delay-sec"]))),
  };
}

function clearFileSafe(filePath) {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // fail open
  }
}

function logDispatch(ctx, message) {
  logLine(ctx.stateDir, "dispatch.log", `${message}`);
}

function isSupersededGen(ctx, state) {
  return ctx.expectedGen > 0 && Number(state.last_dispatch_gen || 0) !== ctx.expectedGen;
}

function hasMetricsAdvanced(ctx, metrics) {
  return metrics.last_checkpoint_step !== ctx.expectedCkpt || metrics.last_user_step !== ctx.expectedUserStep;
}

function waitDuringCompactDelay(ctx, sleep) {
  let remainingMs = ctx.delaySec * 1_000;
  while (remainingMs > 0) {
    const chunk = Math.min(remainingMs, 10_000);
    sleep(chunk);
    remainingMs -= chunk;
    const midState = loadConvState(ctx.stateDir, ctx.convId);
    if (isSupersededGen(ctx, midState)) {
      logDispatch(
        ctx,
        `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} superseded_during_delay(gen=${ctx.expectedGen})`,
      );
      return false;
    }
    const midMetrics = readTranscriptMetrics(ctx.tpath, midState.transcript_cursor ?? null);
    if (hasMetricsAdvanced(ctx, midMetrics)) {
      clearFileSafe(ctx.requestFile);
      logDispatch(
        ctx,
        `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} aborted_during_delay(${ctx.delaySec}s)`,
      );
      return false;
    }
  }
  return true;
}

function waitForHerdrIdle(ctx, env, spawnFn) {
  const waitRes = runHerdr(
    ["agent", "wait", ctx.paneId, "--until", "idle", "--until", "done", "--timeout", String(DISPATCH_WAIT_TIMEOUT_MS)],
    DISPATCH_WAIT_PROC_MS,
    env,
    spawnFn,
  );
  if (waitRes.status === 0) return true;
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} reason=${ctx.reason} wait_failed rc=${waitRes.status}`,
  );
  return false;
}

function fetchHerdrAgentInfo(ctx, env, spawnFn) {
  const getRes = runHerdr(["agent", "get", ctx.paneId], 5_000, env, spawnFn);
  if (getRes.status !== 0) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} agent_get_failed`);
    return null;
  }
  try {
    return JSON.parse(stripBom(getRes.stdout || "{}"))?.result?.agent || {};
  } catch {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} invalid_agent_json`);
    return null;
  }
}

function isMismatchedSession(sessId, convId) {
  return typeof sessId === "string" && Boolean(sessId) && sessId !== convId;
}

function inspectHerdrAgent(ctx, env, spawnFn) {
  if (!waitForHerdrIdle(ctx, env, spawnFn)) return false;
  const agent = fetchHerdrAgentInfo(ctx, env, spawnFn);
  if (!agent) return false;

  if (agent.agent !== "agy" || !IDLE_STATES.has(agent.agent_status)) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} agent=${agent.agent} status=${agent.agent_status}`,
    );
    return false;
  }
  const sessId = agent?.agent_session?.session_id;
  if (isMismatchedSession(sessId, ctx.convId)) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} session_mismatch pane_sess=${sessId.slice(0, 8)}`,
    );
    return false;
  }
  return true;
}

function fetchHcTerminalInfo(ctx, env, spawnFn) {
  const getRes = runHc(["get", ctx.paneId, "--json"], 5_000, env, spawnFn);
  if (getRes.status !== 0) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} hc_get_failed`);
    return null;
  }
  try {
    return JSON.parse(stripBom(getRes.stdout || "{}"));
  } catch {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} hc_invalid_json`);
    return null;
  }
}

function readHcStatus(info) {
  const st = info && typeof info.status === "object" ? info.status : null;
  return {
    app: st ? String(st.app || "").toLowerCase() : "",
    state: st ? String(st.state || "").toLowerCase() : "",
  };
}

function isHcTerminalLive(info) {
  return !info.state || info.state === "live";
}

function isHcAntigravityIdle(info) {
  if (!info || !isHcTerminalLive(info)) return false;
  const st = readHcStatus(info);
  return st.app === "antigravity" && IDLE_STATES.has(st.state);
}

function waitForHcIdle(ctx, env, spawnFn) {
  const waitRes = runHc(
    ["wait", "--timeout", String(DISPATCH_WAIT_TIMEOUT_SEC), ctx.paneId],
    DISPATCH_WAIT_PROC_MS,
    env,
    spawnFn,
  );
  if (waitRes.status === 0) return true;
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} reason=${ctx.reason} hc_wait_failed rc=${waitRes.status}`,
  );
  return false;
}

function logHcNotIdle(ctx, info) {
  const st = readHcStatus(info);
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} hc_not_idle app=${st.app} state=${st.state}`,
  );
}

function inspectHcTerminal(ctx, env, spawnFn) {
  const info = fetchHcTerminalInfo(ctx, env, spawnFn);
  if (!info) return false;
  if (isHcAntigravityIdle(info)) return true;
  if (!isHcTerminalLive(info)) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} hc_not_live state=${info.state}`);
    return false;
  }
  if (readHcStatus(info).state === "blocked") {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} hc_blocked`);
    return false;
  }
  if (!waitForHcIdle(ctx, env, spawnFn)) return false;
  const recheck = fetchHcTerminalInfo(ctx, env, spawnFn);
  if (isHcAntigravityIdle(recheck)) return true;
  logHcNotIdle(ctx, recheck);
  return false;
}

function readTerminalScreen(ctx, env, spawnFn) {
  if (ctx.backend === "hc") {
    return runHc(["read", "--lines", String(DISPATCH_READ_LINES), ctx.paneId], 5_000, env, spawnFn);
  }
  return runHerdr(
    ["agent", "read", ctx.paneId, "--source", "visible", "--lines", String(DISPATCH_READ_LINES)],
    5_000,
    env,
    spawnFn,
  );
}

function verifyPromptReady(ctx, env, spawnFn) {
  const readRes = readTerminalScreen(ctx, env, spawnFn);
  if (readRes.status !== 0) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} ${ctx.backend}_read_failed`);
    return null;
  }
  const [okPrompt, promptDetail] = isPromptReadyAndEmpty(readRes.stdout || "");
  if (!okPrompt) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} reason=${ctx.reason} prompt_busy=${promptDetail}`,
    );
    return null;
  }
  return promptDetail;
}

function verifyTranscriptStable(ctx) {
  const cachedState = loadConvState(ctx.stateDir, ctx.convId);
  if (isSupersededGen(ctx, cachedState)) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} superseded_before_send`);
    return false;
  }
  const latest = readTranscriptMetrics(ctx.tpath, cachedState.transcript_cursor ?? null);
  if (latest.last_checkpoint_step !== ctx.expectedCkpt) {
    clearFileSafe(ctx.requestFile);
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} checkpoint_already_advanced`);
    return false;
  }
  if (latest.last_user_step !== ctx.expectedUserStep) {
    clearFileSafe(ctx.requestFile);
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} newer_user_turn_detected`);
    return false;
  }
  return true;
}

function logDispatchError(ctx, err) {
  const detail = String(err?.message || err || "unknown")
    .replace(/\s+/g, " ")
    .slice(0, 120);
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} reason=${ctx.reason} worker_error=${detail}`,
  );
}

function sendCompactCommand(ctx, env, spawnFn) {
  if (ctx.backend === "hc") {
    return runHc(["send", ctx.paneId, ctx.commandText], 10_000, env, spawnFn);
  }
  return runHerdr(["agent", "prompt", ctx.paneId, ctx.commandText], 10_000, env, spawnFn);
}

function inspectTargetTerminal(ctx, env, spawnFn) {
  return ctx.backend === "hc" ? inspectHcTerminal(ctx, env, spawnFn) : inspectHerdrAgent(ctx, env, spawnFn);
}

function executeDispatchSteps(ctx, env, opts) {
  const sleep = typeof opts.sleepFn === "function" ? opts.sleepFn : sleepMs;
  const spawnFn = typeof opts.spawnFn === "function" ? opts.spawnFn : null;

  if (ctx.delaySec > 0 && !waitDuringCompactDelay(ctx, sleep)) return 0;
  sleep(DISPATCH_SETTLE_MS);
  if (!inspectTargetTerminal(ctx, env, spawnFn)) return 0;
  const promptDetail = verifyPromptReady(ctx, env, spawnFn);
  if (promptDetail === null) return 0;
  if (!verifyTranscriptStable(ctx)) return 0;

  const promptRes = sendCompactCommand(ctx, env, spawnFn);
  if (promptRes.status === 0) clearFileSafe(ctx.requestFile);
  logDispatch(
    ctx,
    `sent conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} backend=${ctx.backend} reason=${ctx.reason} prompt_check=${promptDetail} rc=${promptRes.status} cmd=${JSON.stringify(ctx.commandText.slice(0, 60))}`,
  );
  return 0;
}

export function handleDispatch(argv, env = process.env, opts = {}) {
  const ctx = parseDispatchContext(argv, env);
  try {
    return executeDispatchSteps(ctx, env, opts);
  } catch (err) {
    logDispatchError(ctx, err);
    return 0;
  }
}

function verifyPreSeamState(ctx) {
  const preState = loadConvState(ctx.stateDir, ctx.convId);
  if (isSupersededGen(ctx, preState)) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} seam_superseded_pre_api`);
    return false;
  }
  const preMetrics = readTranscriptMetrics(ctx.tpath, preState.transcript_cursor ?? null);
  if (hasMetricsAdvanced(ctx, preMetrics)) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} seam_turn_advanced_pre_api`);
    return false;
  }
  return true;
}

function logSeamRejection(ctx, seamRes) {
  if (!seamRes.ok) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} seam_api_error=${seamRes.status} ms=${seamRes.latencyMs ?? 0}`,
    );
    return;
  }
  const phaseNote = seamRes.activePhase ? ` phase=${seamRes.activePhase}` : "";
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} seam_hold p=${seamRes.prob} thresh=${seamRes.threshold}${phaseNote} ms=${seamRes.latencyMs}`,
  );
}

function stripAutoResumeSuffix(commandText) {
  const idx = String(commandText || "").indexOf(AUTO_RESUME_MARKER);
  if (idx < 0) return commandText;
  const trimmed = commandText.slice(0, idx).trim();
  return trimmed || "/compact";
}

function readTailBytesFromFile(tpath, maxBytes) {
  const st = fs.statSync(tpath);
  if (!st.isFile() || st.size === 0) return null;
  const readSize = Math.min(st.size, maxBytes);
  const start = st.size - readSize;
  const fd = fs.openSync(tpath, "r");
  const buf = Buffer.alloc(readSize);
  let read = 0;
  try {
    while (read < readSize) {
      const n = fs.readSync(fd, buf, read, readSize - read, start + read);
      if (n <= 0) break;
      read += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { start, text: buf.subarray(0, read).toString("utf8") };
}

function parseJsonLineOrNull(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeTailSliceText(slice) {
  if (slice.start === 0) return stripBom(slice.text);
  const nl = slice.text.indexOf("\n");
  return nl >= 0 ? slice.text.slice(nl + 1) : "";
}

function readTailEventsForDispatch(tpath, maxBytes = 128 * 1024) {
  if (!tpath || !fs.existsSync(tpath)) return [];
  try {
    const slice = readTailBytesFromFile(tpath, maxBytes);
    if (!slice) return [];
    return normalizeTailSliceText(slice).split(/\r?\n/).map(parseJsonLineOrNull).filter(Boolean);
  } catch {
    return [];
  }
}

function shouldStripAutoResume(mode, res) {
  return mode === "enforce" && res.ok && res.verdict !== "allow";
}

function logAutoResumeJudge(ctx, mode, stripped, res) {
  const prob = res.stuckProb ?? "-";
  const kind = res.loopKind ?? "-";
  const ms = res.latencyMs ?? 0;
  logDispatch(
    ctx,
    `auto_resume_loop_judge conv=${ctx.convId.slice(0, 8)} mode=${mode} strip=${stripped ? 1 : 0} ` +
      `verdict=${res.verdict} p=${prob} kind=${kind} ms=${ms}`,
  );
}

function loadAutoResumeSuspicion(ctx, env, opts) {
  if (!ctx.commandText.includes(AUTO_RESUME_MARKER)) return null;
  const cfg = resolveLoopJudgeConfig(env, opts);
  if (!cfg.enabled || !cfg.hasApiKey) return null;
  const suspicion = detectLoopSuspicion(readTailEventsForDispatch(ctx.tpath), { minTurns: 4 });
  return suspicion ? { cfg, suspicion } : null;
}

async function maybeGuardAutoResumeLoop(argv, ctx, env, opts) {
  const check = loadAutoResumeSuspicion(ctx, env, opts);
  if (!check) return argv;
  const { cfg, suspicion } = check;
  const res = await evaluateLoopDecision(suspicion, env, {
    ...opts,
    timeoutMs: opts.loopTimeoutMs ?? cfg.timeoutMs,
    maxTimeoutMs: 5_000,
  });
  const stripped = shouldStripAutoResume(cfg.mode, res);
  logAutoResumeJudge(ctx, cfg.mode, stripped, res);
  return stripped ? replaceDispatchFlag(argv, "--command", stripAutoResumeSuffix(ctx.commandText)) : argv;
}

async function guardAutoResumeSafe(argv, ctx, env, opts) {
  try {
    return await maybeGuardAutoResumeLoop(argv, ctx, env, opts);
  } catch (err) {
    logDispatchError(ctx, err);
    return argv;
  }
}

export async function handleDispatchAsync(argv, env = process.env, opts = {}) {
  const ctx = parseDispatchContext(argv, env);
  const nextArgv = await guardAutoResumeSafe(argv, ctx, env, opts);
  if (ctx.args["seam-check"] !== "1") return handleDispatch(nextArgv, env, opts);
  try {
    if (!verifyPreSeamState(ctx)) return 0;

    const seamRes = await evaluateSeamDecision(ctx.tpath, env, {
      fetchFn: opts.fetchFn,
      baseUrl: opts.baseUrl,
      timeoutMs: opts.seamTimeoutMs,
      threshold: resolveSeamThreshold(env),
    });
    if (!seamRes.ok || !seamRes.approved) {
      logSeamRejection(ctx, seamRes);
      return 0;
    }

    const phaseTag = seamRes.activePhase ? `,phase=${seamRes.activePhase}` : "";
    const updatedReason = `seam-decision(p=${seamRes.prob},>=${seamRes.threshold}${phaseTag},ms=${seamRes.latencyMs})`;
    logDispatch(
      ctx,
      `seam_approved conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} p=${seamRes.prob} thresh=${seamRes.threshold}${phaseTag} ms=${seamRes.latencyMs}`,
    );
    const seamArgv = replaceDispatchFlag(nextArgv, "--reason", updatedReason);
    if (typeof opts.onApprovedDispatch === "function") return opts.onApprovedDispatch(seamArgv, seamRes);
    return handleDispatch(seamArgv, env, opts);
  } catch (err) {
    logDispatchError(ctx, err);
    return 0;
  }
}
