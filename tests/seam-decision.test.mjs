import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  extractPreCheckpointContext,
  handleDispatchAsync,
  handleStop,
  rescuePreCheckpointConstraints,
} from "../scripts/herdr-compact-hook.mjs";
import {
  evaluateSeamDecision,
  extractRecentSeamTail,
  redactForDecision,
  resolveSeamDecisionEnabled,
  resolveSeamMinTokens,
  resolveSeamThreshold,
} from "../scripts/seam-decision.mjs";

function makeTempEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-seam-"));
  const dataDir = path.join(tmp, "plugin_data");
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    tmp,
    env: {
      HOME: tmp,
      GEMINI_HOME: path.join(tmp, ".gemini"),
      PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
      HERDR_ENV: "1",
      HERDR_PANE_ID: "pane-42",
      PLUGIN_DATA: dataDir,
      AGY_HERDR_SEAM_DECISION: "on",
      AGY_HERDR_SEAM_MIN_TOKENS: "250K",
      AGY_HERDR_AUTO_COMPACT_THRESHOLD: "360K",
      GEMINI_API_KEY: "dummy-gemini-key",
    },
  };
}

function writeTranscript(filePath, rows) {
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

test("seam-decision resolvers and secret redaction enforce safe opt-in defaults", () => {
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-seam-iso-"));
  const isoEnv = {
    HOME: isoHome,
    GEMINI_HOME: path.join(isoHome, ".gemini"),
    PI_CODING_AGENT_DIR: path.join(isoHome, ".omp", "agent"),
  };
  try {
    assert.equal(resolveSeamDecisionEnabled(isoEnv, { homeDir: isoHome }), false);
    assert.equal(
      resolveSeamDecisionEnabled({ ...isoEnv, AGY_HERDR_SEAM_DECISION: "off" }, { homeDir: isoHome }),
      false,
    );
    assert.equal(resolveSeamDecisionEnabled({ ...isoEnv, AGY_HERDR_SEAM_DECISION: "on" }, { homeDir: isoHome }), true);
    assert.equal(resolveSeamThreshold(isoEnv, { homeDir: isoHome }), 0.85);
    assert.equal(resolveSeamThreshold({ ...isoEnv, AGY_HERDR_SEAM_THRESHOLD: "0.9" }, { homeDir: isoHome }), 0.9);
    assert.equal(resolveSeamThreshold({ ...isoEnv, AGY_HERDR_SEAM_THRESHOLD: "0.2" }, { homeDir: isoHome }), 0.85);
    assert.equal(
      resolveSeamMinTokens(isoEnv, 360_000, () => 250_000, 1_048_576, { homeDir: isoHome }),
      250_000,
    );
    assert.equal(
      resolveSeamMinTokens(isoEnv, 200_000, () => 250_000, 1_048_576, { homeDir: isoHome }),
      0,
      "Must disable when seamMin >= threshold",
    );

    const fakeTok = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("");
    const redacted = redactForDecision(`key=GEMINI_API_KEY=secretvalue123456 and ${fakeTok}`);
    assert.equal(redacted.includes(fakeTok), false);
    assert.equal(redacted.includes("secretvalue123456"), false);
  } finally {
    fs.rmSync(isoHome, { recursive: true, force: true });
  }
});

test("handleStop spawns --seam-check worker only in 250K-360K gray zone when opted in with GEMINI_API_KEY", () => {
  const { tmp, env } = makeTempEnv();
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    writeTranscript(tpath, [
      { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Finish feature X</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 280_000, content: "Feature X finished and verified." },
    ]);

    const payload = {
      conversationId: "conv-seam-1",
      transcriptPath: tpath,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "Finish feature X",
    };

    // Opt-in disabled -> no spawn at 280K
    const spawnedOff = [];
    handleStop(
      payload,
      { ...env, AGY_HERDR_SEAM_DECISION: "off" },
      {
        nowSec: 1000,
        spawnDispatch: (a) => spawnedOff.push(a),
      },
    );
    assert.equal(spawnedOff.length, 0);

    // Missing GEMINI_API_KEY -> no spawn at 280K
    const spawnedNoKey = [];
    handleStop(
      payload,
      { ...env, GEMINI_API_KEY: "" },
      {
        nowSec: 1000,
        spawnDispatch: (a) => spawnedNoKey.push(a),
      },
    );
    assert.equal(spawnedNoKey.length, 0);

    // Opted in + key present -> spawns detached dispatch with --seam-check 1
    const spawned = [];
    handleStop(payload, env, { nowSec: 1000, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);
    const seamIdx = spawned[0].indexOf("--seam-check");
    assert.ok(seamIdx > 0);
    assert.equal(spawned[0][seamIdx + 1], "1");

    // Cooldown prevents duplicate seam-check on same turn
    handleStop(payload, env, { nowSec: 1030, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);

    // Threshold escalation (>=360K on same turn within 120s) MUST NOT be blocked by prior gray-zone seam-check
    writeTranscript(tpath, [
      { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Finish feature X</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 370_000, content: "Context crossed threshold." },
    ]);
    handleStop(payload, env, { nowSec: 1040, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 2, "Threshold escalation must bypass prior seam-only cooldown");
    assert.equal(spawned[1].includes("--seam-check"), false);

    // read_file output containing error-like text must NOT become a fake [tool_error]
    const readTp = path.join(tmp, "read-file-err.jsonl");
    writeTranscript(readTp, [
      { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Inspect test fixture</USER_REQUEST>" },
      {
        type: "GENERIC",
        step_index: 2,
        status: "DONE",
        content: "Showing lines 1-5 of 5\nCommand exited with code 1\nAssertionError",
      },
      { type: "PLANNER_RESPONSE", step_index: 3, content: "Reviewed fixture." },
    ]);
    const readTail = extractRecentSeamTail(readTp);
    assert.equal(readTail.includes("[tool_error"), false, "read_file output must not trigger fake [tool_error]");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleDispatchAsync holds mid-debug seams, approves clean seams, and fails open on API errors", async () => {
  const { tmp, env } = makeTempEnv();
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const fakeKey = ["AIza", "SyDummyKeyForSeamUnitTest1234567890"].join("");
    writeTranscript(tpath, [
      { type: "USER_INPUT", step_index: 1, content: `<USER_REQUEST>Ship v2 with ${fakeKey}</USER_REQUEST>` },
      { type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 290_000, content: "All tests passed and pushed." },
    ]);

    const tail = extractRecentSeamTail(tpath);
    assert.equal(tail.includes(fakeKey), false, "extractRecentSeamTail must redact secrets");
    assert.match(tail, /All tests passed and pushed/);

    const payload = {
      conversationId: "conv-seam-2",
      transcriptPath: tpath,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "Ship v2",
    };

    const spawned = [];
    handleStop(payload, env, { nowSec: 2000, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);
    const dispatchArgs = spawned[0].slice(2);

    // 1. Hold on low probability (mid-debug p=0.12)
    let approvedCalls = 0;
    await handleDispatchAsync(dispatchArgs, env, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ answers: { clean_seam: { type: "noul", noul: 0.12, confidence: 0.88 } } }),
      }),
      onApprovedDispatch: () => {
        approvedCalls += 1;
        return 0;
      },
    });
    assert.equal(approvedCalls, 0);

    // 2. Fail open on HTTP 500
    await handleDispatchAsync(dispatchArgs, env, {
      fetchFn: async () => ({ ok: false, status: 500, text: async () => "boom" }),
      onApprovedDispatch: () => {
        approvedCalls += 1;
        return 0;
      },
    });
    assert.equal(approvedCalls, 0);

    // 3. Approve on clean milestone (p=0.94 >= 0.85) and rewrite --reason
    let approvedArgs = null;
    await handleDispatchAsync(dispatchArgs, env, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            answers: { clean_seam: { type: "noul", noul: 0.94, confidence: 0.94 } },
            usage: { total_input_tokens: 550 },
          }),
      }),
      onApprovedDispatch: (nextArgv) => {
        approvedCalls += 1;
        approvedArgs = nextArgv;
        return 0;
      },
    });
    assert.equal(approvedCalls, 1);
    const rIdx = approvedArgs.indexOf("--reason");
    assert.match(approvedArgs[rIdx + 1], /^seam-decision\(p=0\.94,>=0\.85/);

    // 4. Direct evaluateSeamDecision check with prompt block
    const blocked = await evaluateSeamDecision(tpath, env, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ prompt_feedback: { block_reason: "SAFETY" }, answers: {} }),
      }),
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.approved, false);

    // 5. v2.12.0 3-question gemini-decision-2 batch: debugging_error vetoes approval even if clean_seam >= threshold
    let capturedBody = null;
    const vetoed = await evaluateSeamDecision(tpath, env, {
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                clean_seam: { type: "noul", noul: 0.9, confidence: 0.9 },
                compaction_urgency: { type: "score", score: 0.8, confidence: 0.72 },
                active_phase: {
                  type: "choice",
                  choice: "debugging_error",
                  probabilities: { debugging_error: 0.85 },
                  confidence: 0.85,
                },
              },
              usage: { total_input_tokens: 720 },
            }),
        };
      },
    });
    assert.equal(capturedBody.model, "gemini-decision-2");
    assert.ok(capturedBody.questions.active_phase?.criteria?.debugging_error);
    assert.equal(capturedBody.questions.compaction_urgency?.type, "score");
    assert.equal(vetoed.ok, true);
    assert.equal(vetoed.approved, false);
    assert.equal(vetoed.status, "hold_debugging");
    assert.equal(vetoed.activePhase, "debugging_error");

    // 6. Shared ~/.gemini/config/decision.json enables seamDecision without AGY_HERDR_SEAM_DECISION env
    const geminiHome = path.join(tmp, ".gemini");
    fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(geminiHome, "config", "decision.json"),
      JSON.stringify({
        enabled: true,
        model: "gemini-decision-2",
        apiKeyEnv: "CUSTOM_SEAM_KEY",
        seamDecision: { enabled: true, threshold: 0.88, minTokens: "260K" },
      }),
      "utf8",
    );
    const cfgEnv = { GEMINI_HOME: geminiHome, HOME: tmp, CUSTOM_SEAM_KEY: "dummy-seam-key" };
    assert.equal(resolveSeamDecisionEnabled(cfgEnv, { homeDir: tmp }), true);
    assert.equal(resolveSeamThreshold(cfgEnv, { homeDir: tmp }), 0.88);

    // 7. v2.14.0: 429 on gemini-decision-2 cascades automatically to gemini-decision-1
    const modelsTried = [];
    const cascaded = await evaluateSeamDecision(tpath, cfgEnv, {
      homeDir: tmp,
      fetchFn: async (_url, init) => {
        const b = JSON.parse(init.body);
        modelsTried.push(b.model);
        if (b.model === "gemini-decision-2") {
          return { ok: false, status: 429, text: async () => "quota" };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                clean_seam: { type: "noul", noul: 0.92, confidence: 0.92 },
                compaction_urgency: { type: "score", score: 2.5, confidence: 0.85 },
                active_phase: { type: "choice", choice: "verified_milestone", confidence: 0.9 },
              },
            }),
        };
      },
    });
    assert.deepEqual(modelsTried, ["gemini-decision-2", "gemini-decision-1"]);
    assert.equal(cascaded.ok, true);
    assert.equal(cascaded.model, "gemini-decision-1");
    assert.equal(cascaded.fallbackFrom, "gemini-decision-2");

    // 8. v2.14.0: rescuePreCheckpointConstraints recovers exact omitted bans, ports, and numeric limits
    const rescued = rescuePreCheckpointConstraints(
      [
        {
          role: "user",
          text: "Never disable analytics MCP for demo-app. Keep timeout at 2200 ms on port 8765 and chmod 0600.",
        },
        { role: "assistant", text: "Routine status update without constraints." },
      ],
      "Summary: completed cleanup and verified tests.",
    );
    assert.ok(rescued.length >= 1);
    assert.ok(rescued.some((r) => r.includes("8765") || r.includes("analytics")));
    const alreadyCovered = rescuePreCheckpointConstraints(
      [{ role: "user", text: "Keep timeout at 2200 ms on port 8765." }],
      "Keep timeout at 2200 ms on port 8765.",
    );
    assert.equal(alreadyCovered.length, 0);

    const rescueTp = path.join(tmp, "rescue-transcript.jsonl");
    writeTranscript(rescueTp, [
      {
        type: "USER_INPUT",
        step_index: 1,
        content: "<USER_REQUEST>Never push to main directly. Keep worker cap at 4 workers.</USER_REQUEST>",
      },
      { type: "CHECKPOINT", step_index: 2, content: "Summary: updated docs." },
    ]);
    const preCtx = extractPreCheckpointContext(rescueTp, 2, tmp);
    assert.ok(preCtx.rescuedConstraints.length >= 1);
    assert.ok(preCtx.rescuedConstraints.some((r) => /4 workers|Never push/.test(r)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
