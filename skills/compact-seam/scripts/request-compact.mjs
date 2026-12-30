#!/usr/bin/env node
/**
 * Schedule a deferred native `/compact` (or `/compact <continue>`) at the end of
 * the current Antigravity turn inside Herdr.
 */

import fs from "node:fs";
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

export function runRequestCompact(argv, env = process.env) {
  let continueMsg = "";
  let reason = "milestone";
  let cancel = false;
  let useInstructions = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return {
        code: 0,
        stdout:
          "Usage: node request-compact.mjs [--continue <msg>] [--instructions] [--reason <label>] [--cancel]\n" +
          "Schedules or cancels a deferred native /compact inside a Herdr-managed pane.\n",
      };
    }
    if (arg === "--continue") {
      if (i + 1 >= argv.length) return { code: 2, stderr: "error: missing value for --continue\n" };
      continueMsg = argv[++i];
    } else if (arg === "--instructions") {
      useInstructions = true;
    } else if (arg === "--reason") {
      if (i + 1 >= argv.length) return { code: 2, stderr: "error: missing value for --reason\n" };
      reason = argv[++i];
    } else if (arg === "--cancel") {
      cancel = true;
    } else {
      return { code: 2, stderr: `error: unknown argument: ${arg}\n` };
    }
  }

  const convId = resolveConversationId(env);
  if (!convId) {
    return {
      code: 1,
      stderr: "error: conversation ID not found (set ANTIGRAVITY_CONVERSATION_ID or ANTIGRAVITY_SOURCE_METADATA)\n",
    };
  }

  const safeConvId = sanitizeConvId(convId);
  if (!safeConvId) {
    return {
      code: 1,
      stderr: "error: invalid conversation ID\n",
    };
  }
  const { requestDir } = resolveDataDirs(env);
  const reqPath = path.join(requestDir, `${safeConvId}.json`);

  if (cancel) {
    const removed = fs.existsSync(reqPath);
    fs.rmSync(reqPath, { force: true });
    return {
      code: 0,
      stdout: `${JSON.stringify({ status: removed ? "cancelled" : "none", conversation_id: convId })}\n`,
    };
  }

  const target = resolveCompactTarget(env);
  if (!target) {
    return {
      code: 1,
      stderr:
        "error: not running inside a Herdr or herdr-core terminal (HERDR_ENV=1 + HERDR_PANE_ID or HC_TERMINAL_ID required)\n",
    };
  }

  const command = buildCompactCmd(useInstructions, continueMsg);
  const payload = {
    conversation_id: convId,
    pane_id: target.targetId,
    backend: target.backend,
    command,
    reason,
    requested_at: Date.now() / 1000,
  };

  writeFileAtomic(reqPath, `${JSON.stringify(payload, null, 2)}\n`);
  return {
    code: 0,
    stdout: `${JSON.stringify({ status: "scheduled", ...payload })}\n`,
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
