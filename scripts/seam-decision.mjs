// Zero-dependency opt-in `gemini-decision-2` milestone-seam detector for the
// detached Herdr `dispatch` worker. Runs ONLY when opted in via
// `AGY_HERDR_SEAM_DECISION=on` or `~/.gemini/config/decision.json` and the
// configured API key env (`GEMINI_API_KEY` default) is present inside the gray zone
// (`seamMinTokens <= active < threshold`). Redacts secrets defensively before any
// network I/O and always fails open (`approved: false`).
import fs from "node:fs";
import { loadSharedDecisionConfig, stripBom } from "./host-compat.mjs";

export const DEFAULT_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_SEAM_MODEL = "gemini-decision-2";
export const LEGACY_SEAM_MODEL = "gemini-decision-1";
export const DEFAULT_SEAM_MIN_TOKENS_STR = "250K";
export const DEFAULT_SEAM_THRESHOLD = 0.85;
export const DEFAULT_SEAM_TIMEOUT_MS = 4_000;
const TAIL_SCAN_BYTES = 192 * 1024;

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const META_BLOCK_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>/gi;
const STEP_META_PREFIX_RE = /^(?:(?:Created|Completed)\s+At:\s*[^\r\n]*\r?\n)+/i;
const READ_FILE_OUTPUT_RE = /^Showing lines \d+-\d+ of \d+/m;
const REAL_CMD_ERROR_RE =
  /(?:(?:^|\n)Command exited with code [1-9]\d*\b|Encountered error in (?:step|tool) execution|rejected by transport)/;
const HEX_ONLY_RE = /^[0-9a-f]{24,64}$/i;
const PATH_LIKE_RE = /[\\/]/;

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let ent = 0;
  for (const c of counts.values()) {
    const p = c / str.length;
    ent -= p * Math.log2(p);
  }
  return ent;
}

export function redactForDecision(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "$1 [REDACTED_TOKEN]");
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@");
  out = out.replace(
    /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|sk_(?:live|test)_|AIza|AKIA|ASIA|xox[baprs]-|tvly-|jina_|keen_)[A-Za-z0-9_-]{12,}\b/g,
    "[REDACTED_KEY]",
  );
  out = out.replace(
    /\b(ANTIGRAVITY_CSRF_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY|TYPESAFE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|CLIENT[_-]?SECRET|PASSWORD|PASSWD|SECRET[_-]?KEY)\s*([:=])\s*["']?([^\s"',;]{8,})["']?/gi,
    "$1$2[REDACTED]",
  );
  out = out.replace(/\b[A-Za-z0-9_-]{28,}\b/g, (tok) => {
    if (HEX_ONLY_RE.test(tok) || PATH_LIKE_RE.test(tok)) return tok;
    if (tok.includes("__") || /^CORTEX_STEP_TYPE_/.test(tok)) return tok;
    if (/[A-Z]/.test(tok) && /[a-z]/.test(tok) && /[0-9]/.test(tok) && shannonEntropy(tok) >= 4.2) {
      return "[REDACTED_HIGH_ENTROPY]";
    }
    return tok;
  });
  return out;
}

export function resolveSeamDecisionEnabled(env = process.env, opts = {}) {
  const raw = String(env?.AGY_HERDR_SEAM_DECISION ?? "")
    .trim()
    .toLowerCase();
  if (raw) {
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
  }
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  if (typeof shared.seamDecision?.enabled === "boolean") return shared.seamDecision.enabled;
  if (typeof shared.enabled === "boolean") return shared.enabled;
  return false;
}

export function resolveSeamThreshold(env = process.env, opts = {}) {
  const raw = env?.AGY_HERDR_SEAM_THRESHOLD;
  if (raw != null && String(raw).trim() !== "") {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n >= 0.5 && n <= 0.98) return n;
    return DEFAULT_SEAM_THRESHOLD;
  }
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const cfgNum = Number(shared.seamDecision?.threshold);
  if (Number.isFinite(cfgNum) && cfgNum >= 0.5 && cfgNum <= 0.98) return cfgNum;
  return DEFAULT_SEAM_THRESHOLD;
}

