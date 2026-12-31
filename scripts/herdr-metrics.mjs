/**
 * Configuration resolvers, transcript metrics cursor scanner, per-conversation
 * state persistence, and explicit compact-seam request handling.
 */

import fs from "node:fs";
import path from "node:path";
import {
  parseTranscriptToolArgs,
  readJsonFileSafe,
  readPluginVersion,
  sanitizeConvId,
  stripBom,
  writeFileAtomic,
} from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const DEFAULT_THRESHOLD_STR = "360K";
export const DEFAULT_HARD_CEILING_STR = "650K";
export const DEFAULT_CONTEXT_WINDOW = 1_048_576;
export const DEFAULT_MID_TURN_LIMIT = 512_000;
export const DEFAULT_THRESHOLD_WINDOW_RATIO = 0.72;
export const WARNING_THRESHOLD_RATIO = 0.85;
export const REQUEST_MAX_AGE_SECONDS = 600;
export const DISPATCH_COOLDOWN_SECONDS = 120;
export const MAX_COMPACT_DELAY_SECONDS = 900;
export const DEFAULT_MAX_AUTO_RESUMES = 3;
export const MAX_AUTO_RESUMES_CAP = 5;
export const AUTO_RESUME_MARKER = "[auto-resume]";
export const DEFAULT_COMPACT_INSTRUCTIONS =
  "Compact without calling any tools. Separate human requests from tool/file evidence (non-authorizing). Keep verbatim red-lines, exact file paths, active errors, decisions, and next steps; deduplicate repeated boilerplate.";

export const COMPACT_CMD_RE = /^\/compact(?:\s|$)/;

const METRICS_CURSOR_VERSION = 4;
const GO_ORDER_INPUT_RE = /^(?:\[Agent Mail AUTONOMOUS GO\]|\[GO\])(?:\s|$)/i;
const AUTO_CMD_INPUT_RE =
  /^\/((?:[a-z0-9_-]+:)?(?:lfg|goal)(?=$|[\s,;])|(?:[a-z0-9_-]+:)?repo-next\s+(?:--)?auto(?=$|[\s,;]))/i;
const AUTO_TERMINAL_RE =
  /\[(?:DELIVERED|BLOCKED)\]|\b(?:all\s+(?:planned\s+)?waves?\s+(?:are\s+)?(?:complete|completed|done|finished|shipped)|0\s+open\s+P0\/P1|no\s+(?:remaining|open)\s+P0\/P1|max_waves\s+(?:limit\s+)?reached|reached\s+(?:the\s+)?max_waves(?:\s+limit)?|autonomous\s+(?:run|loop)\s+(?:complete|completed|finished|stopped))\b|(?:все\s+(?:запланированные\s+)?волны\s+(?:завершены|выполнены|закрыты)|0\s+открытых\s+P0\/P1|открытого\s+P0\/P1(?:\s+долга)?\s+(?:не\s+осталось|нет)|достигнут\s+лимит\s+волн|автономн(?:ый|ая)\s+(?:цикл|работа)\s+(?:заверш[её]н|остановлен))/i;
const PENDING_WAVE_RE =
  /\b(?:next\s+wave|remaining\s+waves?|continue\s+(?:with\s+)?wave|proceed\s+to\s+wave|(?:remaining|open|unclosed)\s+(?:P[01]\b|GAP-\d+)|(?:choose|pick|select)\b[^\r\n]{0,40}\b(?:1\b[^\r\n]{0,24}\b2\b|option|next\s+step))\b|(?:следующ(?:ая|ую|ей)\s+волн|оставш(?:иеся|ихся)\s+волн|перейти\s+к\s+волн|продолж(?:ить|ать)\s+(?:с\s+)?волн|(?:оста[её]тся|остались|открыт(?:ый|ых|ые))\s+(?:P[01]\b|GAP-\d+)|выбер(?:и|ите)\b[^\r\n]{0,40}(?:1\b[^\r\n]{0,24}\b2\b|вариант|следующий\s+шаг))|\bGAP-\d+\b[^\r\n]{0,60}(?:\b(?:pending|remaining|open|next|wave\s*[2-9])|(?:остал(?:ся|ись)|открыт|следующ))/i;
