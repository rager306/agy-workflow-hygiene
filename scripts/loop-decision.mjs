/**
 * Zero-dependency opt-in `gemini-decision-2` semantic loop judge for
 * `PostInvocation` and Herdr `[auto-resume]` dispatch (`workflow-hygiene`).
 *
 * Runs ONLY when opted in (`AGY_LOOP_JUDGE=shadow|nudge|enforce|on` or
 * `loopJudge.enabled: true` in `~/.gemini/config/decision.json`) AND after a
 * cheap multi-turn deterministic suspicion trigger fires. Groups calls by
 * distinct planner turn so single-turn parallel error batches never trigger
 * false positives. Always fails open (`verdict: "allow"`) on error or timeout.
 */

import path from "node:path";
import { EDIT_TOOLS, loadSharedDecisionConfig, parseTranscriptToolArgs, VERIFY_CMD_RE } from "./host-compat.mjs";
import { DEFAULT_DECISIONS_URL, DEFAULT_SEAM_MODEL, LEGACY_SEAM_MODEL, redactForDecision } from "./seam-decision.mjs";

export const DEFAULT_LOOP_NUDGE_THRESHOLD = 0.8;
export const DEFAULT_LOOP_TERMINATE_THRESHOLD = 0.9;
export const DEFAULT_LOOP_MIN_CONFIDENCE = 0.75;
export const DEFAULT_LOOP_TIMEOUT_MS = 2_500;
export const DEFAULT_LOOP_MIN_TURNS = 6;
export const DEFAULT_LOOP_COOLDOWN_TURNS = 3;
export const DEFAULT_LOOP_POST_NUDGE_COOLDOWN = 2;

const MAX_PROMPT_CHARS = 4_500;
const RECENT_TURN_WINDOW = 8;
const MAX_CALLS_PER_TURN = 5;
const MODE_ALIASES = new Map([
  ["off", "off"],
  ["0", "off"],
  ["false", "off"],
  ["no", "off"],
  ["disabled", "off"],
  ["none", "off"],
  ["shadow", "shadow"],
  ["nudge", "nudge"],
  ["1", "nudge"],
  ["true", "nudge"],
  ["yes", "nudge"],
  ["on", "nudge"],
  ["enforce", "enforce"],
]);
const CASCADE_STATUSES = new Set([404, 429]);

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const META_BLOCK_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>/gi;
const STEP_META_PREFIX_RE = /^(?:(?:Created|Completed)\s+At:\s*[^\r\n]*\r?\n)+/i;
const READ_FILE_OUTPUT_RE = /^Showing lines \d+-\d+ of \d+/m;
const REAL_CMD_ERROR_RE =
  /(?:(?:^|\n)Command exited with code [1-9]\d*\b|Encountered error in (?:step|tool) execution|rejected by transport)/;

const LOOP_QUESTIONS = {
  stuck_in_loop: {
    type: "noul",
    instructions:
      "Is the agent stuck in an unproductive multi-turn loop (repeating the same failing approach across turns, oscillating edits on the same file, hitting the same unresolved error across sequential turns, or churning over the same files/commands without measurable progress)? Note: multiple calls inside a single turn are one parallel batch, not a loop.",
    criteria: {
      true_description:
        "Clear multi-turn spinning: oscillating edits, repeating the same unresolved failure across sequential turns, or re-reading/re-running without advancing.",
      false_description:
        "Making real forward progress, resolving distinct errors step by step, multi-file implementation/refactoring, or a single-turn parallel batch that failed together.",
    },
  },
  loop_kind: {
    type: "choice",
    instructions: "Classify the dominant multi-turn pattern in this recent execution window.",
    criteria: {
      productive_iteration: "Normal forward progress across distinct files, steps, or narrowing diagnostics.",
      oscillating_edits: "Repeatedly editing the same file(s) back and forth across turns while checks keep failing.",
      repeating_same_error:
        "Re-running commands or edits across turns that repeatedly hit the same unresolved failure.",
      rabbit_hole_search: "Repeatedly reading or searching the same files/symbols across turns without converging.",
      polling_or_waiting: "Repeatedly checking status/logs/waiting across turns without advancing work.",
    },
  },
  intervention: {
    type: "score",
    instructions: "Rate what level of automated intervention is justified right now.",
    criteria: [
      "Do not interfere: productive work, single-turn batch errors, or normal multi-step debugging.",
      "Soft nudge: minor repetition; worth a brief reminder to step back and verify assumptions.",
      "Strong nudge: stuck multi-turn pattern; inject a directive to stop retrying this approach and switch strategy.",
      "Terminate loop: severe unproductive multi-turn spinning after repeated failed attempts; halt execution.",
    ],
  },
};

