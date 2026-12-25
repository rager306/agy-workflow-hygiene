import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeRecentTrajectory,
  handlePostInvocation,
  isPollingOnlyTurn,
  isStatusPollingCall,
} from "../scripts/post-invocation-guard.mjs";

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

test("PostInvocation loop circuit breaker stays silent on normal turns, nudges once at 5x, and terminates at 8x", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-post-inv-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const dataDir = path.join(tmp, "data");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };
    const payload = { conversationId: "conv-loop-1", transcriptPath: tpath };

    const makeRepeatRows = (count) => {
      const rows = [{ type: "USER_INPUT", step_index: 1, content: "fix bug" }];
      for (let i = 0; i < count; i += 1) {
        rows.push({
          type: "PLANNER_RESPONSE",
          step_index: 2 + i * 2,
          tool_calls: [{ name: "edit_file", arguments: { Path: "/repo/a.js", Target: "foo", Replacement: "bar" } }],
        });
        rows.push({ type: "GENERIC", step_index: 3 + i * 2, status: "ERROR", error: "target not found" });
      }
      return rows;
    };

    // 4 repeats -> below default threshold (5), must return {}
    writeJsonl(tpath, makeRepeatRows(4));
    assert.deepEqual(handlePostInvocation(payload, env), {});

    // 5 repeats -> single nudge
    writeJsonl(tpath, makeRepeatRows(5));
    const nudge1 = handlePostInvocation(payload, env);
    assert.equal(nudge1.terminationBehavior, undefined);
    assert.equal(nudge1.injectSteps?.length, 1);
    assert.match(nudge1.injectSteps[0].systemMessage.systemMessage, /Detected 5 identical consecutive/);

    // 6 repeats (same episode) -> deduped, must not spam cache
    writeJsonl(tpath, makeRepeatRows(6));
    assert.deepEqual(handlePostInvocation(payload, env), {});

    // 8 repeats -> terminate cleanly
    writeJsonl(tpath, makeRepeatRows(8));
    const term = handlePostInvocation(payload, env);
    assert.equal(term.terminationBehavior, "terminate");
    assert.equal(term.injectSteps?.length, 1);
    assert.match(term.injectSteps[0].systemMessage.systemMessage, /Stopped execution after 8 identical/);

    // Disabled via env -> always {}
    assert.deepEqual(handlePostInvocation(payload, { ...env, AGY_LOOP_GUARD: "0" }), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PostInvocation loop circuit breaker detects identical alternating A<->B cycles (silent at 2, nudge at 3, terminate at 4)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-post-inv-cycle2-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const dataDir = path.join(tmp, "data");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };
    const payload = { conversationId: "conv-cycle2-1", transcriptPath: tpath };

    const makeCycleRows = (cycles) => {
      const rows = [{ type: "USER_INPUT", step_index: 1, content: "fix failing test" }];
      let step = 2;
      for (let i = 0; i < cycles; i += 1) {
        rows.push({
          type: "PLANNER_RESPONSE",
          step_index: step++,
          tool_calls: [
            { name: "edit_file", args: { Path: JSON.stringify("/repo/a.mjs"), Target: '"x"', Replacement: '"y"' } },
          ],
        });
        rows.push({ type: "GENERIC", step_index: step++, status: "ERROR", error: "target not found" });
        rows.push({
          type: "PLANNER_RESPONSE",
          step_index: step++,
          tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("node --test tests/a.test.mjs") } }],
        });
        rows.push({ type: "GENERIC", step_index: step++, status: "ERROR", content: "Command exited with code 1." });
      }
      return rows;
    };

    // 2 cycles (4 turns) -> below nudge threshold (3), must stay silent
    writeJsonl(tpath, makeCycleRows(2));
    assert.equal(analyzeRecentTrajectory(makeCycleRows(2)).cycle2Count, 2);
    assert.deepEqual(handlePostInvocation(payload, env), {});

    // 3 cycles (6 turns) -> single nudge with zero metadata
    writeJsonl(tpath, makeCycleRows(3));
    const nudge = handlePostInvocation(payload, env);
    assert.equal(nudge.terminationBehavior, undefined);
    assert.equal(nudge.injectSteps?.length, 1);
    assert.equal(nudge.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(nudge.injectSteps[0].systemMessage.systemMessage, /Detected 3 identical alternating/);

    // Repeat call on same 3-cycle episode -> deduped
    assert.deepEqual(handlePostInvocation(payload, env), {});

    // 3.5 cycles (7 turns: A,B,A,B,A,B,A) -> same canonical episode key, must NOT emit duplicate nudge
    const rows35 = [
      ...makeCycleRows(3),
      {
        type: "PLANNER_RESPONSE",
        step_index: 20,
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify("/repo/a.mjs"), Target: '"x"', Replacement: '"y"' } },
        ],
      },
      { type: "GENERIC", step_index: 21, status: "ERROR", error: "target not found" },
    ];
    writeJsonl(tpath, rows35);
    assert.equal(analyzeRecentTrajectory(rows35).cycle2Count, 3);
    assert.deepEqual(handlePostInvocation(payload, env), {});

    // 4 cycles (8 turns) -> clean terminate with zero metadata
    writeJsonl(tpath, makeCycleRows(4));
    const term = handlePostInvocation(payload, env);
    assert.equal(term.terminationBehavior, "terminate");
    assert.equal(term.injectSteps?.length, 1);
    assert.equal(term.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(term.injectSteps[0].systemMessage.systemMessage, /Stopped execution after 4 identical alternating/);

    // Legitimate edit-test cycles with distinct targets/replacements must NOT trigger cycle2Count
    const variedRows = [{ type: "USER_INPUT", step_index: 1, content: "iterate" }];
    let s = 2;
    for (let i = 0; i < 4; i += 1) {
      variedRows.push({
        type: "PLANNER_RESPONSE",
        step_index: s++,
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify("/repo/a.mjs"),
              Target: JSON.stringify(`v${i}`),
              Replacement: JSON.stringify(`v${i + 1}`),
            },
          },
        ],
      });
      variedRows.push({
        type: "PLANNER_RESPONSE",
        step_index: s++,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("node --test tests/a.test.mjs") } }],
      });
    }
    assert.equal(analyzeRecentTrajectory(variedRows).cycle2Count, 0);

    // Disabled via env -> always {}
    assert.deepEqual(handlePostInvocation(payload, { ...env, AGY_LOOP_GUARD: "0" }), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PostInvocation opt-in verification gate nudges at most once per edit epoch and skips verified or subagent turns", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-verify-gate-"));
  try {
    const ws = path.join(tmp, "repo");
    fs.mkdirSync(ws, { recursive: true });
    const tpath = path.join(tmp, "transcript.jsonl");
    const dataDir = path.join(tmp, "data");
    const baseEnv = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };

    // Unverified source edit followed by stopping planner response
    const unverifiedRows = [
      { type: "USER_INPUT", step_index: 1, content: "update logic" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [
          { name: "edit_file", arguments: { Path: path.join(ws, "app.mjs"), Target: "a", Replacement: "b" } },
        ],
      },
      { type: "GENERIC", step_index: 3, content: "ok" },
      { type: "PLANNER_RESPONSE", step_index: 4, response: "All done!" },
    ];
    writeJsonl(tpath, unverifiedRows);
    const payload = { conversationId: "conv-vg-1", transcriptPath: tpath, workspacePaths: [ws] };

    // Off by default
    assert.deepEqual(handlePostInvocation(payload, baseEnv), {});

    // Enabled via .agy-verify-gate marker -> force_continue ONCE
    fs.writeFileSync(path.join(ws, ".agy-verify-gate"), "", "utf8");
    const first = handlePostInvocation(payload, baseEnv);
    assert.equal(first.terminationBehavior, "force_continue");
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /Verification Gate/);

    // Second invocation on same edit epoch -> must NOT nudge again (maxNudges = 1)
    assert.deepEqual(handlePostInvocation(payload, baseEnv), {});

    // Subagent payload -> never nudged
    assert.deepEqual(
      handlePostInvocation(
        { ...payload, conversationId: "sub-1", isSubagent: true },
        { ...baseEnv, AGY_VERIFY_GATE: "1" },
      ),
      {},
    );

    // Verified edit (test command ran after source edit) -> {}
    const verifiedRows = [
      ...unverifiedRows.slice(0, 3),
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        tool_calls: [{ name: "run_command", arguments: { CommandLine: "node --test tests/*.test.mjs" } }],
      },
      { type: "GENERIC", step_index: 5, content: "Command exited with code 0." },
      { type: "PLANNER_RESPONSE", step_index: 6, response: "Tests passed." },
    ];
    writeJsonl(tpath, verifiedRows);
    const traj = analyzeRecentTrajectory(verifiedRows);
    assert.equal(traj.unverifiedSourceEdit, false);
    assert.deepEqual(
      handlePostInvocation({ ...payload, conversationId: "conv-vg-2" }, { ...baseEnv, AGY_VERIFY_GATE: "1" }),
      {},
    );

    // Distinct >240-char commands sharing prefix must NOT trigger loop guard, and `git diff tests/foo.test.mjs` must NOT count as verification
    const prefix = "env FOO=1 ".repeat(30);
    const distinctRows = [
      { type: "USER_INPUT", step_index: 1, content: "work" },
      ...Array.from({ length: 6 }, (_, i) => ({
        type: "PLANNER_RESPONSE",
        step_index: 2 + i,
        tool_calls: [{ name: "run_command", arguments: { CommandLine: `${prefix} echo step-${i}` } }],
      })),
    ];
    assert.equal(analyzeRecentTrajectory(distinctRows).repeatCount, 1);

    const fakeVerifyRows = [
      ...unverifiedRows.slice(0, 3),
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        tool_calls: [{ name: "run_command", arguments: { CommandLine: "git diff tests/foo.test.mjs" } }],
      },
      { type: "PLANNER_RESPONSE", step_index: 5, response: "done" },
    ];
    assert.equal(analyzeRecentTrajectory(fakeVerifyRows).unverifiedSourceEdit, true);

    // Live Antigravity transcript.jsonl schema: `tc.args` with JSON-encoded string values (no `tc.arguments`)
    const liveDistinctReads = [
      { type: "USER_INPUT", step_index: 1, content: "inspect repo" },
      ...Array.from({ length: 9 }, (_, i) => ({
        type: "PLANNER_RESPONSE",
        step_index: 2 + i,
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(`/repo/file-${i}.mjs`) } }],
      })),
    ];
    assert.equal(
      analyzeRecentTrajectory(liveDistinctReads).repeatCount,
      1,
      "Distinct live tc.args calls must NOT collide and trigger false loop termination",
    );

    const liveUnverifiedEdit = [
      { type: "USER_INPUT", step_index: 1, content: "patch" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify("/repo/app.mjs"), Target: '"a"' } }],
      },
      { type: "PLANNER_RESPONSE", step_index: 3, response: "Done" },
    ];
    assert.equal(analyzeRecentTrajectory(liveUnverifiedEdit).unverifiedSourceEdit, true);

    const liveVerifiedEdit = [
      ...liveUnverifiedEdit.slice(0, 2),
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("node --test tests/*.test.mjs") } }],
      },
      { type: "PLANNER_RESPONSE", step_index: 4, response: "Passed" },
    ];
    assert.equal(analyzeRecentTrajectory(liveVerifiedEdit).unverifiedSourceEdit, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PostInvocation reactive polling guard nudges once at 2x consecutive status-polling turns across varying task IDs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-poll-guard-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const dataDir = path.join(tmp, "data");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };
    const payload = { conversationId: "conv-poll-1", transcriptPath: tpath };

    assert.equal(isStatusPollingCall({ name: "manage_task", args: { Action: '"status"', TaskId: '"t1"' } }), true);
    assert.equal(isStatusPollingCall({ name: "manage_task", args: { Action: '"kill"', TaskId: '"t1"' } }), false);
    assert.equal(
      isStatusPollingCall({
        name: "call_mcp_tool",
        args: { ServerName: '"codebase-memory-mcp"', ToolName: '"index_status"' },
      }),
      true,
    );
    assert.equal(isStatusPollingCall({ name: "mcp_codebase_index_status", args: {} }), true);
    assert.equal(
      isPollingOnlyTurn([
        { name: "manage_task", args: { Action: '"status"', TaskId: '"t1"' } },
        { name: "read_file", args: { Path: '"/repo/a.mjs"' } },
      ]),
      false,
    );

    const onePoll = [
      { type: "USER_INPUT", step_index: 1, content: "check work" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [{ name: "manage_task", args: { Action: '"status"', TaskId: '"task-1"' } }],
      },
    ];
    writeJsonl(tpath, onePoll);
    assert.deepEqual(handlePostInvocation(payload, env), {});

    const twoPolls = [
      ...onePoll,
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        tool_calls: [{ name: "manage_task", args: { Action: '"status"', TaskId: '"task-2"' } }],
      },
    ];
    writeJsonl(tpath, twoPolls);
    const nudge = handlePostInvocation(payload, env);
    assert.equal(nudge.terminationBehavior, undefined);
    assert.equal(nudge.injectSteps?.length, 1);
    assert.equal(nudge.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(nudge.injectSteps[0].systemMessage.systemMessage, /Reactive Wakeup Guard/);
    assert.match(nudge.injectSteps[0].systemMessage.systemMessage, /2 consecutive status-polling turns/);

    const threePolls = [
      ...twoPolls,
      {
        type: "PLANNER_RESPONSE",
        step_index: 6,
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: { ServerName: '"codebase-memory-mcp"', ToolName: '"index_status"' },
          },
        ],
      },
    ];
    writeJsonl(tpath, threePolls);
    assert.deepEqual(handlePostInvocation(payload, env), {});

    const mixedWork = [
      ...threePolls,
      {
        type: "PLANNER_RESPONSE",
        step_index: 8,
        tool_calls: [
          { name: "manage_task", args: { Action: '"status"', TaskId: '"task-3"' } },
          { name: "read_file", args: { Path: '"/repo/a.mjs"' } },
        ],
      },
    ];
    assert.equal(analyzeRecentTrajectory(mixedWork).pollCount, 0);

    assert.deepEqual(
      handlePostInvocation({ ...payload, conversationId: "conv-poll-off" }, { ...env, AGY_POLL_GUARD: "0" }),
      {},
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeManageStatusTurn(stepIndex, taskId) {
  return {
    type: "PLANNER_RESPONSE",
    step_index: stepIndex,
    tool_calls: [{ name: "manage_task", args: { Action: '"status"', TaskId: JSON.stringify(taskId) } }],
  };
}

function makeCodeSceneTurn(stepIndex, toolName) {
  return {
    type: "PLANNER_RESPONSE",
    step_index: stepIndex,
    tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"codescene"', ToolName: JSON.stringify(toolName) } }],
  };
}

function buildInterleavedPollingRows() {
  return [
    { type: "USER_INPUT", step_index: 1, content: "wait for build" },
    makeManageStatusTurn(2, "t1"),
    { type: "PLANNER_RESPONSE", step_index: 3, response: "waiting..." },
    makeManageStatusTurn(4, "t1"),
    { type: "PLANNER_RESPONSE", step_index: 5, response: "still waiting..." },
    makeManageStatusTurn(6, "t1"),
  ];
}

test("v2.19.0 PostInvocation guards high-context enter_plan_mode cache drops", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-v219-plan-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };
    const payload = { conversationId: "conv-v219-1", transcriptPath: tpath };

    writeJsonl(tpath, [
      { type: "USER_INPUT", step_index: 1, content: "plan feature" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 40_000,
        tool_calls: [{ name: "enter_plan_mode", args: {} }],
      },
    ]);
    assert.deepEqual(handlePostInvocation(payload, env), {});

    writeJsonl(tpath, [
      { type: "USER_INPUT", step_index: 1, content: "plan feature" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 10,
        input_tokens: 20_000,
        cache_read_tokens: 180_000,
        tool_calls: [{ name: "enter_plan_mode", args: {} }],
      },
    ]);
    const planNudge = handlePostInvocation(payload, env);
    assert.equal(planNudge.terminationBehavior, undefined);
    assert.match(planNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Cache-Warmth Guard/);
    assert.deepEqual(handlePostInvocation(payload, env), {});
    assert.deepEqual(
      handlePostInvocation({ ...payload, conversationId: "conv-v219-off" }, { ...env, AGY_PLAN_MODE_GUARD: "0" }),
      {},
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.19.0 PostInvocation guards mid-wave codescene polling and resets on commit", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-v219-cs-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };
    const csRows = [
      { type: "USER_INPUT", step_index: 1, content: "refactor" },
      makeCodeSceneTurn(2, "code_health_score"),
      makeCodeSceneTurn(4, "code_health_review"),
      makeCodeSceneTurn(6, "code_health_score"),
    ];
    writeJsonl(tpath, csRows);
    const csPayload = { conversationId: "conv-v219-cs", transcriptPath: tpath };
    const csNudge = handlePostInvocation(csPayload, env);
    assert.match(csNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CodeHealth Boundary Guard/);
    assert.deepEqual(handlePostInvocation(csPayload, env), {});

    const resetRows = [
      ...csRows,
      {
        type: "PLANNER_RESPONSE",
        step_index: 8,
        tool_calls: [{ name: "run_command", args: { CommandLine: '"git commit -m ship"' } }],
      },
      makeCodeSceneTurn(10, "code_health_score"),
    ];
    assert.equal(analyzeRecentTrajectory(resetRows).codesceneMidEditPolls, 1);
    assert.deepEqual(
      handlePostInvocation(
        { ...csPayload, conversationId: "conv-v219-cs-off" },
        { ...env, AGY_CODESCENE_POLL_GUARD: "0" },
      ),
      {},
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.20.0 PostInvocation catches window-level standalone polling across intervening 0-tool wait turns", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-v220-winpoll-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };
    writeJsonl(tpath, buildInterleavedPollingRows());
    const winPollPayload = { conversationId: "conv-v220-winpoll", transcriptPath: tpath };
    const winNudge = handlePostInvocation(winPollPayload, env);
    assert.match(winNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /3 standalone status-polling turns/);
    assert.match(winNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /NotificationTimeoutSeconds/);
    assert.deepEqual(handlePostInvocation(winPollPayload, env), {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
