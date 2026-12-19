#!/usr/bin/env node
/**
 * Zero-dependency opt-in multimodal inspection gate (`workflow-hygiene`).
 * Enforces the R8 `>150K` multimodal TTFT cliff deterministically (`0ms / $0`)
 * and optionally refines gray-zone small media reads via `gemini-decision-2`
 * (with `404`/`429` cascade to `gemini-decision-1` and spread-aware low-confidence
 * fail-safe delegation to a read-only `research` subagent).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attachStdoutEpipeHandler, loadSharedDecisionConfig } from "./host-compat.mjs";
import { DEFAULT_DECISIONS_URL, DEFAULT_SEAM_MODEL, LEGACY_SEAM_MODEL, redactForDecision } from "./seam-decision.mjs";

export const R8_MULTIMODAL_TOKEN_CLIFF = 150_000;
export const CAUTIOUS_MEDIA_TOKEN_FLOOR = 100_000;
export const BULK_MEDIA_COUNT = 3;
export const LARGE_MEDIA_BYTES = 1_572_864; // 1.5 MiB
export const DEFAULT_MEDIA_GATE_TIMEOUT_MS = 2_500;
export const MEDIA_LOW_CONFIDENCE_FLOOR = 0.72;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif", ".avif"]);

export function isMediaImagePath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  return IMAGE_EXTS.has(path.extname(filePath.trim()).toLowerCase());
}

export function resolveMediaGateEnabled(env = process.env, opts = {}) {
  const raw = String(env?.AGY_MEDIA_GATE_DECISION ?? "")
    .trim()
    .toLowerCase();
  if (raw) {
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
  }
  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  if (typeof shared.mediaGate?.enabled === "boolean") return shared.mediaGate.enabled;
  if (typeof shared.enabled === "boolean") return shared.enabled;
  return false;
}

function resolveMediaFileBytes(item, filePath) {
  if (typeof item === "object" && Number.isFinite(item?.bytes)) {
    return Math.max(0, Math.floor(item.bytes));
  }
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function summarizeMediaFiles(files) {
  const list = Array.isArray(files) ? files : [];
  const media = [];
  let totalBytes = 0;
  for (const item of list) {
    const filePath = typeof item === "string" ? item.trim() : String(item?.path ?? "").trim();
    if (!filePath || !isMediaImagePath(filePath)) continue;
    const bytes = resolveMediaFileBytes(item, filePath);
    totalBytes += bytes;
    media.push({
      name: path.basename(filePath),
      ext: path.extname(filePath).toLowerCase(),
      bytes,
    });
  }
  return { media, totalBytes };
}

const MEDIA_DECISION_QUESTIONS = {
  inspection_route: {
    type: "choice",
    instructions:
      "Choose the safest, most token-efficient inspection route for these image(s) given the active context size and task.",
    criteria: {
      direct_read:
        "Low-context session where inspecting 1-2 small image(s) directly in the main thread is necessary for visual/layout decisions.",
      delegate_research_subagent:
        "Safer to inspect images inside a fresh read-only research subagent returning text-only findings to protect main-thread prompt cache.",
      text_metadata_sufficient:
        "Task only checks filenames, dimensions, paths, or references; visual pixels do not need to be loaded at all.",
    },
  },
  needs_pixels: {
    type: "noul",
    instructions: "Does solving this task genuinely require inspecting pixel contents of the image(s)?",
    criteria: {
      true_description: "Visual layout, UI defect, screenshot text, or chart contents must be inspected.",
      false_description: "File path, metadata, or surrounding source code already answers the question.",
    },
  },
};

function makeMediaResult(action, reason, extra = {}) {
  return { ok: true, action, reason, usedModel: false, ...extra };
}

function evaluateDeterministicMediaRoute(media, totalBytes, contextTokens, cliffTokens) {
  if (media.length === 0) {
    return makeMediaResult("skip_non_media", "no_image_files", { mediaCount: 0, totalBytes: 0 });
  }
  if (contextTokens >= cliffTokens) {
    return makeMediaResult("delegate_subagent", "high_context_ttft_cliff", {
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    });
  }
  if (media.length >= BULK_MEDIA_COUNT || totalBytes >= LARGE_MEDIA_BYTES) {
    return makeMediaResult("delegate_subagent", "bulk_or_large_media", {
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    });
  }
  return null;
}

function buildMediaDecisionInput(media, totalBytes, contextTokens, cliffTokens, task) {
  const taskSummary = redactForDecision(String(task || ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);
  return [
    `Active session context tokens: ${contextTokens} (R8 multimodal TTFT cliff: ${cliffTokens}).`,
    `Candidate image files (${media.length}, ${totalBytes} bytes total):`,
    ...media.map((m) => `- ${m.name} (${m.ext}, ${m.bytes} bytes)`),
    `User/agent task: ${taskSummary || "(unspecified)"}`,
  ].join("\n");
}

function shouldCascadeMediaModel(response, idx, totalCandidates, deadlineAt) {
  if (response.ok) return false;
  if (response.status !== 404 && response.status !== 429) return false;
  return idx + 1 < totalCandidates && deadlineAt - Date.now() >= 400;
}

async function fetchMediaDecisionWithCascade(fetchFn, baseUrl, apiKey, candidateModels, input, timeoutMs) {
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
        body: JSON.stringify({ model: activeModel, input, questions: MEDIA_DECISION_QUESTIONS }),
        signal: controller.signal,
      });
      if (!response) throw new Error("empty fetch response");
      rawText = await response.text();
    } catch {
      return { ok: false, reason: "fetch_error", model: activeModel, latencyMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
    }
    if (!shouldCascadeMediaModel(response, i, candidateModels.length, deadlineAt)) break;
  }

  const latencyMs = Date.now() - startedAt;
  if (!response?.ok) {
    return { ok: false, reason: `http_${response?.status ?? "error"}`, model: activeModel, latencyMs };
  }
  return { ok: true, rawText, model: activeModel, latencyMs };
}

function roundMetric(val) {
  return typeof val === "number" && Number.isFinite(val) ? Number(val.toFixed(3)) : null;
}

function resolveModelAction(choice, routeConf, pPixels) {
  const highConfidence = routeConf !== null && routeConf >= MEDIA_LOW_CONFIDENCE_FLOOR;
  if (choice === "text_metadata_sufficient" && highConfidence && (pPixels === null || pPixels <= 0.35)) {
    return { action: "text_metadata_sufficient", reason: "decision_model" };
  }
  if (choice === "direct_read") {
    return highConfidence
      ? { action: "direct_read", reason: "decision_model" }
      : { action: "delegate_subagent", reason: "low_confidence_delegate" };
  }
  if (choice === "delegate_research_subagent") {
    return { action: "delegate_subagent", reason: "decision_model" };
  }
  return { action: "delegate_subagent", reason: "ambiguous_choice_delegate" };
}

function interpretMediaDecision(rawText, defaultAction, meta) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return makeMediaResult(defaultAction, "invalid_json", meta);
  }

  const routeAns = parsed?.answers?.inspection_route;
  const pixelAns = parsed?.answers?.needs_pixels;
  const choice = typeof routeAns?.choice === "string" ? routeAns.choice.trim() : "";
  const routeConf = roundMetric(routeAns?.confidence);
  const pPixels = roundMetric(pixelAns?.noul);
  const resolved = resolveModelAction(choice, routeConf, pPixels);

  return {
    ok: true,
    action: resolved.action,
    reason: resolved.reason,
    usedModel: true,
    model: meta.model,
    fallbackFrom: meta.fallbackFrom,
    choice: choice || null,
    confidence: routeConf,
    pPixels,
    mediaCount: meta.mediaCount,
    totalBytes: meta.totalBytes,
    contextTokens: meta.contextTokens,
    latencyMs: meta.latencyMs,
  };
}

/**
 * Decide whether image files should be read directly into the active thread
 * (`direct_read`), delegated to a read-only `research` subagent (`delegate_subagent`),
 * handled via metadata/text (`text_metadata_sufficient`), or skipped (`skip_non_media`).
 */
