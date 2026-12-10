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

  if (env.HERDR_ENV !== "1" || !env.HERDR_PANE_ID) {
    return {
      code: 1,
      stderr: "error: not running inside a Herdr-managed pane (HERDR_ENV=1 and HERDR_PANE_ID required)\n",
    };
  }

  const cont = continueMsg.replace(/\r?\n+/g, " ").trim();
  const suffixParts = [];
  if (useInstructions) suffixParts.push(DEFAULT_COMPACT_INSTRUCTIONS);
  if (cont) suffixParts.push(cont);
  const command = suffixParts.length > 0 ? `/compact ${suffixParts.join(" ")}` : "/compact";
  const payload = {
    conversation_id: convId,
    pane_id: env.HERDR_PANE_ID,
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
