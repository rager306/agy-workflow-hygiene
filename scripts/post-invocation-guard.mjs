#!/usr/bin/env node
/**
 * Cross-platform Antigravity `PostInvocation` safety & bounded-autonomy guard:
 *   1. Loop Circuit Breaker (always on unless `AGY_LOOP_GUARD=0|off`):
 *      - Scans a bounded tail of `transcriptPath` since the last USER_INPUT/CHECKPOINT.
 *      - Detects consecutive identical single-tool call signatures (or failing calls).
 *      - At >= nudgeThreshold (default 5): injects ONE recovery directive per episode.
 *      - At >= terminateThreshold (default 8): emits `terminationBehavior: "terminate"`
 *        to halt runaway quota/file-clobber loops cleanly.
 *   2. Opt-in Bounded Post-Write Verification Gate (`AGY_VERIFY_GATE=1` or `.agy-verify-gate`):
 *      - Root conversations only (skips subagents).
 *      - If source files were edited since the last USER_INPUT and the model stops
 *        (no pending tool calls) without running any test/lint/build command after
 *        the last source edit, emits `terminationBehavior: "force_continue"` AT MOST ONCE
 *        per edit epoch.
 *
 * Strictly state-signature gated so normal turns emit `{}` with zero prompt-cache impact.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EDIT_TOOLS,
  installHookWatchdog,
  isSubagentPayload,
  isSubagentTranscript,
  isWslUncPath,
  parseTranscriptToolArgs,
  readBoundedStdinAsync,
  readJsonFileSafe,
  readPluginVersion,
  resolveDataDirs,
  resolveSharedSessionId,
  sanitizeConvId,
  stripBom,
  VERIFY_CMD_RE,
  writeFileAtomic,
} from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const DEFAULT_NUDGE_THRESHOLD = 5;
export const DEFAULT_TERMINATE_THRESHOLD = 8;
export const GUARD_TAIL_BYTES = 128 * 1024;

const SOURCE_CODE_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".ps1",
  ".sql",
]);

function parsePositiveInt(raw, fallback, min = 2) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function isDisabledEnv(val) {
  const s = String(val ?? "")
    .trim()
    .toLowerCase();
  return s === "0" || s === "off" || s === "false" || s === "disabled";
}

function isEnabledEnv(val) {
  const s = String(val ?? "")
    .trim()
    .toLowerCase();
  return s === "1" || s === "on" || s === "true" || s === "yes";
}

function readTailEvents(transcriptPath, maxBytes = GUARD_TAIL_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return [];
    const readSize = Math.min(st.size, maxBytes);
    const start = st.size - readSize;
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(readSize);
    let bytesRead = 0;
    try {
      while (bytesRead < readSize) {
        const n = fs.readSync(fd, buf, bytesRead, readSize - bytesRead, start + bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } finally {
      fs.closeSync(fd);
    }

    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    } else {
      text = stripBom(text);
    }

    const events = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") events.push(parsed);
      } catch {
        // skip partial/malformed line
      }
    }
    return events;
  } catch {
    return [];
  }
}

function toolCallSignature(tc) {
  const name = String(tc?.name || "").trim();
  if (!name) return "";
  const args = parseTranscriptToolArgs(tc);
  const keyObj = {};
  for (const k of Object.keys(args).sort()) {
    keyObj[k] = args[k];
  }
  const digest = crypto.createHash("sha256").update(JSON.stringify(keyObj), "utf8").digest("hex").slice(0, 12);
  return `${name}:${digest}`;
}

function isSourceEditCall(tc) {
  const name = String(tc?.name || "");
  if (!EDIT_TOOLS.has(name)) return false;
  const args = parseTranscriptToolArgs(tc);
  const target = String(args?.Path || args?.TargetFile || args?.path || "").trim();
  if (!target) return false;
  const ext = path.extname(target).toLowerCase();
  return SOURCE_CODE_EXTS.has(ext);
}

function isVerifyCommandCall(tc) {
  if (String(tc?.name || "") !== "run_command") return false;
  const args = parseTranscriptToolArgs(tc);
  const cmd = String(args?.CommandLine || args?.command || "").trim();
  return Boolean(cmd && VERIFY_CMD_RE.test(cmd));
}

/**
 * Analyze the active turn window (since the latest USER_INPUT / CHECKPOINT) for:
 *   - trailing identical planner tool-call repeat streak
 *   - whether source files were edited without a subsequent verification command
 *   - whether the latest planner response has no pending tool calls (stopping)
 */