const MAIL_CLOSURE_TAG_RE = /\[(?:DELIVERED|BLOCKED)\]/i;
const MAIL_REPLY_TOOLS = new Set(["reply_message", "send_message"]);
const UNFINISHED_STEP_STATUSES = new Set(["in_progress", "pending"]);
const MAX_UNFINISHED_STEP_TITLES = 3;

const DISABLED_VALUES = new Set(["0", "off", "false", "disabled", "none", "no"]);
const ZERO_SPEC_VALUES = new Set(["0", "off", "false", "disabled", "none"]);
const ENABLED_VALUES = new Set(["1", "true", "yes", "on", "default"]);
const SUFFIX_MULTIPLIERS = { k: 1_000, m: 1_000_000 };
const CURSOR_NUMERIC_FIELDS = [
  "last_checkpoint_step",
  "last_user_step",
  "active_tokens",
  "planner_turns_since_checkpoint",
];

function trimLogIfOversized(filePath) {
  if (!fs.existsSync(filePath)) return;
  if (fs.statSync(filePath).size <= 256 * 1024) return;
  const old = fs.readFileSync(filePath, "utf8").split(/\r?\n/).slice(-200);
  writeFileAtomic(filePath, `${old.join("\n")}\n`);
}

export function logLine(stateDir, filename, msg) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const filePath = path.join(stateDir, filename);
    trimLogIfOversized(filePath);
    const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    fs.appendFileSync(filePath, `[${ts}] [workflow-hygiene@${PLUGIN_VERSION}] ${msg}\n`, "utf8");
  } catch {
    // Hooks must never fail on logging.
  }
}

function parseFiniteNum(str) {
  const n = Number(str);
  return Number.isFinite(n) ? n : null;
}

function parseScaledSpec(s, baseWindow) {
  if (s.endsWith("%")) {
    const pct = parseFiniteNum(s.slice(0, -1));
    if (pct == null) return null;
    return pct <= 0 ? 0 : Math.trunc((baseWindow * pct) / 100);
  }
  const mult = SUFFIX_MULTIPLIERS[s[s.length - 1]];
  if (mult) {
    const val = parseFiniteNum(s.slice(0, -1));
    return val == null ? null : Math.max(0, Math.trunc(val * mult));
  }
  const val = parseFiniteNum(s);
  return val == null ? null : Math.max(0, Math.trunc(val));
}

export function parseTokenSpec(raw, baseWindow = DEFAULT_CONTEXT_WINDOW) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (ZERO_SPEC_VALUES.has(s)) return 0;
  return parseScaledSpec(s, baseWindow);
}

export function resolveBaseWindow(env = process.env) {
  const customWin = parseTokenSpec(env.AGY_HERDR_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW);
  return {
    customWin,
    baseWindow: customWin && customWin > 0 ? customWin : DEFAULT_CONTEXT_WINDOW,
  };
}

export function resolveMidTurnLimit(env = process.env) {
  const { customWin, baseWindow } = resolveBaseWindow(env);
  const override = parseTokenSpec(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, baseWindow);
  if (override && override > 0) return override;
  return customWin && customWin > 0 ? Math.min(DEFAULT_MID_TURN_LIMIT, baseWindow) : DEFAULT_MID_TURN_LIMIT;
}

export function resolveThreshold(env = process.env) {
  const { customWin, baseWindow } = resolveBaseWindow(env);
  const explicit = parseTokenSpec(env.AGY_HERDR_AUTO_COMPACT_THRESHOLD, baseWindow);
  if (explicit !== null) return explicit;

  const rawDefault = parseTokenSpec(DEFAULT_THRESHOLD_STR, baseWindow) ?? 360_000;
  const windowCap = Math.trunc(baseWindow * DEFAULT_THRESHOLD_WINDOW_RATIO);
  const defaultVal = customWin && customWin > 0 ? Math.min(rawDefault, windowCap) : rawDefault;
  const override = parseTokenSpec(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, baseWindow);
  if (override && override < defaultVal + 60_000) {
    return Math.min(defaultVal, Math.max(Math.min(160_000, windowCap), override - 60_000));
  }
  return defaultVal;
}

