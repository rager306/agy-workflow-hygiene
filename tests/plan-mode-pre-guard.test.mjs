import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveConvState } from "../scripts/herdr-metrics.mjs";
import { handlePlanModePreToolUse } from "../scripts/plan-mode-pre-guard.mjs";

test("plan-mode PreToolUse guard allows below threshold, asks at >=150K, and fails open cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-plan-pre-"));
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };

    // 1. Missing transcript & other tools -> explicit allow
    assert.deepEqual(handlePlanModePreToolUse({ toolCall: { name: "run_command" } }, env), { decision: "allow" });
    assert.deepEqual(handlePlanModePreToolUse({ toolCall: { name: "enter_plan_mode" } }, env), { decision: "allow" });

    // 2. Below 150K -> explicit allow
    fs.writeFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 90_000 })}\n`,
      "utf8",
    );
    assert.deepEqual(handlePlanModePreToolUse({ toolCall: { name: "enter_plan_mode" }, transcriptPath: tpath }, env), {
      decision: "allow",
    });

    // 3. >= 150K -> decision: "ask" with cache-warmth reason
    fs.writeFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 25_000, cache_read_tokens: 175_000 })}\n`,
      "utf8",
    );
    const ask = handlePlanModePreToolUse({ toolCall: { name: "enter_plan_mode" }, transcriptPath: tpath }, env);
    assert.equal(ask.decision, "ask");
    assert.match(ask.reason, /Cache-Warmth Guard/);
    assert.match(ask.reason, /200K/);

    // 4. Disabled via env -> explicit allow
    assert.deepEqual(
      handlePlanModePreToolUse(
        { toolCall: { name: "enter_plan_mode" }, transcriptPath: tpath },
        { ...env, AGY_PLAN_MODE_GUARD: "0" },
      ),
      { decision: "allow" },
    );

    // 5. Post-checkpoint reset -> explicit allow even if stale transcript_cursor state exists on disk
    const stateDir = path.join(tmp, "data", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    saveConvState(stateDir, "conv-saved-1", { transcript_cursor: { active_tokens: 185_000 } });
    fs.appendFileSync(tpath, `${JSON.stringify({ type: "CHECKPOINT", step_index: 99 })}\n`, "utf8");
    assert.deepEqual(
      handlePlanModePreToolUse(
        { conversationId: "conv-saved-1", toolCall: { name: "enter_plan_mode" }, transcriptPath: tpath },
        env,
      ),
      { decision: "allow" },
    );

    // 6. Falls back to persisted transcript_cursor.active_tokens when transcriptPath is omitted
    const fromState = handlePlanModePreToolUse(
      { conversationId: "conv-saved-1", toolCall: { name: "enter_plan_mode" } },
      env,
    );
    assert.equal(fromState.decision, "ask");
    assert.match(fromState.reason, /185K/);

    // 7. Subagent payload without conversationId must NOT inherit parent saved tokens
    assert.deepEqual(
      handlePlanModePreToolUse(
        { parentConversationId: "conv-saved-1", isSubagent: true, toolCall: { name: "enter_plan_mode" } },
        env,
      ),
      { decision: "allow" },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
