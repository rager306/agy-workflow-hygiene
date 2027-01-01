import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleDispatch, handleDispatchAsync } from "../scripts/herdr-dispatch.mjs";
import { logLine } from "../scripts/herdr-metrics.mjs";

test("handleDispatch and handleDispatchAsync emit guaranteed worker_error terminal record to dispatch.log on throw", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wh-wave3-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { PLUGIN_DATA: tmp, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "/nonexistent/herdr" };

  const argv = ["--pane", "w1:p1", "--conv", "11111111-2222-3333-4444-555555555555", "--reason", "threshold"];
  const rc1 = handleDispatch(argv, env, {
    sleepFn: () => {
      throw new Error("boom_sync_dispatch");
    },
  });
  assert.equal(rc1, 0);

  const rc2 = await handleDispatchAsync(
    [...argv, "--seam-check", "1", "--transcript", path.join(tmp, "missing.jsonl")],
    env,
    {
      fetchFn: async () => {
        throw new Error("boom_async_seam");
      },
    },
  );
  assert.equal(rc2, 0);

  const logText = fs.readFileSync(path.join(tmp, "state", "dispatch.log"), "utf8");
  assert.match(logText, /abort conv=11111111 pane=w1:p1 reason=threshold worker_error=boom_sync_dispatch/);
});

test("logLine trims oversized log files atomically without leaving temporary files", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-wh-log-atomic-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const logPath = path.join(tmp, "hook.log");
  const bigLine = `${"x".repeat(512)}\n`;
  fs.writeFileSync(logPath, bigLine.repeat(600), "utf8");

  logLine(tmp, "hook.log", "after_trim_marker");
  const after = fs.readFileSync(logPath, "utf8");
  assert.match(after, /after_trim_marker/);
  const files = fs.readdirSync(tmp);
  assert.deepEqual(files, ["hook.log"]);
});
