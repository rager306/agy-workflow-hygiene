import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleDispatch, handlePreInvocation, handleStop } from "../scripts/herdr-compact-hook.mjs";
import { runRequestCompact } from "../skills/compact-seam/scripts/request-compact.mjs";

const CLEAN_SCREEN = [
  "Work complete.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

const DRAFT_SCREEN = [
  "──────────────────────────────",
  "> unfinished user input",
  "──────────────────────────────",
].join("\n");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSampleTranscript(dir, tokens = 380_000) {
  const tpath = path.join(dir, "transcript.jsonl");
  const lines = [
    JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "implement feature" }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 2,
      input_tokens: 10_000,
      cache_read_tokens: tokens - 10_000,
    }),
  ];
  fs.writeFileSync(tpath, `${lines.join("\n")}\n`);
  return tpath;
}

function okRun(stdout = "") {
  return { status: 0, stdout, stderr: "" };
}

function makeHcEnv(tmpDir, extra = {}) {
  return {
    HOME: tmpDir,
    PLUGIN_DATA: path.join(tmpDir, "data"),
    HC_TERMINAL_ID: "t7",
    HC_BIN_PATH: "/usr/local/bin/hc-mock",
    ANTIGRAVITY_CONVERSATION_ID: "conv-hc-001",
    ...extra,
  };
}

function makeHcGetPayload(state = "idle", app = "antigravity", termState = "live") {
  return JSON.stringify({
    address: "t7",
    name: "worker-a",
    state: termState,
    reported: true,
    status: { app, state, title: "Antigravity", msg: "" },
    turn: 2,
    pid: 12345,
  });
}

test("request-compact and handleStop support HC_TERMINAL_ID when HERDR_PANE_ID is absent", (t) => {
  const tmpDir = makeTempDir("agy-hc-stop-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const tpath = writeSampleTranscript(tmpDir, 200_000);
  const env = makeHcEnv(tmpDir);

  const req = runRequestCompact(["--reason", "milestone"], env);
  assert.equal(req.code, 0);
  const scheduled = JSON.parse(req.stdout);
  assert.equal(scheduled.status, "scheduled");
  assert.equal(scheduled.pane_id, "t7");
  assert.equal(scheduled.backend, "hc");

  let spawnedArgs = null;
  handleStop(
    {
      conversationId: "conv-hc-001",
      transcriptPath: tpath,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "done",
    },
    env,
    {
      nowSec: 1_700_000_000,
      spawnDispatch: (args) => {
        spawnedArgs = args;
      },
    },
  );
  assert.ok(Array.isArray(spawnedArgs));
  assert.equal(spawnedArgs.includes("--backend"), true);
  assert.equal(spawnedArgs[spawnedArgs.indexOf("--backend") + 1], "hc");
  assert.equal(spawnedArgs[spawnedArgs.indexOf("--pane") + 1], "t7");

  // PreInvocation Context Guard also activates under HC_TERMINAL_ID
  const highPath = writeSampleTranscript(path.join(tmpDir), 330_000);
  const pre = handlePreInvocation({ conversationId: "conv-hc-002", transcriptPath: highPath }, env);
  assert.ok(Array.isArray(pre.injectSteps));
  assert.equal(pre.injectSteps[0].systemMessage.systemMessage.includes("[Context Guard]"), true);
});

test("handleDispatch sends /compact via hc get/read/send when idle and waits when working", (t) => {
  const tmpDir = makeTempDir("agy-hc-dispatch-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const tpath = writeSampleTranscript(tmpDir, 380_000);
  const env = makeHcEnv(tmpDir);
  const calls = [];
  let getCount = 0;

  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, shell: opts?.shell });
    if (args[0] === "get") {
      getCount += 1;
      return okRun(makeHcGetPayload(getCount === 1 ? "working" : "idle"));
    }
    if (args[0] === "wait") return okRun('{"reason":"idle"}');
    if (args[0] === "read") return okRun(CLEAN_SCREEN);
    if (args[0] === "send") return okRun("");
    return okRun("");
  };

  const argv = [
    "--pane",
    "t7",
    "--backend",
    "hc",
    "--conv",
    "conv-hc-001",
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
  const rc = handleDispatch(argv, env, { sleepFn: () => {}, spawnFn });
  assert.equal(rc, 0);

  assert.equal(
    calls.every((c) => c.bin === "/usr/local/bin/hc-mock" && c.shell === false),
    true,
  );
  assert.deepEqual(calls[0].args, ["get", "t7", "--json"]);
  assert.deepEqual(calls[1].args, ["wait", "--timeout", "15", "t7"]);
  assert.deepEqual(calls[2].args, ["get", "t7", "--json"]);
  assert.deepEqual(calls[3].args, ["read", "--lines", "30", "t7"]);
  assert.deepEqual(calls[4].args, ["send", "t7", "/compact"]);
});