export async function evaluateMediaGate(opts = {}) {
  const env = opts.env ?? process.env;
  const contextTokens = Number.isFinite(opts.contextTokens) ? Math.max(0, Math.floor(opts.contextTokens)) : 0;
  const cliffTokens = Number.isFinite(opts.cliffTokens)
    ? Math.max(10_000, Math.floor(opts.cliffTokens))
    : R8_MULTIMODAL_TOKEN_CLIFF;
  const { media, totalBytes } = summarizeMediaFiles(opts.files);

  const deterministic = evaluateDeterministicMediaRoute(media, totalBytes, contextTokens, cliffTokens);
  if (deterministic) return deterministic;

  const baseMeta = { mediaCount: media.length, totalBytes, contextTokens };
  const defaultAction = contextTokens >= CAUTIOUS_MEDIA_TOKEN_FLOOR ? "delegate_subagent" : "direct_read";
  const enabled = typeof opts.enabled === "boolean" ? opts.enabled : resolveMediaGateEnabled(env, opts);
  if (!enabled) return makeMediaResult(defaultAction, "decision_disabled", baseMeta);

  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const apiKey = Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (!apiKey || typeof fetchFn !== "function") {
    return makeMediaResult(defaultAction, !apiKey ? "no_api_key" : "no_fetch", baseMeta);
  }

  const model = String(opts.model || shared.model || DEFAULT_SEAM_MODEL).trim() || DEFAULT_SEAM_MODEL;
  const baseUrl = String(opts.baseUrl || DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(400, Math.floor(opts.timeoutMs))
    : Math.min(shared.timeoutMs ?? DEFAULT_MEDIA_GATE_TIMEOUT_MS, 5_000);
  const input = buildMediaDecisionInput(media, totalBytes, contextTokens, cliffTokens, opts.task);
  const allowFallback = opts.allowFallback !== false;
  const candidateModels =
    allowFallback && model === DEFAULT_SEAM_MODEL ? [DEFAULT_SEAM_MODEL, LEGACY_SEAM_MODEL] : [model];

  const fetched = await fetchMediaDecisionWithCascade(fetchFn, baseUrl, apiKey, candidateModels, input, timeoutMs);
  if (!fetched.ok) {
    return makeMediaResult(defaultAction, fetched.reason, {
      ...baseMeta,
      model: fetched.model,
      latencyMs: fetched.latencyMs,
    });
  }

  return interpretMediaDecision(fetched.rawText, defaultAction, {
    ...baseMeta,
    model: fetched.model,
    fallbackFrom: fetched.model !== model ? model : null,
    latencyMs: fetched.latencyMs,
  });
}

function readNextArgValue(argv, index, flag) {
  if (index + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
  return argv[index + 1];
}

function parseTokenCount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error("Invalid --tokens value");
  return Math.floor(n);
}

export function parseMediaGateArgs(argv) {
  const opts = { contextTokens: 0, files: [], task: "", json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      opts.help = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--tokens") {
      opts.contextTokens = parseTokenCount(readNextArgValue(argv, i++, "--tokens"));
    } else if (a === "--files") {
      const raw = readNextArgValue(argv, i++, "--files");
      opts.files.push(
        ...raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--task") {
      opts.task = readNextArgValue(argv, i++, "--task");
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  let opts;
  try {
    opts = parseMediaGateArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(
      `Usage: node media-gate.mjs --tokens <N> --files <a.png,b.png> [--task "<summary>"] [--json]\n` +
        `Evaluates R8 multimodal inspection routing (direct_read vs delegate_subagent vs text_metadata_sufficient).\n`,
    );
    return 0;
  }
  const res = await evaluateMediaGate({
    contextTokens: opts.contextTokens,
    files: opts.files,
    task: opts.task,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`action=${res.action} reason=${res.reason} media=${res.mediaCount} bytes=${res.totalBytes}\n`);
  }
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
