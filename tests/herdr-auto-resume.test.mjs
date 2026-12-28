import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleStop } from "../scripts/herdr-compact-hook.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getDispatchedCommand(args) {
  return args[args.indexOf("--command") + 1];
}

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

test("Stop auto-compact resumes unfinished update_steps once and falls back to bare /compact on streak cap", () => {
  const tmp = makeTempDir("wh-v221-steps-");
  try {
    const herdrEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    };
    const stepsPath = path.join(tmp, "steps.jsonl");
    const pendingSteps = [
      { title: "Diagnose issue", status: "done" },
      { title: "Implement fix", status: "in_progress" },
      { title: "Run tests", status: "pending" },
    ];
    writeJsonl(stepsPath, [
      { type: "USER_INPUT", step_index: 1, content: "fix bug" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 360_000,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(pendingSteps) } }],
      },
    ]);

    const spawned = [];
    const basePayload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-steps",
      transcriptPath: stepsPath,
      lastUserInput: "fix bug",
    };
    handleStop(basePayload, herdrEnv, { nowSec: 1000, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);
    const firstCmd = getDispatchedCommand(spawned[0]);
    assert.match(firstCmd, /^\/compact \[auto-resume\] Continue the unfinished task/);
    assert.match(firstCmd, /Implement fix; Run tests/);

    fs.appendFileSync(
      stepsPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 3, content: firstCmd }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 4 }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 5,
          input_tokens: 10_000,
          cache_read_tokens: 365_000,
          tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(pendingSteps) } }],
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: firstCmd }, herdrEnv, {
      nowSec: 1200,
      spawnDispatch: (a) => spawned.push(a),
    });
    assert.equal(spawned.length, 2);
    assert.equal(getDispatchedCommand(spawned[1]), "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stop auto-compact resumes active [GO] tasks, respects AGY_HERDR_AUTO_RESUME=off, and clears on [DELIVERED]", () => {
  const tmp = makeTempDir("wh-v221-go-");
  try {
    const herdrEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    };
    const goPath = path.join(tmp, "go.jsonl");
    writeJsonl(goPath, [
      {
        type: "USER_INPUT",
        step_index: 1,
        content: "<USER_REQUEST>\n[Agent Mail AUTONOMOUS GO] Execute task #10\n</USER_REQUEST>",
      },
      { type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 15_000, cache_read_tokens: 360_000 },
    ]);

    const basePayload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-go",
      transcriptPath: goPath,
      lastUserInput: "[GO] Execute task #10",
    };
    const goSpawned = [];
    handleStop(basePayload, herdrEnv, { nowSec: 2000, spawnDispatch: (a) => goSpawned.push(a) });
    assert.match(getDispatchedCommand(goSpawned[0]), /Continue the active \[GO\] task/);

    const offSpawned = [];
    handleStop(
      { ...basePayload, conversationId: "conv-go-off" },
      { ...herdrEnv, AGY_HERDR_AUTO_RESUME: "off" },
      { nowSec: 2000, spawnDispatch: (a) => offSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(offSpawned[0]), "/compact");

    const donePath = path.join(tmp, "done.jsonl");
    writeJsonl(donePath, [
      { type: "USER_INPUT", step_index: 1, content: "[GO] Execute task #11" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 15_000,
        cache_read_tokens: 360_000,
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("agent-mail"),
              ToolName: JSON.stringify("reply_message"),
              Arguments: JSON.stringify({ body_md: "[DELIVERED] All gates passed" }),
            },
          },
        ],
      },
    ]);
    const doneSpawned = [];
    handleStop(
      { ...basePayload, conversationId: "conv-done", transcriptPath: donePath, lastUserInput: "[GO] Execute task #11" },
      herdrEnv,
      { nowSec: 3000, spawnDispatch: (a) => doneSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(doneSpawned[0]), "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