const LOOP_KIND_HINTS = {
  oscillating_edits: "Stop editing the same file repeatedly; re-read the failing test and root cause before patching.",
  repeating_same_error: "Stop retrying commands that hit the same error; diagnose the underlying blocker or report it.",
  rabbit_hole_search: "Stop re-reading the same files/symbols; summarize what is known and take a concrete next step.",
  polling_or_waiting: "Stop polling repeatedly; rely on NotificationTimeoutSeconds or reactive wakeup.",
};

function isInRange(n, min, max) {
  return Number.isFinite(n) && n >= min && n <= max;
}

function readBoundedFloat(raw, fallback, min, max) {
  if (raw == null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return isInRange(n, min, max) ? n : fallback;
}

function readFiniteNum(val) {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function normalizeModeToken(raw) {
  if (raw == null) return "";
  return MODE_ALIASES.get(String(raw).trim().toLowerCase()) || "";
}

function resolveModeFromConfig(cfg) {
  if (cfg?.enabled !== true) return "off";
  return normalizeModeToken(cfg.mode) || "nudge";
}

function pickFirstDefined(...values) {
  for (const v of values) {
    if (v != null && String(v).trim() !== "") return v;
  }
  return null;
}

function clampTimeout(raw, maxTimeoutMs) {
  const n = Number(raw);
  const base = Number.isFinite(n) && n >= 400 ? Math.floor(n) : DEFAULT_LOOP_TIMEOUT_MS;
  return Math.min(maxTimeoutMs, base);
}

function resolveJudgeTimeout(env, shared, opts) {
  const raw = pickFirstDefined(
    opts.timeoutMs,
    env?.AGY_LOOP_JUDGE_TIMEOUT_MS,
    shared.loopJudge?.timeoutMs,
    shared.timeoutMs,
  );
  return clampTimeout(raw, opts.maxTimeoutMs ?? 3_500);
}

function firstNonEmpty(...values) {
  for (const val of values) {
    const trimmed = String(val ?? "").trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function resolveJudgeModel(env, shared, opts) {
  return (
    firstNonEmpty(opts.model, env?.AGY_LOOP_JUDGE_MODEL, shared.loopJudge?.model, shared.model) || DEFAULT_SEAM_MODEL
  );
}

function readThresholdSetting(envVal, cfgVal, bounds) {
  return readBoundedFloat(pickFirstDefined(envVal, cfgVal), bounds.fallback, bounds.min, bounds.max);
}

function resolveJudgeThresholds(env, shared) {
  const cfg = shared.loopJudge || {};
  const nudgeThreshold = readThresholdSetting(env?.AGY_LOOP_JUDGE_NUDGE_THRESHOLD, cfg.nudgeThreshold, {
    fallback: DEFAULT_LOOP_NUDGE_THRESHOLD,
    min: 0.5,
    max: 0.98,
  });
  const rawTerminate = readThresholdSetting(env?.AGY_LOOP_JUDGE_TERMINATE_THRESHOLD, cfg.terminateThreshold, {
    fallback: DEFAULT_LOOP_TERMINATE_THRESHOLD,
    min: 0.6,
    max: 0.99,
  });
  return { nudgeThreshold, terminateThreshold: Math.max(nudgeThreshold, rawTerminate) };
}

function resolveJudgeApiKey(opts, shared) {
  return Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
}

/**
 * Resolve opt-in semantic loop-judge configuration from env + `~/.gemini/config/decision.json`.
 * Never inherits top-level `decision.json.enabled` without explicit `loopJudge.enabled: true`.
 */
export function resolveLoopJudgeConfig(env = process.env, opts = {}) {
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const mode = normalizeModeToken(env?.AGY_LOOP_JUDGE) || resolveModeFromConfig(shared.loopJudge);
  const thresholds = resolveJudgeThresholds(env, shared);
  const apiKey = resolveJudgeApiKey(opts, shared);

  return {
    mode,
    enabled: mode !== "off",
    ...thresholds,
    minConfidence: DEFAULT_LOOP_MIN_CONFIDENCE,
    timeoutMs: resolveJudgeTimeout(env, shared, opts),
    model: resolveJudgeModel(env, shared, opts),
    apiKey,
    hasApiKey: apiKey.length > 0,
  };
}

function parseUserRequestText(raw) {
  const str = String(raw ?? "");
  const m = USER_REQUEST_RE.exec(str);
  const body = m ? m[1] : str.replace(META_BLOCK_RE, "");
  return body.replace(/\s+/g, " ").trim();
}

function extractGoalLine(events, boundaryIdx) {
  for (let i = boundaryIdx; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type !== "USER_INPUT") continue;
    const body = parseUserRequestText(ev.content);
    if (body && body !== "/compact") return `Goal: ${redactForDecision(body).slice(0, 200)}`;
  }
  return "Goal: (active session)";
}

function findWindowBoundary(events) {
  let boundaryIdx = -1;
  let boundaryStep = -1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === "USER_INPUT" || ev?.type === "CHECKPOINT") {
      boundaryIdx = i;
      boundaryStep = typeof ev.step_index === "number" ? ev.step_index : i;
    }
  }
  return { startIdx: boundaryIdx + 1, boundaryIdx, boundaryStep };
}

function extractFilePathArg(args) {
  return firstNonEmpty(args?.Path, args?.TargetFile, args?.path);
}

function extractCommandArg(args) {
  return firstNonEmpty(args?.CommandLine, args?.command);
}

function extractCommandTarget(args) {
  const cmd = extractCommandArg(args).split(/\s+/).slice(0, 2).join(" ");
  return cmd ? `cmd:${cmd}` : "";
}

function extractMcpTarget(args) {
  const tool = firstNonEmpty(args?.ToolName, args?.toolName);
  return tool ? `mcp:${tool}` : "";
}

function extractCallTarget(name, args) {
  const filePath = extractFilePathArg(args);
  if (filePath) return filePath;
  if (name === "run_command") return extractCommandTarget(args);
  if (name === "call_mcp_tool") return extractMcpTarget(args);
  return name;
}

function hasExplicitErrorField(ev) {
  const status = String(ev?.status || "").toUpperCase();
  if (status === "ERROR" || status === "FAILED") return true;
  return Boolean(ev?.error);
}

function isRealCommandFailureText(cleaned) {
  if (!cleaned || READ_FILE_OUTPUT_RE.test(cleaned)) return false;
  return REAL_CMD_ERROR_RE.test(cleaned);
}

function isGenericFailure(ev, cleaned) {
  return hasExplicitErrorField(ev) || isRealCommandFailureText(cleaned);
}

function buildCallEntry(tc, stepIdx) {
  const name = String(tc?.name || "").trim();
  const args = parseTranscriptToolArgs(tc);
  const filePath = extractFilePathArg(args);
  return {
    step: stepIdx,
    tool: name,
    args,
    filePath,
    target: extractCallTarget(name, args),
    resultText: "",
    isError: false,
  };
}

function stripStepMeta(content) {
  return String(content ?? "")
    .replace(STEP_META_PREFIX_RE, "")
    .trim();
}

function compactSingleLine(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function applyGenericResult(ev, pendingQueue) {
  if (pendingQueue.length === 0) return;
  const entry = pendingQueue.shift();
  const cleaned = stripStepMeta(ev?.content);
  const rawSummary = ev?.error || cleaned;
  entry.isError = isGenericFailure(ev, cleaned);
  entry.resultText = compactSingleLine(rawSummary).slice(0, 240);
}

function appendPlannerTurn(ev, idx, turns, pendingQueue) {
  const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
  if (calls.length === 0) return;
  const stepIdx = typeof ev.step_index === "number" ? ev.step_index : idx;
  const entries = calls.map((tc) => buildCallEntry(tc, stepIdx));
  pendingQueue.push(...entries);
  turns.push({ step: stepIdx, calls: entries });
}

function collectCorrelatedTurns(events, startIdx) {
  const turns = [];
  const pendingQueue = [];
  for (let i = startIdx; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === "PLANNER_RESPONSE") appendPlannerTurn(ev, i, turns, pendingQueue);
    else if (ev?.type === "GENERIC") applyGenericResult(ev, pendingQueue);
  }
  return turns;
}

function isPassingVerifyCall(c) {
  if (c.tool !== "run_command" || c.isError) return false;
  return VERIFY_CMD_RE.test(extractCommandArg(c.args));
}

function inspectTurnCalls(calls, uniqueTargets) {
  let hasErr = false;
  let hasPassVerify = false;
  const editedPaths = new Set();
  for (const c of calls) {
    if (c.isError) hasErr = true;
    if (EDIT_TOOLS.has(c.tool) && c.filePath) editedPaths.add(c.filePath);
    if (isPassingVerifyCall(c)) hasPassVerify = true;
    if (c.target) uniqueTargets.add(c.target);
  }
  return { hasErr, hasPassVerify, editedPaths };
}

function tallyTurnSignals(turn, stats) {
  const summary = inspectTurnCalls(turn.calls, stats.uniqueTargets);
  if (summary.hasErr) stats.errorTurns += 1;
  if (summary.hasPassVerify) stats.passedVerifyTurns += 1;
  for (const fp of summary.editedPaths) {
    stats.editTurnCounts.set(fp, (stats.editTurnCounts.get(fp) || 0) + 1);
  }
}

function isNarrowTargetChurn(recentLen, targetCount, passedVerifyTurns) {
  if (recentLen < 6 || passedVerifyTurns > 0) return false;
  return targetCount > 0 && targetCount <= 2;
}

function collectSuspicionReasons(recent, stats) {
  const maxSameFileEditTurns = Math.max(0, ...stats.editTurnCounts.values());
  const reasons = [];
  if (maxSameFileEditTurns >= 4 && stats.passedVerifyTurns === 0) {
    reasons.push(`same_file_edit_turns=${maxSameFileEditTurns}`);
  }
  if (stats.errorTurns >= 3) {
    reasons.push(`error_turns=${stats.errorTurns}/${recent.length}`);
  }
  if (isNarrowTargetChurn(recent.length, stats.uniqueTargets.size, stats.passedVerifyTurns)) {
    reasons.push(`narrow_targets=${stats.uniqueTargets.size}`);
  }
  return reasons;
}

function resolveMinTurns(opts) {
  return Number.isInteger(opts.minTurns) && opts.minTurns >= 2 ? opts.minTurns : DEFAULT_LOOP_MIN_TURNS;
}

function createTurnStats() {
  return { editTurnCounts: new Map(), errorTurns: 0, passedVerifyTurns: 0, uniqueTargets: new Set() };
}

/**
 * Cheap deterministic multi-turn suspicion trigger (0ms, $0).
 * Counts DISTINCT planner turns rather than raw parallel calls so a single-turn
 * batch of failing calls never triggers the judge.
 */
export function detectLoopSuspicion(events, opts = {}) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const { startIdx, boundaryIdx, boundaryStep } = findWindowBoundary(events);
  const turns = collectCorrelatedTurns(events, startIdx);
  if (turns.length < resolveMinTurns(opts)) return null;

  const recent = turns.slice(-RECENT_TURN_WINDOW);
  const stats = createTurnStats();
  for (const t of recent) tallyTurnSignals(t, stats);

  const reasons = collectSuspicionReasons(recent, stats);
  if (reasons.length === 0) return null;

  return {
    reasons,
    goalLine: extractGoalLine(events, boundaryIdx),
    recentTurns: recent,
    turnCount: turns.length,
    lastTurnStep: recent[recent.length - 1].step,
    windowBoundaryStep: boundaryStep,
  };
}