export function resolveSeamMinTokens(
  env = process.env,
  threshold = 360_000,
  parseTokenSpecFn = null,
  baseWindow = 1_048_576,
  opts = {},
) {
  if (!threshold || threshold <= 0) return 0;
  const raw = env?.AGY_HERDR_SEAM_MIN_TOKENS;
  const shared =
    raw == null || String(raw).trim() === "" ? loadSharedDecisionConfig({ env, homeDir: opts.homeDir }) : null;
  const cfgMin = shared?.seamDecision?.minTokens;
  const effectiveRaw =
    raw != null && String(raw).trim() !== ""
      ? String(raw).trim()
      : cfgMin != null && String(cfgMin).trim() !== ""
        ? String(cfgMin).trim()
        : DEFAULT_SEAM_MIN_TOKENS_STR;
  let parsed;
  if (typeof parseTokenSpecFn === "function") {
    parsed = parseTokenSpecFn(effectiveRaw, baseWindow);
  } else {
    const n = Number(effectiveRaw);
    parsed = Number.isFinite(n) ? n : 250_000;
  }
  if (parsed === null || parsed <= 0) return 0;
  return parsed < threshold ? parsed : 0;
}

export function hasGeminiApiKey(env = process.env, opts = {}) {
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  return shared.hasApiKey;
}

/**
 * Read bounded tail of `transcriptPath` since the latest CHECKPOINT and return
 * up to `maxEntries` redacted recent turns for seam classification.
 */
export function extractRecentSeamTail(transcriptPath, maxEntries = 8) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return "";
  let text = "";
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return "";
    const bytesToRead = Math.min(st.size, TAIL_SCAN_BYTES);
    const start = st.size - bytesToRead;
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(bytesToRead);
    let bytesRead = 0;
    try {
      while (bytesRead < bytesToRead) {
        const n = fs.readSync(fd, buf, bytesRead, bytesToRead - bytesRead, start + bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    } else {
      text = stripBom(text);
    }
  } catch {
    return "";
  }

  let items = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (ev.type === "CHECKPOINT") {
      items = [];
      continue;
    }
    const step = Number.isInteger(ev.step_index) ? ev.step_index : "?";
    if (ev.type === "USER_INPUT") {
      const raw = String(ev.content ?? "");
      const m = USER_REQUEST_RE.exec(raw);
      const body = (m ? m[1] : raw.replace(META_BLOCK_RE, "")).trim();
      if (body && body !== "/compact") {
        items.push(`[user step=${step}] ${redactForDecision(body).replace(/\s+/g, " ").slice(0, 360)}`);
      }
    } else if (ev.type === "PLANNER_RESPONSE") {
      const body = String(ev.response ?? ev.content ?? "").trim();
      if (body) {
        items.push(`[assistant step=${step}] ${redactForDecision(body).replace(/\s+/g, " ").slice(0, 360)}`);
      }
    } else if (ev.type === "GENERIC") {
      const stripped = String(ev.content ?? "")
        .replace(STEP_META_PREFIX_RE, "")
        .trim();
      const status = String(ev.status || "").toUpperCase();
      const isRealCmdErr = stripped && !READ_FILE_OUTPUT_RE.test(stripped) && REAL_CMD_ERROR_RE.test(stripped);
      if (status === "ERROR" || status === "FAILED" || ev.error || isRealCmdErr) {
        const errBody = String(ev.error || stripped)
          .replace(/\s+/g, " ")
          .slice(0, 260);
        items.push(`[tool_error step=${step}] ${redactForDecision(errBody)}`);
      }
    }
  }

  return items.slice(-maxEntries).join("\n");
}

/**
 * Ask `gemini-decision-2` in a single 3-question prefill pass (`clean_seam` noul +
 * `compaction_urgency` score + `active_phase` choice) whether the current idle turn
 * is a clean milestone seam safe to compact now. Always fails open (`approved: false`).
 */
