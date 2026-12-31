import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleDispatchAsync } from "../scripts/herdr-dispatch.mjs";
import { AUTO_RESUME_MARKER } from "../scripts/herdr-metrics.mjs";
import {
  buildLoopJudgeMessage,
  detectLoopSuspicion,
  evaluateLoopDecision,
  formatSuspicionPrompt,
  resolveLoopJudgeConfig,
} from "../scripts/loop-decision.mjs";
import { handlePostInvocationAsync } from "../scripts/post-invocation-guard.mjs";

function makeIsolatedEnv(tmp, extra = {}) {
  return {
    HOME: tmp,
    USERPROFILE: tmp,
    GEMINI_HOME: path.join(tmp, ".gemini"),
    PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
    AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    GEMINI_API_KEY: "dummy-loop-key",
    ...extra,
  };
}

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function makeEditFailTurns(pairs, startStep = 2) {
  const rows = [{ type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Fix parser test</USER_REQUEST>" }];
  let step = startStep;
  for (let i = 0; i < pairs; i += 1) {
    rows.push({
      type: "PLANNER_RESPONSE",
      step_index: step++,
      tool_calls: [
        {
          name: "edit_file",
          args: {
            Path: JSON.stringify("/workspace/src/parser.mjs"),
            Target: JSON.stringify(`v${i}`),
            Replacement: JSON.stringify(`v${i + 1}`),
          },
        },
      ],
    });
    rows.push({ type: "GENERIC", step_index: step++, status: "DONE", content: "Applied edit." });
    rows.push({
      type: "PLANNER_RESPONSE",
      step_index: step++,
      tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify(`node --test --grep case${i}`) } }],
    });
    rows.push({
      type: "GENERIC",
      step_index: step++,
      status: "ERROR",
      content: "Command exited with code 1.\nAssertionError: expected 3 got 2",
    });
  }
  return rows;
}

function makeDecisionResponse(stuckProb, loopKind, intervention, confidence = stuckProb) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        answers: {
          stuck_in_loop: { type: "noul", noul: stuckProb, confidence },
          loop_kind: { type: "choice", choice: loopKind, confidence: 0.9 },
          intervention: { type: "score", score: intervention, confidence: 0.88 },
        },
        usage: { total_input_tokens: 640 },
      }),
  };
}

test("resolveLoopJudgeConfig defaults off, requires explicit loopJudge.enabled, and honors env modes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-loop-cfg-"));
  try {
    const baseEnv = makeIsolatedEnv(tmp);
    assert.equal(resolveLoopJudgeConfig(baseEnv, { homeDir: tmp }).mode, "off");
    assert.equal(resolveLoopJudgeConfig(baseEnv, { homeDir: tmp }).enabled, false);

    // Top-level decision.json.enabled must NOT silently activate loopJudge
    const cfgPath = path.join(tmp, ".gemini", "config", "decision.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, model: "gemini-decision-2" }), "utf8");
    assert.equal(resolveLoopJudgeConfig(baseEnv, { homeDir: tmp }).mode, "off");

    // Explicit loopJudge block enables configured mode
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: true,
        loopJudge: { enabled: true, mode: "shadow", nudgeThreshold: 0.82, terminateThreshold: 0.93 },
      }),
      "utf8",
    );
    const fromCfg = resolveLoopJudgeConfig(baseEnv, { homeDir: tmp });
    assert.equal(fromCfg.mode, "shadow");
    assert.equal(fromCfg.enabled, true);
    assert.equal(fromCfg.nudgeThreshold, 0.82);
    assert.equal(fromCfg.terminateThreshold, 0.93);

    // Env override takes precedence (`on` maps safely to `nudge`, `enforce` enables escalation)
    assert.equal(resolveLoopJudgeConfig({ ...baseEnv, AGY_LOOP_JUDGE: "on" }, { homeDir: tmp }).mode, "nudge");
    assert.equal(resolveLoopJudgeConfig({ ...baseEnv, AGY_LOOP_JUDGE: "enforce" }, { homeDir: tmp }).mode, "enforce");
    assert.equal(resolveLoopJudgeConfig({ ...baseEnv, AGY_LOOP_JUDGE: "off" }, { homeDir: tmp }).mode, "off");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectLoopSuspicion groups parallel calls per turn and ignores read_file error strings", () => {
  // Single turn with 4 parallel failing read_file calls + 5 healthy turns = only 1 error turn -> null
  const parallelBatchEvents = [
    { type: "USER_INPUT", step_index: 1, content: "Inspect hooks" },
    ...Array.from({ length: 5 }, (_, i) => [
      {
        type: "PLANNER_RESPONSE",
        step_index: 2 + i * 2,
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(`/workspace/f${i}.mjs`) } }],
      },
      {
        type: "GENERIC",
        step_index: 3 + i * 2,
        status: "DONE",
        content: "Showing lines 1-5 of 5\nCommand exited with code 1\nAssertionError",
      },
    ]).flat(),
    {
      type: "PLANNER_RESPONSE",
      step_index: 20,
      tool_calls: [
        { name: "read_file", args: { Path: '"/workspace/a/hooks/hooks.json"' } },
        { name: "read_file", args: { Path: '"/workspace/b/hooks/hooks.json"' } },
        { name: "read_file", args: { Path: '"/workspace/c/hooks/hooks.json"' } },
        { name: "read_file", args: { Path: '"/workspace/d/hooks/hooks.json"' } },
      ],
    },
    { type: "GENERIC", step_index: 21, status: "ERROR", error: "file does not exist" },
    { type: "GENERIC", step_index: 22, status: "ERROR", error: "file does not exist" },
    { type: "GENERIC", step_index: 23, status: "ERROR", error: "file does not exist" },
    { type: "GENERIC", step_index: 24, status: "ERROR", error: "file does not exist" },
  ];
  assert.equal(detectLoopSuspicion(parallelBatchEvents), null);

  // Multi-turn oscillating edit-fail pattern triggers suspicion
  const loopEvents = makeEditFailTurns(4);
  const sus = detectLoopSuspicion(loopEvents);
  assert.ok(sus, "4 distinct edit+fail turn pairs must trigger suspicion");
  assert.ok(sus.reasons.some((r) => r.startsWith("same_file_edit_turns=")));
  assert.ok(sus.reasons.some((r) => r.startsWith("error_turns=")));

  // Prompt groups by turn and redacts embedded secrets
  const fakeKey = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("");
  const secretEvents = [
    { type: "USER_INPUT", step_index: 1, content: `<USER_REQUEST>Debug ${fakeKey}</USER_REQUEST>` },
    ...loopEvents.slice(1),
  ];
  const prompt = formatSuspicionPrompt(detectLoopSuspicion(secretEvents));
  assert.equal(prompt.includes(fakeKey), false);
  assert.match(prompt, /\[turn 1 step=/);
});

