#!/usr/bin/env node
/**
 * Schedule a deferred native `/compact` (or `/compact <continue>`) at the end of
 * the current Antigravity turn inside Herdr.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_COMPACT_INSTRUCTIONS } from "../../../scripts/herdr-compact-hook.mjs";
import {
  attachStdoutEpipeHandler,
  resolveConversationId,
  resolveDataDirs,
  sanitizeConvId,
  writeFileAtomic,
} from "../../../scripts/host-compat.mjs";

function resolveCompactTarget(env) {
  const herdrPane = String(env.HERDR_PANE_ID || "").trim();
  if (env.HERDR_ENV === "1" && herdrPane) return { targetId: herdrPane, backend: "herdr" };
  const hcId = String(env.HC_TERMINAL_ID || "").trim();
  if (hcId) return { targetId: hcId, backend: "hc" };
  return null;
}

function buildCompactCmd(useInstructions, continueMsg) {
  const cont = continueMsg.replace(/\r?\n+/g, " ").trim();
  const parts = [];
  if (useInstructions) parts.push(DEFAULT_COMPACT_INSTRUCTIONS);
  if (cont) parts.push(cont);
  return parts.length > 0 ? `/compact ${parts.join(" ")}` : "/compact";
}

function parseRequestArgs(argv) {
  const opts = { continueMsg: "", reason: "milestone", cancel: false, useInstructions: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (arg === "--instructions") {
      opts.useInstructions = true;
    } else if (arg === "--cancel") {
      opts.cancel = true;
    } else if (arg === "--continue" || arg === "--reason") {
      if (i + 1 >= argv.length) return { error: `error: missing value for ${arg}\n` };
      if (arg === "--continue") opts.continueMsg = argv[++i];
      else opts.reason = argv[++i];
    } else {
      return { error: `error: unknown argument: ${arg}\n` };
    }
  }
  return opts;
}

const FALLBACK_HERDR_DEPRECATION_MESSAGE =
  "Deprecation warning: legacy herdr 0.9.5 (HERDR_ENV/HERDR_PANE_ID) is deprecated and will be removed in the next major release. Migrate to herdr-core (HC_TERMINAL_ID / cli-hc), or pin workflow-hygiene 2.26.x and agy-agent-mail 1.10.x to keep legacy TUI support.";

let fallbackDeprecationWarned = false;

function collectLegacyDeprecationStderr(backend) {
  if (backend !== "herdr") return undefined;
  try {
    const req = createRequire(import.meta.url);
    const { emitHerdrDeprecationWarning } = req("../../../scripts/herdr-legacy-adapter.mjs");
    const warning = emitHerdrDeprecationWarning({ writeStderr: false });
    return warning ? `${warning}\n` : undefined;
  } catch {
    if (fallbackDeprecationWarned) return undefined;
    fallbackDeprecationWarned = true;
    return `${FALLBACK_HERDR_DEPRECATION_MESSAGE}\n`;
  }
}

function cancelCompactRequest(reqPath, convId) {
  const removed = fs.existsSync(reqPath);
  fs.rmSync(reqPath, { force: true });
  return {
    code: 0,
    stdout: `${JSON.stringify({ status: removed ? "cancelled" : "none", conversation_id: convId })}\n`,
  };
}

export function runRequestCompact(argv, env = process.env) {
  const parsed = parseRequestArgs(argv);
  if (parsed.error) return { code: 2, stderr: parsed.error };
  if (parsed.help) {
    return {
      code: 0,
      stdout:
        "Usage: node request-compact.mjs [--continue <msg>] [--instructions] [--reason <label>] [--cancel]\n" +
        "Schedules or cancels a deferred native /compact inside a managed herdr-core or legacy Herdr terminal.\n",
    };
  }

  const convId = resolveConversationId(env);
  if (!convId) {
    return {
      code: 1,
      stderr: "error: conversation ID not found (set ANTIGRAVITY_CONVERSATION_ID or ANTIGRAVITY_SOURCE_METADATA)\n",
    };
  }

  const safeConvId = sanitizeConvId(convId);
  if (!safeConvId) return { code: 1, stderr: "error: invalid conversation ID\n" };

  const { requestDir } = resolveDataDirs(env);
  const reqPath = path.join(requestDir, `${safeConvId}.json`);
  if (parsed.cancel) return cancelCompactRequest(reqPath, convId);

  const target = resolveCompactTarget(env);
  if (!target) {
    return {
      code: 1,
      stderr:
        "error: not running inside a herdr-core or legacy Herdr terminal (HC_TERMINAL_ID or HERDR_ENV=1 + HERDR_PANE_ID required)\n",
    };
  }

  const payload = {
    conversation_id: convId,
    pane_id: target.targetId,
    backend: target.backend,
    command: buildCompactCmd(parsed.useInstructions, parsed.continueMsg),
    reason: parsed.reason,
    requested_at: Date.now() / 1000,
  };
  writeFileAtomic(reqPath, `${JSON.stringify(payload, null, 2)}\n`);
  const stderr = collectLegacyDeprecationStderr(target.backend);
  return {
    code: 0,
    stdout: `${JSON.stringify({ status: "scheduled", ...payload })}\n`,
    ...(stderr ? { stderr } : {}),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  attachStdoutEpipeHandler();
  const res = runRequestCompact(process.argv.slice(2), process.env);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.code;
}
