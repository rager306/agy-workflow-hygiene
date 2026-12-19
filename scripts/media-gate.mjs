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

function summarizeMediaFiles(files) {
  const list = Array.isArray(files) ? files : [];
  const media = [];
  let totalBytes = 0;
  for (const item of list) {
    const filePath = typeof item === "string" ? item.trim() : String(item?.path ?? "").trim();
    if (!filePath || !isMediaImagePath(filePath)) continue;
    let bytes = typeof item === "object" && Number.isFinite(item?.bytes) ? Math.max(0, Math.floor(item.bytes)) : null;
    if (bytes === null) {
      try {
        const st = fs.statSync(filePath);
        bytes = st.isFile() ? st.size : 0;
      } catch {
        bytes = 0;
      }
    }
    totalBytes += bytes;
    media.push({
      name: path.basename(filePath),
      ext: path.extname(filePath).toLowerCase(),
      bytes,
    });
  }
  return { media, totalBytes };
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

  if (media.length === 0) {
    return {
      ok: true,
      action: "skip_non_media",
      reason: "no_image_files",
      usedModel: false,
      mediaCount: 0,
      totalBytes: 0,
    };
  }
  if (contextTokens >= cliffTokens) {
    return {
      ok: true,
      action: "delegate_subagent",
      reason: "high_context_ttft_cliff",
      usedModel: false,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    };
  }
  if (media.length >= BULK_MEDIA_COUNT || totalBytes >= LARGE_MEDIA_BYTES) {
    return {
      ok: true,
      action: "delegate_subagent",
      reason: "bulk_or_large_media",
      usedModel: false,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    };
  }

  const defaultAction = contextTokens >= CAUTIOUS_MEDIA_TOKEN_FLOOR ? "delegate_subagent" : "direct_read";
  const enabled = typeof opts.enabled === "boolean" ? opts.enabled : resolveMediaGateEnabled(env, opts);
  if (!enabled) {
    return {
      ok: true,
      action: defaultAction,
      reason: "decision_disabled",
      usedModel: false,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    };
  }

  const shared = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const apiKey = Object.hasOwn(opts, "apiKey") ? String(opts.apiKey ?? "").trim() : shared.apiKey;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  if (!apiKey || typeof fetchFn !== "function") {
    return {
      ok: true,
      action: defaultAction,
      reason: !apiKey ? "no_api_key" : "no_fetch",
      usedModel: false,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
    };
  }

  const model = String(opts.model || shared.model || DEFAULT_SEAM_MODEL).trim() || DEFAULT_SEAM_MODEL;
  const baseUrl = String(opts.baseUrl || DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(400, Math.floor(opts.timeoutMs))
    : Math.min(shared.timeoutMs ?? DEFAULT_MEDIA_GATE_TIMEOUT_MS, 5_000);
  const taskSummary = redactForDecision(String(opts.task || ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);

  const input = [
    `Active session context tokens: ${contextTokens} (R8 multimodal TTFT cliff: ${cliffTokens}).`,
    `Candidate image files (${media.length}, ${totalBytes} bytes total):`,
    ...media.map((m) => `- ${m.name} (${m.ext}, ${m.bytes} bytes)`),
    `User/agent task: ${taskSummary || "(unspecified)"}`,
  ].join("\n");

  const questions = {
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
      if (!response) throw new Error("empty fetch response");
      rawText = await response.text();
    } catch {
      return {
        ok: true,
        action: defaultAction,
        reason: "fetch_error",
        usedModel: false,
        model: activeModel,
        mediaCount: media.length,
        totalBytes,
        contextTokens,
        latencyMs: Date.now() - startedAt,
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
  if (!response?.ok) {
    return {
      ok: true,
      action: defaultAction,
      reason: `http_${response?.status ?? "error"}`,
      usedModel: false,
      model: activeModel,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
      latencyMs,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: true,
      action: defaultAction,
      reason: "invalid_json",
      usedModel: false,
      model: activeModel,
      mediaCount: media.length,
      totalBytes,
      contextTokens,
      latencyMs,
    };
  }

  const routeAns = parsed?.answers?.inspection_route;
  const pixelAns = parsed?.answers?.needs_pixels;
  const choice = typeof routeAns?.choice === "string" ? routeAns.choice.trim() : "";
  const routeConf =
    typeof routeAns?.confidence === "number" && Number.isFinite(routeAns.confidence)
      ? Number(routeAns.confidence.toFixed(3))
      : null;
  const pPixels =
    typeof pixelAns?.noul === "number" && Number.isFinite(pixelAns.noul) ? Number(pixelAns.noul.toFixed(3)) : null;

  let action = defaultAction;
  let reason = "decision_model";
  if (
    choice === "text_metadata_sufficient" &&
    (pPixels === null || pPixels <= 0.35) &&
    routeConf !== null &&
    routeConf >= MEDIA_LOW_CONFIDENCE_FLOOR
  ) {
    action = "text_metadata_sufficient";
  } else if (choice === "direct_read") {
    if (routeConf !== null && routeConf >= MEDIA_LOW_CONFIDENCE_FLOOR) {
      action = "direct_read";
    } else {
      action = "delegate_subagent";
      reason = "low_confidence_delegate";
    }
  } else if (choice === "delegate_research_subagent") {
    action = "delegate_subagent";
  } else {
    action = "delegate_subagent";
    reason = "ambiguous_choice_delegate";
  }

  return {
    ok: true,
    action,
    reason,
    usedModel: true,
    model: activeModel,
    fallbackFrom: activeModel !== model ? model : null,
    choice: choice || null,
    confidence: routeConf,
    pPixels,
    mediaCount: media.length,
    totalBytes,
    contextTokens,
    latencyMs,
  };
}

export function parseMediaGateArgs(argv) {
  const opts = { contextTokens: 0, files: [], task: "", json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--tokens") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --tokens");
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error("Invalid --tokens value");
      opts.contextTokens = Math.floor(n);
    } else if (a === "--files") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --files");
      opts.files.push(
        ...argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--task") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --task");
      opts.task = argv[++i];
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
