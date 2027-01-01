import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleDispatch, handleDispatchAsync, resolveDispatchBackend } from "../scripts/herdr-dispatch.mjs";
import { resetHerdrDeprecationWarningForTest } from "../scripts/herdr-legacy-adapter.mjs";
import { runRequestCompact } from "../skills/compact-seam/scripts/request-compact.mjs";

const CLEAN_SCREEN = [
  "Work complete.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(dir) {
  const tpath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    tpath,
    `${[
      JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10_000, cache_read_tokens: 360_000 }),
    ].join("\n")}\n`,
    "utf8",
  );
  return tpath;
}

test("resolveDispatchBackend returns unmanaged by default and never spawns herdr", async (t) => {
  const tmp = makeTempDir("wh-unmanaged-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(resolveDispatchBackend({}, {}), "unmanaged");
  assert.equal(resolveDispatchBackend({}, { HC_TERMINAL_ID: "t17" }), "hc");
  assert.equal(resolveDispatchBackend({}, { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HC_TERMINAL_ID: "t17" }), "herdr");
  assert.equal(resolveDispatchBackend({ backend: "herdr" }, {}), "herdr");
  assert.equal(resolveDispatchBackend({ backend: "hc" }, { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }), "hc");

  const tpath = writeTranscript(tmp);
  let spawned = 0;
  const env = { PLUGIN_DATA: path.join(tmp, "data") };
  const argv = [
    "--pane",
    "none",
    "--conv",
    "conv-unmanaged-1",
    "--transcript",
    tpath,
    "--expected-ckpt",
    "-1",
    "--expected-user-step",
    "1",
    "--command",
    "/compact",
    "--reason",
    "threshold",
  ];

  const rc = await handleDispatchAsync(argv, env, {
    sleepFn: () => {},
    spawnFn: () => {
      spawned += 1;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(rc, 0);
  assert.equal(spawned, 0, "Unmanaged backend must never spawn herdr or hc");

  const logText = fs.readFileSync(path.join(tmp, "data", "state", "dispatch.log"), "utf8");
  assert.match(logText, /backend=unmanaged/);
});

test("legacy HERDR_ENV lazily loads adapter, executes unchanged, and emits one bounded deprecation warning", async (t) => {
  const tmp = makeTempDir("wh-herdr-legacy-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  resetHerdrDeprecationWarningForTest();
  const tpath = writeTranscript(tmp);
  const env = {
    PLUGIN_DATA: path.join(tmp, "data"),
    HERDR_ENV: "1",
    HERDR_PANE_ID: "w1:p1",
    HERDR_BIN_PATH: "/mock/herdr",
    ANTIGRAVITY_CONVERSATION_ID: "conv-legacy-001",
  };
  const calls = [];
  const stderrChunks = [];
  const mockStderr = { write: (s) => stderrChunks.push(s) };
  const spawnFn = (bin, args) => {
    calls.push({ bin, args });
    if (args[1] === "wait") return { status: 0, stdout: "", stderr: "" };
    if (args[1] === "get") {
      return {
        status: 0,
        stdout: JSON.stringify({
          result: { agent: { agent: "agy", agent_status: "idle", agent_session: { session_id: "conv-legacy-001" } } },
        }),
        stderr: "",
      };
    }
    if (args[1] === "read") return { status: 0, stdout: CLEAN_SCREEN, stderr: "" };
    if (args[1] === "prompt") return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };

  const argv = [
    "--pane",
    "w1:p1",
    "--conv",
    "conv-legacy-001",
    "--transcript",
    tpath,
    "--expected-ckpt",
    "-1",
    "--expected-user-step",
    "1",
    "--command",
    "/compact",
    "--reason",
    "threshold",
  ];

  const rc1 = await handleDispatchAsync(argv, env, { sleepFn: () => {}, spawnFn, stderr: mockStderr });
  assert.equal(rc1, 0);
  // Second dispatch in same process must not duplicate the deprecation warning
  const rc2 = handleDispatch(argv, env, { sleepFn: () => {}, spawnFn, stderr: mockStderr });
  assert.equal(rc2, 0);

  assert.equal(
    calls.some((c) => c.bin === "/mock/herdr" && c.args[1] === "prompt"),
    true,
  );
  assert.equal(stderrChunks.length, 1, "Deprecation warning must emit at most once per process");
  assert.match(stderrChunks[0], /2\.26\.x/);
  assert.match(stderrChunks[0], /1\.10\.x/);
  assert.match(stderrChunks[0], /cli-hc/);

  const logText = fs.readFileSync(path.join(tmp, "data", "state", "dispatch.log"), "utf8");
  assert.match(logText, /deprecation backend=herdr/);

  // request-compact also emits the deprecation warning on stderr when HERDR_ENV=1 is used
  resetHerdrDeprecationWarningForTest();
  const reqRes = runRequestCompact(["--reason", "milestone"], env);
  assert.equal(reqRes.code, 0);
  assert.match(reqRes.stderr || "", /2\.26\.x/);
  assert.match(reqRes.stderr || "", /1\.10\.x/);
  assert.match(reqRes.stderr || "", /cli-hc/);
});