export async function evaluateSeamDecision(transcriptPath, env = process.env, opts = {}) {
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const apiKey = Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : resolveSeamThreshold(env, opts);
  const model =
    String(opts.model || "").trim() ||
    String(env?.AGY_HERDR_DECISION_MODEL || "").trim() ||
    shared.model ||
    DEFAULT_SEAM_MODEL;
  const baseUrl = String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(500, opts.timeoutMs)
    : (shared.timeoutMs ?? DEFAULT_SEAM_TIMEOUT_MS);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  if (!apiKey) return { ok: false, approved: false, status: "no_api_key", threshold };
  if (typeof fetchFn !== "function") return { ok: false, approved: false, status: "no_fetch", threshold };

  const input = extractRecentSeamTail(transcriptPath, 8);
  if (!input) return { ok: false, approved: false, status: "empty_tail", threshold };

  const questions = {
    clean_seam: {
      type: "noul",
      instructions:
        "Is the conversation at a clean milestone seam (e.g., task completed, tests passed, or phase wrapped up) where compacting context now will not disrupt an active debugging or edit loop?",
      criteria: {
        true_description: "A phase/task just finished or verified cleanly; no unresolved immediate failure.",
        false_description: "Mid-edit, mid-debugging, or right after an unresolved tool/command failure.",
      },
    },
    compaction_urgency: {
      type: "score",
      instructions: "Rate how safe and beneficial it is to compact context right now.",
      criteria: [
        "Unsafe: mid-error or active unfinished edit loop; must hold compaction.",
        "Caution: in-progress exploration; better to wait for a cleaner boundary.",
        "Good boundary: step or verification completed cleanly.",
        "Ideal milestone seam: phase wrapped up, verified, or awaiting new user direction.",
      ],
    },
    active_phase: {
      type: "choice",
      instructions: "Identify the current phase of the session tail.",
      criteria: {
        debugging_error: "Actively diagnosing or recovering from a recent command/tool failure.",
        mid_implementation: "Midway through multi-file edits before verification.",
        verified_milestone: "Changes verified cleanly or awaiting next phase/user decision.",
        exploratory_research: "Reading/searching context without an open edit or failure.",
      },
    },
  };

  const allowFallback = opts.allowFallback !== false;
  const candidateModels =
    allowFallback && model === DEFAULT_SEAM_MODEL ? [DEFAULT_SEAM_MODEL, LEGACY_SEAM_MODEL] : [model];
  const startedAt = Date.now();
  const deadlineAt = startedAt + timeoutMs;
  let activeModel = candidateModels[0];
  let response;
  let rawText = "";

  for (let i = 0; i < candidateModels.length; i += 1) {
    activeModel = candidateModels[i];
    const remainingMs = Math.max(300, deadlineAt - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${remainingMs}ms`)), remainingMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      response = await fetchFn(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({ model: activeModel, input, questions }),
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err) {
      return {
        ok: false,
        approved: false,
        status: "fetch_error",
        threshold,
        latencyMs: Date.now() - startedAt,
        error: redactForDecision(err instanceof Error ? err.message : String(err)).slice(0, 160),
      };
    } finally {
      clearTimeout(timer);
    }
    const canFallback =
      !response.ok &&
      (response.status === 404 || response.status === 429) &&
      i + 1 < candidateModels.length &&
      deadlineAt - Date.now() >= 400;
    if (!canFallback) break;
  }
  const latencyMs = Date.now() - startedAt;

  if (!response.ok) {
    return { ok: false, approved: false, status: `http_${response.status}`, model: activeModel, threshold, latencyMs };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, approved: false, status: "invalid_json", threshold, latencyMs };
  }

  if (parsed?.prompt_feedback?.block_reason) {
    return {
      ok: false,
      approved: false,
      status: `blocked_${parsed.prompt_feedback.block_reason}`,
      threshold,
      latencyMs,
    };
  }
  const ans = parsed?.answers?.clean_seam;
  if (!ans || typeof ans.noul !== "number" || !Number.isFinite(ans.noul)) {
    return { ok: false, approved: false, status: "missing_answer", threshold, latencyMs };
  }

  const prob = Number(ans.noul.toFixed(3));
  const confidence =
    typeof ans.confidence === "number" && Number.isFinite(ans.confidence) ? Number(ans.confidence.toFixed(3)) : null;
  const urgAns = parsed?.answers?.compaction_urgency;
  const urgencyScore =
    typeof urgAns?.score === "number" && Number.isFinite(urgAns.score) ? Number(urgAns.score.toFixed(3)) : null;
  const urgencyConfidence =
    typeof urgAns?.confidence === "number" && Number.isFinite(urgAns.confidence)
      ? Number(urgAns.confidence.toFixed(3))
      : null;
  const phaseAns = parsed?.answers?.active_phase;
  const activePhase = typeof phaseAns?.choice === "string" && phaseAns.choice.trim() ? phaseAns.choice.trim() : null;
  const activePhaseProb =
    typeof phaseAns?.confidence === "number" && Number.isFinite(phaseAns.confidence)
      ? Number(phaseAns.confidence.toFixed(3))
      : null;
  const debugVeto = activePhase === "debugging_error" && (activePhaseProb === null || activePhaseProb >= 0.7);
  const approved = prob >= threshold && !debugVeto;
  const inputTokens = Number(parsed?.usage?.total_input_tokens ?? parsed?.usage?.input_tokens ?? 0) || 0;
  return {
    ok: true,
    approved,
    status: approved ? "approved" : debugVeto ? "hold_debugging" : "hold",
    model: activeModel,
    fallbackFrom: activeModel !== model ? model : null,
    prob,
    confidence,
    urgencyScore,
    urgencyConfidence,
    activePhase,
    activePhaseProb,
    threshold,
    latencyMs,
    inputTokens,
  };
}