function formatCallDetail(c) {
  if (c.filePath) return path.basename(c.filePath);
  const cmd = extractCommandArg(c.args);
  if (cmd) return redactForDecision(cmd).replace(/\s+/g, " ").slice(0, 100);
  if (c.args?.ToolName) return `${c.args.ServerName || "mcp"}:${c.args.ToolName}`;
  return redactForDecision(JSON.stringify(c.args ?? {})).slice(0, 80);
}

function summarizeCallForPrompt(c) {
  const detail = formatCallDetail(c);
  const status = c.isError ? "ERROR" : "ok";
  const maxOut = c.isError ? 170 : 65;
  const snippet = c.resultText ? redactForDecision(c.resultText).slice(0, maxOut) : "";
  return `${c.tool}(${detail}) -> ${status}${snippet ? ` | ${snippet}` : ""}`;
}

function formatTurnBlock(t, index) {
  const batchTag = t.calls.length > 1 ? ` (${t.calls.length} parallel calls)` : "";
  const out = [`[turn ${index + 1} step=${t.step}${batchTag}]`];
  for (const c of t.calls.slice(0, MAX_CALLS_PER_TURN)) {
    out.push(`  - ${summarizeCallForPrompt(c)}`);
  }
  if (t.calls.length > MAX_CALLS_PER_TURN) {
    out.push(`  - ... (+${t.calls.length - MAX_CALLS_PER_TURN} more parallel calls)`);
  }
  return out;
}

