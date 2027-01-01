/**
 * Stage 1 lazy-loaded legacy `herdr` 0.9.5 TUI dispatch adapter.
 *
 * Isolates all legacy `herdr` CLI calls behind one module loaded only when
 * `HERDR_ENV=1` + `HERDR_PANE_ID` or `--backend herdr` is explicitly selected,
 * emitting one bounded deprecation warning per process.
 */

import { spawnSync } from "node:child_process";
import { logLine } from "./herdr-metrics.mjs";
import { stripBom } from "./host-compat.mjs";

const DISPATCH_WAIT_TIMEOUT_MS = 15_000;
const DISPATCH_WAIT_PROC_MS = 20_000;
const DISPATCH_READ_LINES = 30;
const IDLE_STATES = new Set(["idle", "done"]);

export const HERDR_DEPRECATION_MESSAGE =
  "Deprecation warning: legacy herdr 0.9.5 (HERDR_ENV/HERDR_PANE_ID) is deprecated and will be removed in the next major release. Migrate to herdr-core (HC_TERMINAL_ID / cli-hc), or pin workflow-hygiene 2.26.x and agy-agent-mail 1.10.x to keep legacy TUI support.";

let deprecationWarned = false;

export function resetHerdrDeprecationWarningForTest() {
  deprecationWarned = false;
}

/**
 * Emit the bounded legacy `herdr` deprecation warning once per process.
 * Writes to `dispatch.log` (when `stateDir` is provided) and to `stderr`
 * unless `writeStderr` is `false`. Returns the warning string when emitted.
 * @param {{ stateDir?: string, stderr?: { write: Function } | null, writeStderr?: boolean }} [opts]
 * @returns {string}
 */
export function emitHerdrDeprecationWarning(opts = {}) {
  if (deprecationWarned) return "";
  deprecationWarned = true;
  if (opts.stateDir) {
    logLine(opts.stateDir, "dispatch.log", `deprecation backend=herdr ${HERDR_DEPRECATION_MESSAGE}`);
  }
  if (opts.writeStderr !== false) {
    const stream = opts.stderr ?? process.stderr;
    try {
      stream?.write(`${HERDR_DEPRECATION_MESSAGE}\n`);
    } catch {
      // fail open on closed stderr
    }
  }
  return HERDR_DEPRECATION_MESSAGE;
}

function runBin(bin, args, execOpts) {
  const spawnFn = typeof execOpts.spawnFn === "function" ? execOpts.spawnFn : spawnSync;
  return spawnFn(bin, args, {
    encoding: "utf8",
    timeout: execOpts.timeoutMs,
    env: execOpts.env,
    shell: false,
    windowsHide: true,
  });
}

export function runHerdr(args, timeoutMs = 10_000, env = process.env, spawnFn = null) {
  const herdrBin = env.HERDR_BIN_PATH || "herdr";
  return runBin(herdrBin, args, { timeoutMs, env, spawnFn });
}

function logDispatch(ctx, message) {
  logLine(ctx.stateDir, "dispatch.log", message);
}

export function waitForHerdrIdle(ctx, env, spawnFn) {
  const waitRes = runHerdr(
    ["agent", "wait", ctx.paneId, "--until", "idle", "--until", "done", "--timeout", String(DISPATCH_WAIT_TIMEOUT_MS)],
    DISPATCH_WAIT_PROC_MS,
    env,
    spawnFn,
  );
  if (waitRes.status === 0) return true;
  logDispatch(
    ctx,
    `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} reason=${ctx.reason} wait_failed rc=${waitRes.status}`,
  );
  return false;
}

export function fetchHerdrAgentInfo(ctx, env, spawnFn) {
  const getRes = runHerdr(["agent", "get", ctx.paneId], 5_000, env, spawnFn);
  if (getRes.status !== 0) {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} agent_get_failed`);
    return null;
  }
  try {
    return JSON.parse(stripBom(getRes.stdout || "{}"))?.result?.agent || {};
  } catch {
    logDispatch(ctx, `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} invalid_agent_json`);
    return null;
  }
}

function isMismatchedSession(sessId, convId) {
  return typeof sessId === "string" && Boolean(sessId) && sessId !== convId;
}

export function inspectHerdrAgent(ctx, env, spawnFn) {
  if (!waitForHerdrIdle(ctx, env, spawnFn)) return false;
  const agent = fetchHerdrAgentInfo(ctx, env, spawnFn);
  if (!agent) return false;

  if (agent.agent !== "agy" || !IDLE_STATES.has(agent.agent_status)) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} agent=${agent.agent} status=${agent.agent_status}`,
    );
    return false;
  }
  const sessId = agent?.agent_session?.session_id;
  if (isMismatchedSession(sessId, ctx.convId)) {
    logDispatch(
      ctx,
      `abort conv=${ctx.convId.slice(0, 8)} pane=${ctx.paneId} session_mismatch pane_sess=${sessId.slice(0, 8)}`,
    );
    return false;
  }
  return true;
}

export function readHerdrScreen(ctx, env, spawnFn) {
  return runHerdr(
    ["agent", "read", ctx.paneId, "--source", "visible", "--lines", String(DISPATCH_READ_LINES)],
    5_000,
    env,
    spawnFn,
  );
}

export function sendHerdrPrompt(ctx, env, spawnFn) {
  return runHerdr(["agent", "prompt", ctx.paneId, ctx.commandText], 10_000, env, spawnFn);
}
