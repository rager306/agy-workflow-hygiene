import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleDispatchAsync, handleStop, isAutonomousCommandInput } from "../scripts/herdr-compact-hook.mjs";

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

test("Stop auto-compact resets streak on fresh user turn even when transcript grows, chains up to 3 on multi-turn progress, and keeps active_go_task across CHECKPOINT", () => {
  const tmp = makeTempDir("wh-v225-autoresume-");
  try {
    const herdrEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    };
    const goPath = path.join(tmp, "multi-go.jsonl");
    writeJsonl(goPath, [
      { type: "USER_INPUT", step_index: 1, content: "[GO] Multi-compaction task" },
      { type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10_000, cache_read_tokens: 360_000 },
    ]);

    const spawned = [];
    const basePayload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-multi-go",
      transcriptPath: goPath,
      lastUserInput: "[GO] Multi-compaction task",
    };

    // 1st compaction: auto-resume #1 (streak 0 -> 1)
    handleStop(basePayload, herdrEnv, { nowSec: 1000, spawnDispatch: (a) => spawned.push(a) });
    const cmd1 = getDispatchedCommand(spawned[0]);
    assert.match(cmd1, /\[auto-resume\] Continue the active \[GO\] task/);

    // Simulate CHECKPOINT + 2 productive planner turns WITHOUT re-calling update_steps:
    // active_go_task must survive CHECKPOINT and planner_turns_since_checkpoint === 2 unlocks auto-resume #2
    fs.appendFileSync(
      goPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 3, content: cmd1 }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 4 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 5, input_tokens: 10_000, cache_read_tokens: 200_000 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 6, input_tokens: 10_000, cache_read_tokens: 365_000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: cmd1 }, herdrEnv, {
      nowSec: 1200,
      spawnDispatch: (a) => spawned.push(a),
    });
    const cmd2 = getDispatchedCommand(spawned[1]);
    assert.match(cmd2, /\[auto-resume\] Continue the active \[GO\] task/);

    // 3rd compaction after 2 more productive turns -> auto-resume #3 (default cap 3)
    fs.appendFileSync(
      goPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 7, content: cmd2 }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 8 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 9, input_tokens: 10_000, cache_read_tokens: 200_000 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 10, input_tokens: 10_000, cache_read_tokens: 365_000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: cmd2 }, herdrEnv, {
      nowSec: 1400,
      spawnDispatch: (a) => spawned.push(a),
    });
    const cmd3 = getDispatchedCommand(spawned[2]);
    assert.match(cmd3, /\[auto-resume\] Continue the active \[GO\] task/);

    // 4th compaction hits DEFAULT_MAX_AUTO_RESUMES = 3 -> bare /compact
    fs.appendFileSync(
      goPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 11, content: cmd3 }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 12 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 13, input_tokens: 10_000, cache_read_tokens: 200_000 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 14, input_tokens: 10_000, cache_read_tokens: 365_000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: cmd3 }, herdrEnv, {
      nowSec: 1600,
      spawnDispatch: (a) => spawned.push(a),
    });
    assert.equal(getDispatchedCommand(spawned[3]), "/compact");

    // Fresh non-/compact [GO] user prompt grows transcript AND MUST reset auto_resume_streak to 0 (no || short-circuit)
    fs.appendFileSync(
      goPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 15, content: "[GO] Fresh follow-up task" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 16, input_tokens: 10_000, cache_read_tokens: 370_000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: "[GO] Fresh follow-up task" }, herdrEnv, {
      nowSec: 1800,
      spawnDispatch: (a) => spawned.push(a),
    });
    assert.match(getDispatchedCommand(spawned[4]), /\[auto-resume\] Continue the active \[GO\] task/);

    // Closing all update_steps (>0 -> 0) clears active_go_task -> bare /compact
    const closeSteps = [{ title: "Ship fix", status: "done" }];
    const openSteps = [{ title: "Ship fix", status: "in_progress" }];
    fs.appendFileSync(
      goPath,
      `${[
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 17,
          input_tokens: 10_000,
          cache_read_tokens: 372_000,
          tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(openSteps) } }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 18,
          input_tokens: 10_000,
          cache_read_tokens: 375_000,
          tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(closeSteps) } }],
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop({ ...basePayload, lastUserInput: "[GO] Fresh follow-up task" }, herdrEnv, {
      nowSec: 2000,
      spawnDispatch: (a) => spawned.push(a),
    });
    assert.equal(getDispatchedCommand(spawned[5]), "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeIsolatedHerdrEnv(tmp, extra = {}) {
  return {
    HOME: tmp,
    USERPROFILE: tmp,
    GEMINI_HOME: path.join(tmp, ".gemini"),
    PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
    HERDR_ENV: "1",
    HERDR_PANE_ID: "w1:p1",
    AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    ...extra,
  };
}

function makeApprovedSeamFetch() {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ answers: { clean_seam: { type: "noul", noul: 0.92, confidence: 0.92 } } }),
  });
}

test("isAutonomousCommandInput matches /repo-next auto, /lfg, /goal with optional plugin prefix and rejects non-auto inputs", () => {
  for (const cmd of [
    "/repo-next auto",
    "/universal-skills:repo-next auto",
    "/universal-skills:repo-next auto, focus=P1",
    "<USER_REQUEST>\n/universal-skills:repo-next auto focus on P1\n</USER_REQUEST>",
    "/skill:repo-next auto",
    "/lfg",
    "/compound-engineering:lfg ship PR",
    "/goal finish all tests",
  ]) {
    assert.equal(isAutonomousCommandInput(cmd), true, `Expected true for ${cmd}`);
  }
  for (const nonAuto of [
    "/repo-next",
    "/repo-next fix auto compact",
    "/repo-next fix auto-compact",
    "fix bug",
    "[GO] Execute task",
    "/compact [auto-resume] Continue",
  ]) {
    assert.equal(isAutonomousCommandInput(nonAuto), false, `Expected false for ${nonAuto}`);
  }
});

test("Stop seam-decision preserves [auto-resume] for /universal-skills:repo-next auto on open steps or pending wave without [GO] label", async () => {
  const tmp = makeTempDir("wh-v2261-auto-seam-");
  try {
    const seamEnv = makeIsolatedHerdrEnv(tmp, {
      AGY_HERDR_SEAM_DECISION: "on",
      AGY_HERDR_SEAM_MIN_TOKENS: "250K",
      GEMINI_API_KEY: "test-seam-key",
    });

    // Case 1: /universal-skills:repo-next auto with Wave 2 still pending in update_steps -> seam-check keeps [auto-resume]
    const openWavePath = path.join(tmp, "open-wave.jsonl");
    const openSteps = [
      { title: "Wave 1: Core fix", status: "done" },
      { title: "Wave 2: Fix GAP-012", status: "pending" },
    ];
    writeJsonl(openWavePath, [
      { type: "USER_INPUT", step_index: 1, content: "/universal-skills:repo-next auto" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 265_000,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(openSteps) } }],
      },
    ]);
    const spawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-open",
        transcriptPath: openWavePath,
        lastUserInput: "/universal-skills:repo-next auto",
      },
      seamEnv,
      { nowSec: 1000, spawnDispatch: (a) => spawned.push(a) },
    );
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].includes("--seam-check"), true);
    const openCmd = getDispatchedCommand(spawned[0]);
    assert.match(openCmd, /^\/compact \[auto-resume\] Continue the active autonomous task/);
    assert.match(openCmd, /\/universal-skills:repo-next auto; remaining steps: Wave 2: Fix GAP-012/);
    assert.equal(openCmd.includes("[GO]"), false);

    // Approved seam-decision dispatch preserves [auto-resume] in final argv
    let approvedArgv = null;
    await handleDispatchAsync(spawned[0].slice(2), seamEnv, {
      fetchFn: makeApprovedSeamFetch(),
      onApprovedDispatch: (argv) => {
        approvedArgv = argv;
        return 0;
      },
    });
    assert.ok(approvedArgv);
    assert.equal(getDispatchedCommand(approvedArgv), openCmd);

    // Case 2: Wave 1 closed update_steps (0 pending), but final reply mentions remaining P1 GAP-012 / choice menu
    const menuPath = path.join(tmp, "menu-pause.jsonl");
    writeJsonl(menuPath, [
      { type: "USER_INPUT", step_index: 1, content: "/universal-skills:repo-next auto" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 8_000,
        cache_read_tokens: 250_000,
        tool_calls: [
          { name: "update_steps", args: { steps: JSON.stringify([{ title: "Wave 1", status: "in_progress" }]) } },
        ],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        input_tokens: 8_000,
        cache_read_tokens: 258_000,
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify([{ title: "Wave 1", status: "done" }]) } }],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        input_tokens: 8_000,
        cache_read_tokens: 262_000,
        content: "Волна 1 готова. Остаётся открытый P1 GAP-012. Выберите следующий шаг: 1) Волна 2 2) Стоп.",
      },
    ]);
    const menuSpawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-menu",
        transcriptPath: menuPath,
        lastUserInput: "/universal-skills:repo-next auto",
      },
      seamEnv,
      { nowSec: 1100, spawnDispatch: (a) => menuSpawned.push(a) },
    );
    assert.equal(menuSpawned.length, 1);
    const menuCmd = getDispatchedCommand(menuSpawned[0]);
    assert.match(
      menuCmd,
      /^\/compact \[auto-resume\] Continue the active autonomous task \(\/universal-skills:repo-next auto\)/,
    );
    assert.equal(menuCmd.includes("[GO]"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Autonomous slash commands stop cleanly on final completion, P2-only recap, or explicit terminal markers", () => {
  const tmp = makeTempDir("wh-v2261-auto-term-");
  try {
    const herdrEnv = makeIsolatedHerdrEnv(tmp);

    // 1. Clean final summary mentioning P2-only remaining debt via ev.response -> bare /compact
    const cleanDonePath = path.join(tmp, "clean-done.jsonl");
    writeJsonl(cleanDonePath, [
      { type: "USER_INPUT", step_index: 1, content: "/universal-skills:repo-next auto" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 360_000,
        tool_calls: [
          { name: "update_steps", args: { steps: JSON.stringify([{ title: "All work", status: "done" }]) } },
        ],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        input_tokens: 10_000,
        cache_read_tokens: 365_000,
        response: "All tests pass. Remaining debt: P2 polish only.",
      },
    ]);
    const cleanSpawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-clean",
        transcriptPath: cleanDonePath,
        lastUserInput: "/universal-skills:repo-next auto",
      },
      herdrEnv,
      { nowSec: 2000, spawnDispatch: (a) => cleanSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(cleanSpawned[0]), "/compact");

    // 2. Explicit terminal marker overrides recap mention of remaining Wave 4 -> bare /compact
    const terminalPath = path.join(tmp, "terminal.jsonl");
    writeJsonl(terminalPath, [
      { type: "USER_INPUT", step_index: 1, content: "/lfg" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 365_000,
        content: "Reached max_waves limit (3/3). Remaining Wave 4 deferred for follow-up.",
      },
    ]);
    const termSpawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-term",
        transcriptPath: terminalPath,
        lastUserInput: "/lfg",
      },
      herdrEnv,
      { nowSec: 2100, spawnDispatch: (a) => termSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(termSpawned[0]), "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Autonomous slash commands enforce zero-progress guard and max auto-resume cap", () => {
  const tmp = makeTempDir("wh-v2261-auto-cap-");
  try {
    const herdrEnv = makeIsolatedHerdrEnv(tmp);

    // 1. Zero-progress after [auto-resume] (<= 1 planner turn) -> bare /compact
    const zeroProgPath = path.join(tmp, "zero-prog.jsonl");
    writeJsonl(zeroProgPath, [
      { type: "USER_INPUT", step_index: 1, content: "/goal finish refactor" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 365_000,
        content: "Proceed to Wave 2 next.",
      },
    ]);
    const zpSpawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-zp",
        transcriptPath: zeroProgPath,
        lastUserInput: "/goal finish refactor",
      },
      herdrEnv,
      { nowSec: 2200, spawnDispatch: (a) => zpSpawned.push(a) },
    );
    const zpCmd1 = getDispatchedCommand(zpSpawned[0]);
    assert.match(zpCmd1, /\[auto-resume\] Continue the active autonomous task \(\/goal\)/);

    fs.appendFileSync(
      zeroProgPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 3, content: zpCmd1 }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 4 }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 5,
          input_tokens: 10_000,
          cache_read_tokens: 370_000,
          content: "Proceed to Wave 2 next.",
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-zp",
        transcriptPath: zeroProgPath,
        lastUserInput: zpCmd1,
      },
      herdrEnv,
      { nowSec: 2400, spawnDispatch: (a) => zpSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(zpSpawned[1]), "/compact");

    // 2. Cap enforcement (AGY_HERDR_MAX_AUTO_RESUMES=1) -> 2nd compaction emits bare /compact even with 2 turns
    const capPath = path.join(tmp, "cap.jsonl");
    writeJsonl(capPath, [
      { type: "USER_INPUT", step_index: 1, content: "/universal-skills:repo-next auto" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        input_tokens: 10_000,
        cache_read_tokens: 365_000,
        content: "Next wave ready: open P1 GAP-012 remains.",
      },
    ]);
    const capEnv = { ...herdrEnv, AGY_HERDR_MAX_AUTO_RESUMES: "1" };
    const capSpawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-cap",
        transcriptPath: capPath,
        lastUserInput: "/universal-skills:repo-next auto",
      },
      capEnv,
      { nowSec: 2500, spawnDispatch: (a) => capSpawned.push(a) },
    );
    const capCmd1 = getDispatchedCommand(capSpawned[0]);
    assert.match(capCmd1, /\[auto-resume\]/);

    fs.appendFileSync(
      capPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 3, content: capCmd1 }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 4 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 5, input_tokens: 10_000, cache_read_tokens: 200_000 }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 6,
          input_tokens: 10_000,
          cache_read_tokens: 370_000,
          content: "Next wave ready: open P1 GAP-012 remains.",
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-auto-cap",
        transcriptPath: capPath,
        lastUserInput: capCmd1,
      },
      capEnv,
      { nowSec: 2700, spawnDispatch: (a) => capSpawned.push(a) },
    );
    assert.equal(getDispatchedCommand(capSpawned[1]), "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