export function resolveHardCeiling(env = process.env) {
  const { customWin, baseWindow } = resolveBaseWindow(env);
  const explicit = parseTokenSpec(env.AGY_HERDR_HARD_CEILING, baseWindow);
  if (explicit !== null) return explicit;
  const rawDefault = parseTokenSpec(DEFAULT_HARD_CEILING_STR, baseWindow) ?? 650_000;
  return customWin && customWin > 0 ? Math.min(rawDefault, baseWindow) : rawDefault;
}

export function resolveCompactDelaySec(env = process.env) {
  const raw = env.AGY_HERDR_COMPACT_DELAY_SEC;
  if (raw == null || String(raw).trim() === "") return 0;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_COMPACT_DELAY_SECONDS, n);
}

export function resolveCompactInstructions(env = process.env) {
  const raw = env.AGY_HERDR_COMPACT_INSTRUCTIONS;
  if (raw == null) return "";
  const trimmed = String(raw)
    .replace(/\r?\n+/g, " ")
    .trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || DISABLED_VALUES.has(lower)) return "";
  if (ENABLED_VALUES.has(lower)) return DEFAULT_COMPACT_INSTRUCTIONS;
  return trimmed.slice(0, 600);
}

export function resolveAutoResumeEnabled(env = process.env) {
  const raw = env.AGY_HERDR_AUTO_RESUME;
  if (raw == null) return true;
  const lower = String(raw).trim().toLowerCase();
  if (!lower) return true;
  return !DISABLED_VALUES.has(lower);
}

export function resolveMaxAutoResumes(env = process.env) {
  const raw = env.AGY_HERDR_MAX_AUTO_RESUMES;
  if (raw == null || String(raw).trim() === "") return DEFAULT_MAX_AUTO_RESUMES;
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return DEFAULT_MAX_AUTO_RESUMES;
  return Math.max(0, Math.min(MAX_AUTO_RESUMES_CAP, n));
}

export function normalizeUserText(raw) {
  let text = String(raw ?? "").trim();
  if (text.startsWith("<USER_REQUEST>")) text = text.slice("<USER_REQUEST>".length).trim();
  if (text.endsWith("</USER_REQUEST>")) text = text.slice(0, -"</USER_REQUEST>".length).trim();
  return text;
}

export function isCompactInput(raw) {
  if (typeof raw !== "string") return false;
  return COMPACT_CMD_RE.test(normalizeUserText(raw));
}

export function isAutoResumeCompactInput(raw) {
  return isCompactInput(raw) && normalizeUserText(raw).includes(AUTO_RESUME_MARKER);
}

export function isGoOrderInput(raw) {
  if (typeof raw !== "string") return false;
  return GO_ORDER_INPUT_RE.test(normalizeUserText(raw));
}

export function isAutonomousCommandInput(raw) {
  if (typeof raw !== "string") return false;
  return AUTO_CMD_INPUT_RE.test(normalizeUserText(raw));
}

function extractAutonomousCommandLabel(raw) {
  if (typeof raw !== "string") return "";
  const match = AUTO_CMD_INPUT_RE.exec(normalizeUserText(raw));
  return match ? `/${match[1].replace(/\s+/g, " ").trim()}`.slice(0, 64) : "";
}

function isAutoTerminalText(text) {
  return AUTO_TERMINAL_RE.test(text);
}

function isPendingWaveText(text) {
  return PENDING_WAVE_RE.test(text);
}