export function analyzeRecentTrajectory(events) {
  let startIdx = 0;
  let lastBoundaryStep = -1;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type === "USER_INPUT" || ev?.type === "CHECKPOINT") {
      startIdx = i + 1;
      lastBoundaryStep = typeof ev.step_index === "number" ? ev.step_index : i;
    }
  }

  const plannerSignatures = [];
  let lastSourceEditStep = -1;
  let lastVerifyStep = -1;
  let lastPlannerHasToolCalls = true;
  let lastPlannerStep = -1;

  for (let i = startIdx; i < events.length; i += 1) {
    const ev = events[i];
    if (ev?.type !== "PLANNER_RESPONSE") continue;
    const stepIdx = typeof ev.step_index === "number" ? ev.step_index : i;
    lastPlannerStep = stepIdx;
    const calls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
    lastPlannerHasToolCalls = calls.length > 0;

    if (calls.length > 0) {
      const sigs = calls.map(toolCallSignature).filter(Boolean);
      const turnSig = sigs.length > 0 ? sigs.join("|") : "";
      if (turnSig) {
        plannerSignatures.push({
          stepIdx,
          sig: turnSig,
          label: calls.map((c) => String(c?.name || "?")).join("+"),
        });
      }
      for (const tc of calls) {
        if (isSourceEditCall(tc)) lastSourceEditStep = stepIdx;
        if (isVerifyCommandCall(tc)) lastVerifyStep = stepIdx;
      }
    } else {
      plannerSignatures.length = 0;
    }
  }

  let repeatCount = 0;
  let repeatSig = "";
  let repeatLabel = "";
  let streakStartStep = -1;
  if (plannerSignatures.length > 0) {
    const last = plannerSignatures[plannerSignatures.length - 1];
    repeatSig = last.sig;
    repeatLabel = last.label;
    streakStartStep = last.stepIdx;
    for (let i = plannerSignatures.length - 1; i >= 0; i -= 1) {
      if (plannerSignatures[i].sig === repeatSig) {
        repeatCount += 1;
        streakStartStep = plannerSignatures[i].stepIdx;
      } else {
        break;
      }
    }
  }

  let cycle2Count = 0;
  let cycle2Sig = "";
  let cycle2Label = "";
  let cycle2StartStep = -1;
  if (plannerSignatures.length >= 4) {
    const b = plannerSignatures[plannerSignatures.length - 1];
    const a = plannerSignatures[plannerSignatures.length - 2];
    if (a.sig && b.sig && a.sig !== b.sig) {
      let altLen = 0;
      let startIdx = plannerSignatures.length - 1;
      for (let i = plannerSignatures.length - 1; i >= 0; i -= 1) {
        const expectedSig = (plannerSignatures.length - 1 - i) % 2 === 0 ? b.sig : a.sig;
        if (plannerSignatures[i].sig === expectedSig) {
          altLen += 1;
          startIdx = i;
        } else {
          break;
        }
      }
      cycle2Count = Math.floor(altLen / 2);
      if (cycle2Count >= 2) {
        cycle2StartStep = plannerSignatures[startIdx].stepIdx;
        cycle2Sig = a.sig < b.sig ? `${a.sig}<->${b.sig}` : `${b.sig}<->${a.sig}`;
        const first = plannerSignatures[startIdx];
        const second = plannerSignatures[startIdx + 1];
        cycle2Label = `${first.label} <-> ${second.label}`;
      } else {
        cycle2Count = 0;
        cycle2StartStep = -1;
      }
    }
  }

  return {
    lastBoundaryStep,
    lastPlannerStep,
    lastPlannerHasToolCalls,
    repeatCount,
    repeatSig,
    repeatLabel,
    streakStartStep,
    cycle2Count,
    cycle2Sig,
    cycle2Label,
    cycle2StartStep,
    lastSourceEditStep,
    lastVerifyStep,
    unverifiedSourceEdit: lastSourceEditStep >= 0 && lastSourceEditStep > lastVerifyStep,
  };
}

function isVerifyGateEnabled(payload, env) {
  if (isDisabledEnv(env.AGY_VERIFY_GATE)) return false;
  if (isEnabledEnv(env.AGY_VERIFY_GATE)) return true;
  const workspaces = [
    ...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []),
    ...(typeof payload?.cwd === "string" ? [payload.cwd] : []),
  ];
  for (const ws of workspaces) {
    if (typeof ws !== "string" || !ws.trim() || isWslUncPath(ws.trim())) continue;
    try {
      if (fs.existsSync(path.join(ws.trim(), ".agy-verify-gate"))) return true;
    } catch {
      // ignore unreadable probe
    }
  }
  return false;
}