export function formatSuspicionPrompt(suspicion) {
  const lines = [suspicion.goalLine];
  for (let i = 0; i < suspicion.recentTurns.length; i += 1) {
    lines.push(...formatTurnBlock(suspicion.recentTurns[i], i));
  }
  const joined = lines.join("\n");
  return joined.length > MAX_PROMPT_CHARS ? joined.slice(-MAX_PROMPT_CHARS) : joined;
}

function shouldCascadeModel(res, idx, total, deadlineAt) {
  if (!res || res.ok) return false;
  if (!CASCADE_STATUSES.has(res.status)) return false;
  return idx + 1 < total && deadlineAt - Date.now() >= 400;
}

function buildDecisionRequestInit(req, model, signal) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": req.apiKey },
    body: JSON.stringify({ model, input: req.input, questions: LOOP_QUESTIONS }),
    signal,
  };
}

async function postDecisionOnce(fetchFn, req, model, remainingMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${remainingMs}ms`)), remainingMs);
  timer.unref?.();
  try {
    const response = await fetchFn(req.baseUrl, buildDecisionRequestInit(req, model, controller.signal));
    if (!response) throw new Error("empty fetch response");
    return { ok: true, response, rawText: await response.text() };
  } catch {
    return { ok: false, response: null, rawText: "" };
  } finally {
    clearTimeout(timer);
  }
}

function formatCascadeOutcome(last, activeModel, latencyMs) {
  if (last.response?.ok) return { ok: true, rawText: last.rawText, model: activeModel, latencyMs };
  const code = last.response?.status ?? "error";
  return { ok: false, status: `http_${code}`, model: activeModel, latencyMs };
}

async function fetchLoopDecisionWithCascade(fetchFn, req) {
  const startedAt = Date.now();
  const deadlineAt = startedAt + req.timeoutMs;
  let activeModel = req.candidateModels[0];
  let last = { ok: false, response: null, rawText: "" };

  for (let i = 0; i < req.candidateModels.length; i += 1) {
    activeModel = req.candidateModels[i];
    const remainingMs = Math.max(300, deadlineAt - Date.now());
    last = await postDecisionOnce(fetchFn, req, activeModel, remainingMs);
    if (!last.ok) return { ok: false, status: "fetch_error", model: activeModel, latencyMs: Date.now() - startedAt };
    if (!shouldCascadeModel(last.response, i, req.candidateModels.length, deadlineAt)) break;
  }

  return formatCascadeOutcome(last, activeModel, Date.now() - startedAt);
}

function hasSufficientConfidence(metrics, minConfidence) {
  return metrics.confidence !== null && metrics.confidence >= minConfidence;
}

function meetsNudgeThresholds(metrics, nudgeThreshold) {
  return metrics.stuckProb >= nudgeThreshold && metrics.intervention !== null && metrics.intervention >= 1.5;
}

function isAboveNudgeFloor(metrics, cfg) {
  if (metrics.loopKind === "productive_iteration") return false;
  if (!hasSufficientConfidence(metrics, cfg.minConfidence)) return false;
  return meetsNudgeThresholds(metrics, cfg.nudgeThreshold);
}

function classifyLoopVerdict(metrics, cfg) {
  if (!isAboveNudgeFloor(metrics, cfg)) return "allow";
  const isSevere = metrics.stuckProb >= cfg.terminateThreshold && metrics.intervention >= 2.2;
  return isSevere ? "terminate_candidate" : "nudge_candidate";
}

function roundOptionalNum(val) {
  const num = readFiniteNum(val);
  return num === null ? null : Number(num.toFixed(3));
}

function readChoiceLabel(ans) {
  const raw = ans?.choice;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function extractLoopMetrics(answers) {
  if (!answers || typeof answers !== "object") return null;
  const stuckAns = answers.stuck_in_loop;
  const stuckProb = roundOptionalNum(stuckAns?.noul);
  if (stuckProb === null) return null;
  return {
    stuckProb,
    confidence: roundOptionalNum(stuckAns?.confidence),
    loopKind: readChoiceLabel(answers.loop_kind),
    intervention: roundOptionalNum(answers.intervention?.score),
  };
}

function parseJsonSafe(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

function parseLoopAnswers(rawText, cfg, meta) {
  const parsed = parseJsonSafe(rawText);
  if (!parsed) return { ok: false, verdict: "allow", status: "invalid_json", ...meta };
  const blockReason = parsed?.prompt_feedback?.block_reason;
  if (blockReason) return { ok: false, verdict: "allow", status: `blocked_${blockReason}`, ...meta };

  const metrics = extractLoopMetrics(parsed?.answers);
  if (!metrics) return { ok: false, verdict: "allow", status: "missing_answer", ...meta };
  const verdict = classifyLoopVerdict(metrics, cfg);
  return { ok: true, status: "ok", verdict, ...metrics, ...meta };
}

function buildCandidateModels(model, opts) {
  if (opts.allowFallback !== false && model === DEFAULT_SEAM_MODEL) {
    return [DEFAULT_SEAM_MODEL, LEGACY_SEAM_MODEL];
  }
  return [model];
}

function checkDecisionPreconditions(cfg, fetchFn) {
  if (!cfg.enabled) return "disabled";
  if (!cfg.hasApiKey) return "no_api_key";
  return typeof fetchFn === "function" ? "" : "no_fetch";
}

/**
 * Evaluate a suspicious multi-turn execution window via `gemini-decision-2`.
 * Always fails open (`verdict: "allow"`) on missing key, network error, or timeout.
 */
export async function evaluateLoopDecision(suspicion, env = process.env, opts = {}) {
  const cfg = resolveLoopJudgeConfig(env, opts);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const skipReason = checkDecisionPreconditions(cfg, fetchFn);
  if (skipReason) return { ok: false, verdict: "allow", status: skipReason, mode: cfg.mode };

  const fetched = await fetchLoopDecisionWithCascade(fetchFn, {
    baseUrl: firstNonEmpty(opts.baseUrl, DEFAULT_DECISIONS_URL),
    apiKey: cfg.apiKey,
    candidateModels: buildCandidateModels(cfg.model, opts),
    input: formatSuspicionPrompt(suspicion),
    timeoutMs: cfg.timeoutMs,
  });
  const meta = {
    mode: cfg.mode,
    model: fetched.model,
    fallbackFrom: fetched.model !== cfg.model ? cfg.model : null,
    latencyMs: fetched.latencyMs,
    reasons: suspicion.reasons,
  };
  return fetched.ok
    ? parseLoopAnswers(fetched.rawText, cfg, meta)
    : { ok: false, verdict: "allow", status: fetched.status, ...meta };
}

/**
 * Build a concise system-message directive for a confirmed semantic loop.
 */
export function buildLoopJudgeMessage(result, action, pluginVersion) {
  const kind = result.loopKind || "stuck_loop";
  const hint =
    LOOP_KIND_HINTS[kind] || "Stop repeating the failing pattern, diagnose the root cause, and change strategy.";
  const stats = `p=${result.stuckProb}, kind=${kind}, intv=${result.intervention}`;
  if (action === "terminate") {
    return (
      `[Semantic Loop Judge] Stopped execution after persistent multi-turn loop without recovery ` +
      `(${stats}, workflow-hygiene@${pluginVersion}). ${hint}`
    );
  }
  return `[Semantic Loop Judge] Detected multi-turn loop (${stats}). ${hint}`;
}