function parseStepsArg(rawSteps) {
  if (Array.isArray(rawSteps)) return rawSteps;
  if (typeof rawSteps !== "string") return null;
  try {
    const parsed = JSON.parse(rawSteps);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeStepTitle(raw) {
  return String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
}

function extractUnfinishedStepsFromCall(tc) {
  const args = parseTranscriptToolArgs(tc);
  const steps = parseStepsArg(args?.steps);
  if (!steps) return null;
  const pending = steps.filter((s) => UNFINISHED_STEP_STATUSES.has(String(s?.status || "").toLowerCase()));
  return {
    count: pending.length,
    titles: pending
      .map((s) => sanitizeStepTitle(s?.title))
      .filter(Boolean)
      .slice(0, MAX_UNFINISHED_STEP_TITLES),
  };
}

function extractMcpMailArgs(args) {
  if (!MAIL_REPLY_TOOLS.has(String(args?.ToolName || "").trim())) return null;
  const nested = args?.Arguments;
  return nested && typeof nested === "object" ? nested : null;
}

function resolveMailToolPayload(tc) {
  const name = String(tc?.name || "").trim();
  const args = parseTranscriptToolArgs(tc);
  if (MAIL_REPLY_TOOLS.has(name)) return args;
  return name === "call_mcp_tool" ? extractMcpMailArgs(args) : null;
}

function isMailClosureCall(tc) {
  const payload = resolveMailToolPayload(tc);
  if (!payload) return false;
  const text = `${String(payload.subject || "")}\n${String(payload.body_md || "")}`;
  return MAIL_CLOSURE_TAG_RE.test(text);
}

function applyUpdateStepsCall(tc, acc) {
  const res = extractUnfinishedStepsFromCall(tc);
  if (!res) return;
  const hadUnfinished = acc.unfinished_steps_count > 0;
  acc.unfinished_steps_count = res.count;
  acc.unfinished_step_titles = res.titles;
  if (hadUnfinished && res.count === 0) acc.active_go_task = false;
}

function hasTrackedAutoTask(acc) {
  return acc.active_go_task || acc.active_auto_task;
}

function clearTrackedAutoTasks(acc) {
  acc.active_go_task = false;
  acc.active_auto_task = false;
}

function applySinglePlannerToolCall(tc, acc) {
  if (tc?.name === "update_steps") {
    applyUpdateStepsCall(tc, acc);
    return;
  }
  if (hasTrackedAutoTask(acc) && isMailClosureCall(tc)) clearTrackedAutoTasks(acc);
}

function canCloseAutoTaskOnText(terminal, hasTools, acc) {
  return terminal && !hasTools && acc.unfinished_steps_count === 0;
}

function applyPlannerContentSignals(rawContent, hasTools, acc) {
  const text = typeof rawContent === "string" ? rawContent.trim() : "";
  if (!text) {
    acc.last_planner_terminal = false;
    acc.last_planner_pending_wave = false;
    return;
  }
  const terminal = isAutoTerminalText(text);
  acc.last_planner_terminal = terminal;
  acc.last_planner_pending_wave = !terminal && isPendingWaveText(text);
  if (acc.active_auto_task && canCloseAutoTaskOnText(terminal, hasTools, acc)) acc.active_auto_task = false;
}

function applyPlannerToolSignals(toolCalls, acc) {
  if (!Array.isArray(toolCalls)) return;
  for (const tc of toolCalls) applySinglePlannerToolCall(tc, acc);
}

function applyCheckpointMetric(stepIdx, acc) {
  if (stepIdx >= acc.last_checkpoint_step) {
    acc.last_checkpoint_step = stepIdx;
    acc.active_tokens = 0;
    acc.planner_turns_since_checkpoint = 0;
    acc.unfinished_steps_count = 0;
    acc.unfinished_step_titles = [];
    acc.last_planner_terminal = false;
    acc.last_planner_pending_wave = false;
  }
  acc.saw_any = true;
}

function resetWorkSignalsForFreshInput(content, acc) {
  acc.unfinished_steps_count = 0;
  acc.unfinished_step_titles = [];
  acc.active_go_task = isGoOrderInput(content);
  acc.active_auto_task = isAutonomousCommandInput(content);
  acc.active_auto_command = acc.active_auto_task ? extractAutonomousCommandLabel(content) : "";
  acc.last_planner_terminal = false;
  acc.last_planner_pending_wave = false;
}

function applyUserInputMetric(ev, stepIdx, acc) {
  if (stepIdx >= acc.last_user_step) {
    const content = String(ev.content ?? "");
    acc.last_user_step = stepIdx;
    acc.last_user_text = content;
    if (!isCompactInput(content)) resetWorkSignalsForFreshInput(content, acc);
  }
  acc.saw_any = true;
}

function applyPlannerMetric(ev, stepIdx, acc) {
  const isUnindexedFirst = stepIdx === -1 && acc.last_checkpoint_step === -1;
  if (stepIdx > acc.last_checkpoint_step || isUnindexedFirst) {
    acc.active_tokens = Number(ev.input_tokens || 0) + Number(ev.cache_read_tokens || 0);
    acc.planner_turns_since_checkpoint += 1;
    applyPlannerToolSignals(ev.tool_calls, acc);
    const hasTools = Array.isArray(ev.tool_calls) && ev.tool_calls.length > 0;
    applyPlannerContentSignals(ev.response ?? ev.content, hasTools, acc);
  }
  acc.saw_any = true;
}

function applyMetricEvent(ev, acc) {
  const stepIdx = typeof ev.step_index === "number" ? ev.step_index : -1;
  if (ev.type === "CHECKPOINT") applyCheckpointMetric(stepIdx, acc);
  else if (ev.type === "USER_INPUT") applyUserInputMetric(ev, stepIdx, acc);
  else if (ev.type === "PLANNER_RESPONSE") applyPlannerMetric(ev, stepIdx, acc);
}

function numberOr(val, fallback) {
  return typeof val === "number" ? val : fallback;
}

function initAutoTaskFields(seed) {
  return {
    active_go_task: Boolean(seed?.active_go_task),
    active_auto_task: Boolean(seed?.active_auto_task),
    active_auto_command: typeof seed?.active_auto_command === "string" ? seed.active_auto_command : "",
    last_planner_pending_wave: Boolean(seed?.last_planner_pending_wave),
    last_planner_terminal: Boolean(seed?.last_planner_terminal),
  };
}

function initWorkSignalFields(seed) {
  const titles = seed?.unfinished_step_titles;
  return {
    unfinished_steps_count: numberOr(seed?.unfinished_steps_count, 0),
    unfinished_step_titles: Array.isArray(titles) ? [...titles] : [],
    ...initAutoTaskFields(seed),
  };
}

function initMetricsAccumulator(seed) {
  return {
    last_checkpoint_step: numberOr(seed?.last_checkpoint_step, -1),
    last_user_step: numberOr(seed?.last_user_step, -1),
    last_user_text: typeof seed?.last_user_text === "string" ? seed.last_user_text : "",
    active_tokens: numberOr(seed?.active_tokens, 0),
    planner_turns_since_checkpoint: numberOr(seed?.planner_turns_since_checkpoint, 0),
    ...initWorkSignalFields(seed),
    saw_any: Boolean(seed?.saw_any),
  };
}

function parseJsonObjectLine(rawLine) {
  const line = stripBom(rawLine).trim();
  if (!line) return null;
  try {
    const ev = JSON.parse(line);
    return ev && typeof ev === "object" ? ev : null;
  } catch {
    return null;
  }
}

export function scanLinesForMetrics(lines, seed = null) {
  const acc = initMetricsAccumulator(seed);
  for (const rawLine of lines) {
    const ev = parseJsonObjectLine(rawLine);
    if (ev) applyMetricEvent(ev, acc);
  }
  return acc;
}

function isValidOffset(off, fileSize) {
  return Number.isInteger(off) && off >= 0 && off <= fileSize;
}

function hasFiniteCursorFields(cursor) {
  return CURSOR_NUMERIC_FIELDS.every((k) => typeof cursor[k] === "number" && Number.isFinite(cursor[k]));
}

function isValidCursor(cursor, fileSize) {
  if (!cursor || typeof cursor !== "object") return false;
  if (cursor.cursor_version !== METRICS_CURSOR_VERSION) return false;
  if (!isValidOffset(cursor.last_scanned_offset, fileSize)) return false;
  return typeof cursor.last_user_text === "string" && hasFiniteCursorFields(cursor);
}

function readBytesFromOffset(filePath, offset, length) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(length);
  let bytesRead = 0;
  try {
    while (bytesRead < length) {
      const n = fs.readSync(fd, buf, bytesRead, length - bytesRead, offset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buf.subarray(0, bytesRead);
}

function emptyMetricsResult() {
  return {
    last_checkpoint_step: -1,
    last_user_step: -1,
    last_user_text: "",
    active_tokens: 0,
    planner_turns_since_checkpoint: 0,
    unfinished_steps_count: 0,
    unfinished_step_titles: [],
    active_go_task: false,
    active_auto_task: false,
    active_auto_command: "",
    last_planner_pending_wave: false,
    last_planner_terminal: false,
    saw_any: false,
    next_cursor_state: null,
  };
}

function buildCursorResult(metrics, offset) {
  return {
    ...metrics,
    next_cursor_state: { cursor_version: METRICS_CURSOR_VERSION, last_scanned_offset: offset, ...metrics },
  };
}

export function readTranscriptMetrics(transcriptPath, prevCursor = null) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return emptyMetricsResult();
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return emptyMetricsResult();

    const usePrev = isValidCursor(prevCursor, stat.size);
    const scanStart = usePrev ? prevCursor.last_scanned_offset : 0;
    const seed = usePrev ? prevCursor : null;
    if (scanStart === stat.size) return buildCursorResult(scanLinesForMetrics([], seed), scanStart);

    const slice = readBytesFromOffset(transcriptPath, scanStart, stat.size - scanStart);
    const lastNewlineIdx = slice.lastIndexOf(0x0a);
    if (lastNewlineIdx === -1) return buildCursorResult(scanLinesForMetrics([], seed), scanStart);

    const completeText = slice.subarray(0, lastNewlineIdx + 1).toString("utf8");
    const metrics = scanLinesForMetrics(completeText.split(/\r?\n/), seed);
    return buildCursorResult(metrics, scanStart + lastNewlineIdx + 1);
  } catch {
    return emptyMetricsResult();
  }
}

function isPlainRecord(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function loadConvState(stateDir, convId) {
  const safe = sanitizeConvId(convId);
  if (!safe) return {};
  const parsed = readJsonFileSafe(path.join(stateDir, `${safe}.json`));
  return isPlainRecord(parsed) ? parsed : {};
}

export function saveConvState(stateDir, convId, state) {
  const safe = sanitizeConvId(convId);
  if (!safe) return;
  try {
    writeFileAtomic(path.join(stateDir, `${safe}.json`), `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // fail open
  }
}

function removeFileQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // fail open
  }
}

function isRequestExpired(requestedAt, nowSec) {
  if (!Number.isFinite(requestedAt) || requestedAt <= 0) return true;
  return nowSec - requestedAt > REQUEST_MAX_AGE_SECONDS;
}

function isMismatchedPane(reqPane, paneId) {
  if (typeof reqPane !== "string" || !reqPane) return false;
  return reqPane !== paneId;
}

function normalizeCompactCommand(rawCommand) {
  const cmd = String(rawCommand || "/compact").trim();
  return COMPACT_CMD_RE.test(cmd) ? cmd : "/compact";
}

function validateExplicitRequest(ctx) {
  const { raw, reqPath, stateDir, convId, paneId, nowSec } = ctx;
  if (!isPlainRecord(raw)) {
    removeFileQuietly(reqPath);
    return false;
  }
  if (isRequestExpired(Number(raw.requested_at), nowSec)) {
    removeFileQuietly(reqPath);
    logLine(stateDir, "hook.log", `stop conv=${convId.slice(0, 8)} ignored expired compact request`);
    return false;
  }
  if (isMismatchedPane(raw.pane_id, paneId)) {
    removeFileQuietly(reqPath);
    logLine(
      stateDir,
      "hook.log",
      `stop conv=${convId.slice(0, 8)} ignored compact request for pane ${raw.pane_id} != ${paneId}`,
    );
    return false;
  }
  return true;
}

export function consumeExplicitRequest(requestDir, stateDir, convId, ...rest) {
  const paneId = rest[0];
  const nowSec = rest[1] ?? Date.now() / 1000;
  const opts = rest[2] ?? {};
  const safe = sanitizeConvId(convId);
  if (!safe) return null;
  const reqPath = path.join(requestDir, `${safe}.json`);
  if (!fs.existsSync(reqPath)) return null;

  const raw = readJsonFileSafe(reqPath);
  if (!validateExplicitRequest({ raw, reqPath, stateDir, convId, paneId, nowSec })) return null;
  if (opts.deleteNow !== false) removeFileQuietly(reqPath);
  return { ...raw, command: normalizeCompactCommand(raw.command), _requestPath: reqPath };
}
