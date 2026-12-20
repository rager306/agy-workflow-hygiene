import { closeOpenCodeFence, DEFAULT_HEAD_LINES, DEFAULT_MAX_CHARS, DEFAULT_TAIL_LINES } from "./compress-formats.mjs";
import { loadSharedDecisionConfig } from "./host-compat.mjs";
import { DEFAULT_DECISIONS_URL, DEFAULT_SEAM_MODEL, redactForDecision } from "./seam-decision.mjs";

export const DEFAULT_DECISION_FILTER_MIN_CHARS = 12_288;
export const DEFAULT_DECISION_FILTER_TIMEOUT_MS = 2_500;
export const DEFAULT_DECISION_FILTER_THRESHOLD = 0.65;

const TRUTHY_TOKENS = new Set(["1", "true", "yes", "on"]);
const FALSY_TOKENS = new Set(["0", "false", "no", "off"]);

function readFiniteNumber(val) {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function resolvePostToolDecisionEnabled(env = process.env, opts = {}) {
  const raw = String(env?.AGY_POSTTOOL_DECISION_FILTER ?? "")
    .trim()
    .toLowerCase();
  if (TRUTHY_TOKENS.has(raw)) return true;
  if (FALSY_TOKENS.has(raw)) return false;
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  return shared.postToolFilter?.enabled === true;
}

function buildMiddleRange(lineCount, headLines, tailLines) {
  const headSkip = Math.min(headLines, lineCount);
  const tailSkip = Math.min(tailLines, Math.max(0, lineCount - headSkip));
  const midEnd = Math.max(headSkip, lineCount - tailSkip);
  return { midStart: headSkip, midEnd, midCount: midEnd - headSkip };
}

function buildMiddleBlocks(sourceText, headLines, tailLines) {
  const lines = String(sourceText ?? "").split(/\r?\n/);
  const { midStart, midEnd, midCount } = buildMiddleRange(lines.length, headLines, tailLines);
  if (midCount < 16) return [];

  const maxBlocks = 20;
  const blockSize = Math.max(8, Math.ceil(midCount / maxBlocks));
  const blocks = [];
  for (let i = midStart; i < midEnd && blocks.length < maxBlocks; i += blockSize) {
    const end = Math.min(midEnd, i + blockSize);
    const sliceText = lines.slice(i, end).join("\n");
    const digest = redactForDecision(sliceText).replace(/\s+/g, " ").trim().slice(0, 320);
    if (!digest) continue;
    blocks.push({ id: `b${blocks.length + 1}`, startLine: i + 1, endLine: end, raw: sliceText, digest });
  }
  return blocks;
}

function buildBlockQuestion(b) {
  return {
    type: "noul",
    instructions: `Does middle block ${b.id} (L${b.startLine}-L${b.endLine}) contain critical non-redundant details, warnings, test assertions, schema definitions, or actionable findings that an engineer would need to re-read the spill file for if omitted?`,
    criteria: {
      true_description: "Contains unique errors, warnings, concrete failures, key metrics, or actionable diagnostics.",
      false_description: "Repetitive progress lines, passing test chatter, or boilerplate safe to omit.",
    },
  };
}

function buildMiddlePayload(blocks, opts) {
  const toolName = String(opts.toolName || "run_command");
  const cmdHint = opts.cmdHint ? ` (${redactForDecision(String(opts.cmdHint)).slice(0, 80)})` : "";
  const input = [
    `Tool output middle blocks from ${toolName}${cmdHint}:`,
    ...blocks.map((b) => `[${b.id} L${b.startLine}-L${b.endLine}] ${b.digest}`),
  ].join("\n");

  const questions = {};
  for (const b of blocks) questions[`keep_${b.id}`] = buildBlockQuestion(b);
  return { input, questions };
}

async function fetchDecisionResponse(fetchFn, req) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${req.remainingMs}ms`)), req.remainingMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetchFn(req.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": req.apiKey },
      body: JSON.stringify({ model: req.model, input: req.input, questions: req.questions }),
      signal: controller.signal,
    });
    return { res, rawText: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableStatus(status) {
  return status === 404 || status === 429;
}

function shouldRetryFallback(res, hasMore, deadlineAt) {
  if (!hasMore || res.ok) return false;
  if (!isRetryableStatus(res.status)) return false;
  return deadlineAt - Date.now() >= 400;
}

async function requestMiddleDecisions(fetchFn, req) {
  const deadlineAt = Date.now() + req.timeoutMs;
  let last = { res: null, rawText: "" };
  for (let i = 0; i < req.candidateModels.length; i += 1) {
    last = await fetchDecisionResponse(fetchFn, {
      baseUrl: req.baseUrl,
      apiKey: req.apiKey,
      model: req.candidateModels[i],
      input: req.input,
      questions: req.questions,
      remainingMs: Math.max(300, deadlineAt - Date.now()),
    });
    const hasMore = i + 1 < req.candidateModels.length;
    if (!shouldRetryFallback(last.res, hasMore, deadlineAt)) break;
  }
  return last;
}

function evaluateBlockScore(block, ans, threshold) {
  const p = readFiniteNumber(ans?.noul);
  if (p === null) return null;
  const conf = readFiniteNumber(ans?.confidence);
  // Spread-aware confidence guard: fail-safe keep borderline uncertain blocks (conf < 0.72, p >= 0.35)
  const lowConfKeep = conf !== null && conf < 0.72 && p >= 0.35;
  if (p < threshold && !lowConfKeep) return null;
  return { block, p, lowConfKeep: lowConfKeep && p < threshold };
}

function scoreSelectedBlocks(blocks, answers, threshold) {
  const scored = [];
  for (const b of blocks) {
    const entry = evaluateBlockScore(b, answers[`keep_${b.id}`], threshold);
    if (entry) scored.push(entry);
  }
  scored.sort((a, b) => b.p - a.p || a.block.startLine - b.block.startLine);
  return scored;
}

function formatBlockEntry({ block, p, lowConfKeep }) {
  const clipped = block.raw.length > 420 ? `${block.raw.slice(0, 417)}...` : block.raw;
  const tag = lowConfKeep ? `p=${p.toFixed(2)}, uncertain` : `p=${p.toFixed(2)}`;
  return `L${block.startLine}-L${block.endLine} (${tag}):\n${closeOpenCodeFence(clipped)}`;
}

function formatSelectedBlocks(scored, maxChars) {
  const out = [];
  let usedChars = 0;
  const maxBudget = Math.max(600, Math.floor(maxChars * 0.25));
  for (const item of scored.slice(0, 3)) {
    const entry = formatBlockEntry(item);
    if (usedChars + entry.length > maxBudget && out.length > 0) break;
    out.push(entry);
    usedChars += entry.length;
  }
  return out;
}

function resolveConfiguredModel(env, opts, shared) {
  return (
    String(opts.model || "").trim() ||
    String(env?.AGY_POSTTOOL_DECISION_MODEL || "").trim() ||
    shared.model ||
    DEFAULT_SEAM_MODEL
  );
}

function resolveCandidateModels(env, opts, shared) {
  const model = resolveConfiguredModel(env, opts, shared);
  if (opts.allowFallback !== false && model === DEFAULT_SEAM_MODEL) {
    return [DEFAULT_SEAM_MODEL, "gemini-decision-1"];
  }
  return [model];
}

function resolveApiKey(opts, shared) {
  return Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
}

function resolveRequestParams(env, opts, shared) {
  return {
    baseUrl: String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL,
    candidateModels: resolveCandidateModels(env, opts, shared),
    timeoutMs: Number.isFinite(opts.timeoutMs) ? Math.max(300, opts.timeoutMs) : DEFAULT_DECISION_FILTER_TIMEOUT_MS,
    threshold: Number.isFinite(opts.threshold) ? opts.threshold : DEFAULT_DECISION_FILTER_THRESHOLD,
    maxChars: opts.maxChars ?? DEFAULT_MAX_CHARS,
  };
}

function parseDecisionAnswers(res, rawText) {
  if (!res?.ok) return null;
  const parsed = JSON.parse(rawText);
  if (parsed?.prompt_feedback?.block_reason) return null;
  return parsed?.answers || null;
}

/**
 * Opt-in `gemini-decision-2` middle-block survival filter for >12 KiB log outputs.
 * Splits the omitted middle region into up to 20 redacted blocks and scores them in
 * one zero-output-token prefill pass to preserve high-signal middle context and cut
 * `spill_rereads`. Always fails open (`[]`) on error, timeout, or missing key.
 */
export async function selectHighSalienceMiddleBlocks(sourceText, env = process.env, opts = {}) {
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const apiKey = resolveApiKey(opts, shared);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (!apiKey || typeof fetchFn !== "function") return [];

  const blocks = buildMiddleBlocks(
    sourceText,
    opts.headLines ?? DEFAULT_HEAD_LINES,
    opts.tailLines ?? DEFAULT_TAIL_LINES,
  );
  if (blocks.length === 0) return [];

  const params = resolveRequestParams(env, opts, shared);
  const { input, questions } = buildMiddlePayload(blocks, opts);

  try {
    const { res, rawText } = await requestMiddleDecisions(fetchFn, {
      ...params,
      apiKey,
      input,
      questions,
    });
    const answers = parseDecisionAnswers(res, rawText);
    if (!answers) return [];
    const scored = scoreSelectedBlocks(blocks, answers, params.threshold);
    return formatSelectedBlocks(scored, params.maxChars);
  } catch {
    return [];
  }
}