test("evaluateLoopDecision classifies loops, cascades 429 to gemini-decision-1, and fails open on errors", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-loop-eval-"));
  try {
    const env = makeIsolatedEnv(tmp, { AGY_LOOP_JUDGE: "enforce" });
    const sus = detectLoopSuspicion(makeEditFailTurns(4));
    assert.ok(sus);

    // 1. Productive iteration -> allow even with high stuckProb
    const prod = await evaluateLoopDecision(sus, env, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.85, "productive_iteration", 2.0, 0.9),
    });
    assert.equal(prod.ok, true);
    assert.equal(prod.verdict, "allow");

    // 2. Confirmed oscillating loop -> terminate_candidate + 429 cascade test
    const tried = [];
    const cascaded = await evaluateLoopDecision(sus, env, {
      homeDir: tmp,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body);
        tried.push(body.model);
        if (body.model === "gemini-decision-2") return { ok: false, status: 429, text: async () => "quota" };
        return makeDecisionResponse(0.96, "oscillating_edits", 2.4, 0.96);
      },
    });
    assert.deepEqual(tried, ["gemini-decision-2", "gemini-decision-1"]);
    assert.equal(cascaded.ok, true);
    assert.equal(cascaded.verdict, "terminate_candidate");
    assert.equal(cascaded.fallbackFrom, "gemini-decision-2");
    assert.match(buildLoopJudgeMessage(cascaded, "nudge", "2.25.0"), /Detected multi-turn loop/);
    assert.match(buildLoopJudgeMessage(cascaded, "terminate", "2.25.0"), /Stopped execution/);

    // 3. HTTP 500 -> fail open
    const errRes = await evaluateLoopDecision(sus, env, {
      homeDir: tmp,
      fetchFn: async () => ({ ok: false, status: 500, text: async () => "boom" }),
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.verdict, "allow");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handlePostInvocationAsync supports shadow, nudge-only, and two-phase enforce escalation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-loop-hook-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    writeJsonl(tpath, makeEditFailTurns(4));
    const payload = { conversationId: "conv-sem-1", transcriptPath: tpath };

    // 1. Shadow mode logs verdict and emits {}
    const shadowEnv = makeIsolatedEnv(tmp, { AGY_LOOP_JUDGE: "shadow" });
    const shadowOut = await handlePostInvocationAsync(payload, shadowEnv, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.97, "oscillating_edits", 2.5, 0.97),
    });
    assert.deepEqual(shadowOut, {});
    const logText = fs.readFileSync(path.join(tmp, "data", "state", "loop-judge.log"), "utf8");
    assert.match(logText, /mode=shadow action=allow verdict=terminate_candidate/);

    // 2. Enforce mode: Phase 1 MUST nudge (never terminate on first hit!)
    const enforceEnv = makeIsolatedEnv(tmp, { AGY_LOOP_JUDGE: "enforce" });
    const p2 = { conversationId: "conv-sem-2", transcriptPath: tpath };
    const phase1 = await handlePostInvocationAsync(p2, enforceEnv, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.97, "oscillating_edits", 2.5, 0.97),
    });
    assert.equal(phase1.terminationBehavior, undefined);
    assert.equal(phase1.injectSteps?.length, 1);
    assert.equal(phase1.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(phase1.injectSteps[0].systemMessage.systemMessage, /Semantic Loop Judge/);

    // Same turn count -> cooldown suppresses duplicate API call
    let apiCalls = 0;
    const cooled = await handlePostInvocationAsync(p2, enforceEnv, {
      homeDir: tmp,
      fetchFn: async () => {
        apiCalls += 1;
        return makeDecisionResponse(0.98, "oscillating_edits", 2.6, 0.98);
      },
    });
    assert.deepEqual(cooled, {});
    assert.equal(apiCalls, 0);

    // 2+ more turns without recovery -> Phase 2 escalates to terminate
    writeJsonl(tpath, makeEditFailTurns(6));
    const phase2 = await handlePostInvocationAsync(p2, enforceEnv, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.97, "oscillating_edits", 2.6, 0.97),
    });
    assert.equal(phase2.terminationBehavior, "terminate");
    assert.match(phase2.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Stopped execution/);

    // 3. Nudge mode never terminates even after 2+ more turns
    const nudgeEnv = makeIsolatedEnv(tmp, { AGY_LOOP_JUDGE: "nudge" });
    const p3 = { conversationId: "conv-sem-3", transcriptPath: tpath };
    writeJsonl(tpath, makeEditFailTurns(4));
    const n1 = await handlePostInvocationAsync(p3, nudgeEnv, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.96, "oscillating_edits", 2.5, 0.96),
    });
    assert.equal(n1.terminationBehavior, undefined);
    assert.equal(n1.injectSteps?.length, 1);
    writeJsonl(tpath, makeEditFailTurns(6));
    const n2 = await handlePostInvocationAsync(p3, nudgeEnv, {
      homeDir: tmp,
      fetchFn: async () => makeDecisionResponse(0.98, "oscillating_edits", 2.7, 0.98),
    });
    assert.deepEqual(n2, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleDispatchAsync strips [auto-resume] on confirmed stall in enforce mode only", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-loop-disp-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    writeJsonl(tpath, makeEditFailTurns(3));
    const sentCommands = [];
    const spawnFn = (_bin, args) => {
      if (args[0] === "agent" && args[1] === "wait") return { status: 0, stdout: "" };
      if (args[0] === "agent" && args[1] === "get") {
        return {
          status: 0,
          stdout: JSON.stringify({ result: { agent: { agent: "agy", agent_status: "idle" } } }),
        };
      }
      if (args[0] === "agent" && args[1] === "read") {
        return { status: 0, stdout: `${"─".repeat(30)}\n> \n${"─".repeat(30)}\n` };
      }
      if (args[0] === "agent" && args[1] === "prompt") {
        sentCommands.push(args[3]);
        return { status: 0, stdout: "" };
      }
      return { status: 0, stdout: "" };
    };
    const baseArgv = [
      "--pane",
      "pane-9",
      "--conv",
      "conv-disp-loop",
      "--transcript",
      tpath,
      "--expected-ckpt",
      "-1",
      "--expected-user-step",
      "1",
      "--command",
      `/compact ${AUTO_RESUME_MARKER} Continue fixing parser test`,
      "--reason",
      "threshold(370000>=360000)",
    ];

    // Shadow mode keeps [auto-resume]
    const shadowEnv = makeIsolatedEnv(tmp, { HERDR_ENV: "1", HERDR_PANE_ID: "pane-9", AGY_LOOP_JUDGE: "shadow" });
    await handleDispatchAsync(baseArgv, shadowEnv, {
      homeDir: tmp,
      sleepFn: () => {},
      spawnFn,
      fetchFn: async () => makeDecisionResponse(0.95, "repeating_same_error", 2.4, 0.95),
    });
    assert.equal(sentCommands.length, 1);
    assert.ok(sentCommands[0].includes(AUTO_RESUME_MARKER));

    // Enforce mode strips [auto-resume] to plain /compact
    const enforceEnv = makeIsolatedEnv(tmp, { HERDR_ENV: "1", HERDR_PANE_ID: "pane-9", AGY_LOOP_JUDGE: "enforce" });
    await handleDispatchAsync(baseArgv, enforceEnv, {
      homeDir: tmp,
      sleepFn: () => {},
      spawnFn,
      fetchFn: async () => makeDecisionResponse(0.95, "repeating_same_error", 2.4, 0.95),
    });
    assert.equal(sentCommands.length, 2);
    assert.equal(sentCommands[1], "/compact");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