test("handleDispatch aborts hc compact on unsent user draft or non-antigravity terminal and preserves herdr 0.9.5 priority", (t) => {
  const tmpDir = makeTempDir("agy-hc-guards-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const tpath = writeSampleTranscript(tmpDir, 380_000);
  const env = makeHcEnv(tmpDir);
  const baseArgv = [
    "--pane",
    "t7",
    "--backend",
    "hc",
    "--conv",
    "conv-hc-001",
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

  // Unsent user draft must abort before hc send
  const draftCalls = [];
  handleDispatch(baseArgv, env, {
    sleepFn: () => {},
    spawnFn: (_bin, args) => {
      draftCalls.push(args);
      if (args[0] === "get") return okRun(makeHcGetPayload("idle"));
      if (args[0] === "read") return okRun(DRAFT_SCREEN);
      return okRun("");
    },
  });
  assert.equal(
    draftCalls.some((a) => a[0] === "send"),
    false,
  );

  // Non-antigravity app must abort before hc read/send
  const otherAppCalls = [];
  handleDispatch(baseArgv, env, {
    sleepFn: () => {},
    spawnFn: (_bin, args) => {
      otherAppCalls.push(args);
      if (args[0] === "get") return okRun(makeHcGetPayload("idle", "bash"));
      return okRun("");
    },
  });
  assert.equal(
    otherAppCalls.some((a) => a[0] === "send"),
    false,
  );

  // Blocked hc terminal (e.g. Approve plan / permission prompt) aborts immediately without hc wait or hc send
  const blockedCalls = [];
  handleDispatch(baseArgv, env, {
    sleepFn: () => {},
    spawnFn: (_bin, args) => {
      blockedCalls.push(args);
      if (args[0] === "get") return okRun(makeHcGetPayload("blocked", "antigravity"));
      return okRun("");
    },
  });
  assert.equal(
    blockedCalls.some((a) => a[0] === "wait" || a[0] === "send"),
    false,
  );

  // Approve plan overlay on screen aborts before hc send even if OSC status briefly reported idle
  const approveScreen = [
    "Plan ready.",
    "Approve plan",
    "──────────────────────────────",
    "> Type a message",
    "──────────────────────────────",
  ].join("\n");
  const approveCalls = [];
  handleDispatch(baseArgv, env, {
    sleepFn: () => {},
    spawnFn: (_bin, args) => {
      approveCalls.push(args);
      if (args[0] === "get") return okRun(makeHcGetPayload("idle"));
      if (args[0] === "read") return okRun(approveScreen);
      return okRun("");
    },
  });
  assert.equal(
    approveCalls.some((a) => a[0] === "send"),
    false,
  );

  // When HERDR_ENV=1 and HERDR_PANE_ID are set alongside HC_TERMINAL_ID, herdr 0.9.5 path remains intact
  let herdrArgs = null;
  handleStop(
    {
      conversationId: "conv-hc-003",
      transcriptPath: tpath,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "done",
    },
    { ...env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" },
    {
      nowSec: 1_700_000_000,
      spawnDispatch: (args) => {
        herdrArgs = args;
      },
    },
  );
  assert.ok(Array.isArray(herdrArgs));
  assert.equal(herdrArgs[herdrArgs.indexOf("--pane") + 1], "w1:p1");
  assert.equal(herdrArgs.includes("--backend"), false);
});