function loadGuardState(stateDir, convId) {
  const safe = sanitizeConvId(convId);
  if (!safe) return {};
  const parsed = readJsonFileSafe(path.join(stateDir, `${safe}.guard.json`));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function saveGuardState(stateDir, convId, state) {
  const safe = sanitizeConvId(convId);
  if (!safe) return;
  try {
    writeFileAtomic(path.join(stateDir, `${safe}.guard.json`), `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // fail open
  }
}

export function handlePostInvocation(payload, env = process.env) {
  const convId = String(payload?.conversationId || resolveSharedSessionId(payload) || "").trim();
  const tpath = String(payload?.transcriptPath || "").trim();
  if (!convId || !tpath) return {};

  const events = readTailEvents(tpath);
  if (events.length === 0) return {};
  const traj = analyzeRecentTrajectory(events);

  const { stateDir } = resolveDataDirs(env);
  const state = loadGuardState(stateDir, convId);
  let stateDirty = false;

  // 1. Loop Circuit Breaker (runs for root and subagents alike to stop runaway loops)
  if (!isDisabledEnv(env.AGY_LOOP_GUARD)) {
    const nudgeAt = parsePositiveInt(env.AGY_LOOP_NUDGE_THRESHOLD, DEFAULT_NUDGE_THRESHOLD, 2);
    const terminateAt = Math.max(
      nudgeAt + 1,
      parsePositiveInt(env.AGY_LOOP_TERMINATE_THRESHOLD, DEFAULT_TERMINATE_THRESHOLD, 3),
    );

    if (traj.repeatCount > 0 && traj.repeatSig) {
      const episodeKey = `${traj.streakStartStep}:${traj.repeatSig}`;

      if (traj.repeatCount >= terminateAt && state.last_terminated_episode !== episodeKey) {
        state.last_terminated_episode = episodeKey;
        state.last_nudged_episode = episodeKey;
        saveGuardState(stateDir, convId, state);
        const sysMsg =
          `[Loop Circuit Breaker] Stopped execution after ${traj.repeatCount} identical consecutive ` +
          `\`${traj.repeatLabel}\` tool calls (workflow-hygiene@${PLUGIN_VERSION}). Inspect the root cause before retrying.`;
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: sysMsg,
              },
            },
          ],
          terminationBehavior: "terminate",
        };
      }

      if (traj.repeatCount >= nudgeAt && state.last_nudged_episode !== episodeKey) {
        state.last_nudged_episode = episodeKey;
        saveGuardState(stateDir, convId, state);
        const sysMsg =
          `[Loop Circuit Breaker] Detected ${traj.repeatCount} identical consecutive \`${traj.repeatLabel}\` calls. ` +
          `Stop repeating the same call; re-read the target file or error output and switch strategy (auto-terminates at ${terminateAt}).`;
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: sysMsg,
              },
            },
          ],
        };
      }
    }

    const cycleNudgeAt = Math.max(3, Math.ceil(nudgeAt / 2));
    const cycleTerminateAt = Math.max(cycleNudgeAt + 1, Math.ceil(terminateAt / 2));
    if (traj.cycle2Count >= cycleNudgeAt && traj.cycle2Sig) {
      const cycleKey = `cycle2:${traj.cycle2StartStep}:${traj.cycle2Sig}`;

      if (traj.cycle2Count >= cycleTerminateAt && state.last_terminated_episode !== cycleKey) {
        state.last_terminated_episode = cycleKey;
        state.last_nudged_episode = cycleKey;
        saveGuardState(stateDir, convId, state);
        const sysMsg =
          `[Loop Circuit Breaker] Stopped execution after ${traj.cycle2Count} identical alternating ` +
          `\`${traj.cycle2Label}\` cycles (workflow-hygiene@${PLUGIN_VERSION}). Inspect the root cause before retrying.`;
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: sysMsg,
              },
            },
          ],
          terminationBehavior: "terminate",
        };
      }

      if (state.last_nudged_episode !== cycleKey) {
        state.last_nudged_episode = cycleKey;
        saveGuardState(stateDir, convId, state);
        const sysMsg =
          `[Loop Circuit Breaker] Detected ${traj.cycle2Count} identical alternating \`${traj.cycle2Label}\` cycles. ` +
          `Stop ping-ponging between the same two calls; diagnose all reported errors and switch strategy (auto-terminates at ${cycleTerminateAt} cycles).`;
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: sysMsg,
              },
            },
          ],
        };
      }
    }
  }

  // 2. Opt-in Bounded Post-Write Verification Gate (root sessions only, max 1 nudge per edit epoch)
  if (
    !isSubagentPayload(payload) &&
    !isSubagentTranscript(tpath) &&
    !traj.lastPlannerHasToolCalls &&
    traj.unverifiedSourceEdit &&
    isVerifyGateEnabled(payload, env)
  ) {
    const editEpochKey = String(traj.lastSourceEditStep);
    if (state.last_verify_nudge_epoch !== editEpochKey) {
      state.last_verify_nudge_epoch = editEpochKey;
      stateDirty = true;
      saveGuardState(stateDir, convId, state);
      const sysMsg =
        "[Verification Gate] Source files were edited without a subsequent test, lint, or typecheck run. " +
        "Run the relevant project check before concluding, or explain explicitly why verification cannot run here.";
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: sysMsg,
            },
          },
        ],
        terminationBehavior: "force_continue",
      };
    }
  }

  if (stateDirty) saveGuardState(stateDir, convId, state);
  return {};
}

export async function runCli() {
  const stopWatchdog = installHookWatchdog(4_500);
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    const out = handlePostInvocation(payload && typeof payload === "object" ? payload : {}, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch {
    process.stdout.write("{}\n");
    return 0;
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
