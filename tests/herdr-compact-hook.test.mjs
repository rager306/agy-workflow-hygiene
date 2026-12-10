import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  consumeExplicitRequest,
  DEFAULT_COMPACT_INSTRUCTIONS,
  DISPATCH_COOLDOWN_SECONDS,
  handleDispatch,
  handlePreInvocation,
  handleStop,
  isCompactInput,
  isPromptReadyAndEmpty,
  parseTokenSpec,
  readTranscriptMetrics,
  resolveCompactDelaySec,
  resolveCompactInstructions,
  resolveHardCeiling,
  resolveThreshold,
  sanitizeConvId,
} from "../scripts/herdr-compact-hook.mjs";
import { isWslUncPath, resolveConversationId } from "../scripts/host-compat.mjs";
import { runRequestCompact } from "../skills/compact-seam/scripts/request-compact.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("parseTokenSpec parses K, M, %, off, and raw numbers", () => {
  assert.equal(parseTokenSpec("360K"), 360_000);
  assert.equal(parseTokenSpec("0.5M"), 500_000);
  assert.equal(parseTokenSpec("50%", 1_000_000), 500_000);
  assert.equal(parseTokenSpec("off"), 0);
  assert.equal(parseTokenSpec("0"), 0);
  assert.equal(parseTokenSpec("250000"), 250_000);
  assert.equal(parseTokenSpec("invalid"), null);
});

test("resolveThreshold respects explicit env, AGY_HERDR_CONTEXT_WINDOW clamp, and AGY_CLI_AUTO_COMPACT_OVERRIDE", () => {
  assert.equal(resolveThreshold({}), 360_000);
  assert.equal(resolveThreshold({ AGY_HERDR_AUTO_COMPACT_THRESHOLD: "300K" }), 300_000);
  assert.equal(resolveThreshold({ AGY_HERDR_AUTO_COMPACT_THRESHOLD: "off" }), 0);
  assert.equal(resolveThreshold({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "350K" }), 290_000);
  // Smaller custom context window must clamp default 360K threshold below window (72% = 144K)
  assert.equal(resolveThreshold({ AGY_HERDR_CONTEXT_WINDOW: "200K" }), 144_000);
  assert.equal(
    resolveThreshold({ AGY_HERDR_CONTEXT_WINDOW: "200K", AGY_HERDR_AUTO_COMPACT_THRESHOLD: "180K" }),
    180_000,
  );
});

test("isCompactInput handles raw and <USER_REQUEST> wrapped /compact", () => {
  assert.equal(isCompactInput("/compact"), true);
  assert.equal(isCompactInput("<USER_REQUEST>\n/compact continue next\n</USER_REQUEST>"), true);
  assert.equal(isCompactInput("/compaction"), false);
  assert.equal(isCompactInput("please compact later"), false);
});

test("isPromptReadyAndEmpty detects overlays, drafts, and empty prompts", () => {
  const emptyScreen = [
    "Some output",
    "──────────────────────────────",
    "> Type a message",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(emptyScreen)[0], true);

  const draftScreen = ["──────────────────────────────", "> half typed prompt", "──────────────────────────────"].join(
    "\n",
  );
  assert.equal(isPromptReadyAndEmpty(draftScreen)[0], false);

  const overlayScreen = [
    "──────────────────────────────",
    ">",
    "──────────────────────────────",
    "Allow once  Allow always  esc to cancel",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(overlayScreen)[0], false);

  // Active Swarm/Agent status banner below an empty prompt box must NOT block auto-compact
  const swarmEmptyScreen = [
    "──────────────────────────────",
    "> Type a message",
    "──────────────────────────────",
    "● Swarm(Wave 17A: Legal FTS (proj/0006))",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(swarmEmptyScreen)[0], true);

  const agentEmptyScreen = [
    "──────────────────────────────",
    "> Type a message",
    "──────────────────────────────",
    "● Agent(self: Wave audit)",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(agentEmptyScreen)[0], true);

  const agentDraftScreen = [
    "──────────────────────────────",
    "> hold on",
    "──────────────────────────────",
    "● Agent(self: Wave audit)",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(agentDraftScreen)[0], false);

  // Active Swarm status banner below a real unsent user draft MUST still abort
  const swarmDraftScreen = [
    "──────────────────────────────",
    "> wait do not compact yet",
    "──────────────────────────────",
    "● Swarm(Wave 17A: Legal FTS (proj/0006))",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(swarmDraftScreen)[0], false);

  // If only the Swarm banner frame is visible (e.g., draft pushed bottom rule off-screen), fail CLOSED
  const bannerOnlyScreen = [
    "──────────────────────────────",
    "● Swarm(Wave 17A: Legal FTS (proj/0006))",
    "──────────────────────────────",
    "> user typing draft below banner",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(bannerOnlyScreen)[0], false);
});

test("isWslUncPath detects Windows WSL UNC paths", () => {
  assert.equal(isWslUncPath("\\\\wsl.localhost\\Ubuntu\\workspace\\repo"), true);
  assert.equal(isWslUncPath("\\\\wsl$\\Ubuntu-24.04\\workspace\\repo"), true);
  assert.equal(isWslUncPath("C:\\Users\\example\\repo"), false); // leak-check-ignore
  assert.equal(isWslUncPath("/home/example/repo"), false); // leak-check-ignore
});

test("resolveConversationId falls back to ANTIGRAVITY_SOURCE_METADATA", () => {
  assert.equal(
    resolveConversationId({
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "abc-123" }),
    }),
    "abc-123",
  );
  assert.equal(
    resolveConversationId({ ANTIGRAVITY_CONVERSATION_ID: "direct-1", ANTIGRAVITY_SOURCE_METADATA: "{}" }),
    "direct-1",
  );
});

test("PreInvocation injects Post-Compaction Ledger once per checkpoint (non-Herdr & Herdr)", () => {
  const tmp = makeTempDir("wh-pre-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "/compact" }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 2 }),
      ].join("\n")}\n`,
      "utf8",
    );

    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };
    const payload = {
      invocationNum: 0,
      conversationId: "conv-1",
      transcriptPath: tpath,
      lastUserInput: "continue",
      cwd: tmp,
    };

    const first = handlePreInvocation(payload, env);
    assert.equal(first.injectSteps?.length, 1);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /Post-Compaction State Ledger/);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /non-authorizing context/i);

    // Same checkpoint must not re-inject
    const second = handlePreInvocation(payload, env);
    assert.deepEqual(second, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stop is a no-op outside Herdr and dispatches once inside Herdr on threshold or compact-seam", () => {
  const tmp = makeTempDir("wh-stop-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10000, cache_read_tokens: 360000 }),
      ].join("\n")}\n`,
      "utf8",
    );

    const metrics = readTranscriptMetrics(tpath);
    assert.equal(metrics.active_tokens, 370_000);

    const basePayload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-2",
      transcriptPath: tpath,
      lastUserInput: "work",
    };

    // Outside Herdr (Windows IDE / plain CLI): no dispatch
    const spawned = [];
    handleStop(
      basePayload,
      { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") },
      {
        spawnDispatch: (args) => spawned.push(args),
      },
    );
    assert.equal(spawned.length, 0);

    // Inside Herdr: threshold dispatch fires once, then cooldown suppresses duplicate
    const herdrEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      ANTIGRAVITY_CONVERSATION_ID: "conv-2",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data"),
    };
    handleStop(basePayload, herdrEnv, { nowSec: 1000, spawnDispatch: (args) => spawned.push(args) });
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].includes("/compact"));

    handleStop(basePayload, herdrEnv, { nowSec: 1010, spawnDispatch: (args) => spawned.push(args) });
    assert.equal(spawned.length, 1);

    // Explicit compact-seam request overrides cooldown and passes --continue
    const reqRes = runRequestCompact(["--continue", "Start Wave 3", "--reason", "wave"], herdrEnv);
    assert.equal(reqRes.code, 0);
    handleStop(basePayload, herdrEnv, { nowSec: 1020, spawnDispatch: (args) => spawned.push(args) });
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].includes("/compact Start Wave 3"));

    // Missing/zero requested_at must expire rather than persisting forever
    const reqDir = path.join(herdrEnv.AGY_WORKFLOW_HYGIENE_DATA_DIR, "requests");
    const stateDir = path.join(herdrEnv.AGY_WORKFLOW_HYGIENE_DATA_DIR, "state");
    fs.mkdirSync(reqDir, { recursive: true });
    fs.writeFileSync(
      path.join(reqDir, "conv-no-ts.json"),
      JSON.stringify({ conversation_id: "conv-no-ts", pane_id: "w1:p1", command: "/compact", requested_at: 0 }),
      "utf8",
    );
    assert.equal(consumeExplicitRequest(reqDir, stateDir, "conv-no-ts", "w1:p1", 2000), null);
    assert.equal(fs.existsSync(path.join(reqDir, "conv-no-ts.json")), false);

    // Verify handleStop persisted transcript_cursor and read-only re-read matches without mutating state
    const stateFile = path.join(herdrEnv.AGY_WORKFLOW_HYGIENE_DATA_DIR, "state", "conv-2.json");
    const savedBefore = fs.readFileSync(stateFile, "utf8");
    const savedState = JSON.parse(savedBefore);
    assert.ok(savedState.transcript_cursor && savedState.transcript_cursor.last_scanned_offset > 0);
    const dispatchMetrics = readTranscriptMetrics(tpath, savedState.transcript_cursor);
    assert.equal(dispatchMetrics.last_checkpoint_step, -1);
    assert.equal(dispatchMetrics.last_user_step, 1);
    assert.equal(fs.readFileSync(stateFile, "utf8"), savedBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readTranscriptMetrics preserves last_checkpoint_step beyond 512 KiB and handles incremental appends", () => {
  const tmp = makeTempDir("wh-cursor-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const pad = "x".repeat(4096);
    const lines = [
      JSON.stringify({ type: "USER_INPUT", step_index: 10, content: "/compact" }),
      JSON.stringify({ type: "CHECKPOINT", step_index: 11 }),
    ];
    // Append >600 KiB of post-checkpoint events so CHECKPOINT scrolls past 512 KiB
    for (let i = 12; i < 170; i += 1) {
      lines.push(JSON.stringify({ type: "GENERIC", step_index: i, content: pad }));
    }
    lines.push(JSON.stringify({ type: "USER_INPUT", step_index: 170, content: "next step" }));
    lines.push(
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 171, input_tokens: 5000, cache_read_tokens: 200000 }),
    );
    fs.writeFileSync(tpath, `${lines.join("\n")}\n`, "utf8");

    const full = readTranscriptMetrics(tpath);
    assert.equal(full.last_checkpoint_step, 11);
    assert.equal(full.last_user_step, 170);
    assert.equal(full.active_tokens, 205_000);
    assert.equal(full.planner_turns_since_checkpoint, 1);
    assert.ok(full.next_cursor_state && full.next_cursor_state.last_scanned_offset > 600_000);

    // Append another turn and verify incremental scan matches full scan
    const extra = `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 172, input_tokens: 3000, cache_read_tokens: 210000 })}\n`;
    fs.appendFileSync(tpath, extra, "utf8");

    const inc = readTranscriptMetrics(tpath, full.next_cursor_state);
    assert.equal(inc.last_checkpoint_step, 11);
    assert.equal(inc.last_user_step, 170);
    assert.equal(inc.active_tokens, 213_000);
    assert.equal(inc.planner_turns_since_checkpoint, 2);

    // Unchanged-file re-read with cached cursor preserves all metrics
    const unchanged = readTranscriptMetrics(tpath, inc.next_cursor_state);
    assert.equal(unchanged.last_checkpoint_step, 11);
    assert.equal(unchanged.last_user_step, 170);
    assert.equal(unchanged.active_tokens, 213_000);
    assert.equal(unchanged.planner_turns_since_checkpoint, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readTranscriptMetrics defers partial trailing lines/UTF-8 and resets on truncation", () => {
  const tmp = makeTempDir("wh-partial-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const first = `${JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "start" })}\n`;
    const fullLine = Buffer.from(
      `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 1000, cache_read_tokens: 50000, note: "привет🚀" })}\n`,
      "utf8",
    );
    // Cut right inside a multi-byte UTF-8 sequence before the trailing newline
    const splitAt = fullLine.indexOf(Buffer.from("привет", "utf8")) + 3;
    fs.writeFileSync(tpath, Buffer.concat([Buffer.from(first, "utf8"), fullLine.subarray(0, splitAt)]));

    const m1 = readTranscriptMetrics(tpath);
    assert.equal(m1.last_user_step, 1);
    assert.equal(m1.active_tokens, 0);
    assert.equal(m1.next_cursor_state.last_scanned_offset, Buffer.byteLength(first, "utf8"));

    // Flush the remaining bytes including the newline
    fs.appendFileSync(tpath, fullLine.subarray(splitAt));
    const m2 = readTranscriptMetrics(tpath, m1.next_cursor_state);
    assert.equal(m2.active_tokens, 51_000);
    assert.equal(m2.planner_turns_since_checkpoint, 1);

    // Truncate file to a smaller fresh transcript -> cursor must reset cleanly
    fs.writeFileSync(tpath, `${JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "fresh" })}\n`, "utf8");
    const m3 = readTranscriptMetrics(tpath, m2.next_cursor_state);
    assert.equal(m3.last_checkpoint_step, -1);
    assert.equal(m3.last_user_step, 1);
    assert.equal(m3.last_user_text, "fresh");
    assert.equal(m3.active_tokens, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PreInvocation recovers mid_turn_auto and /compact <continue> checkpoints without stale first-run spam", () => {
  const tmp = makeTempDir("wh-midturn-");
  try {
    const dataDir = path.join(tmp, "data");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };

    // 1. Pre-existing session already past an old checkpoint: first observation seeds silently
    const stalePath = path.join(tmp, "stale.jsonl");
    fs.writeFileSync(
      stalePath,
      `${[
        JSON.stringify({ type: "CHECKPOINT", step_index: 5 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 6, input_tokens: 1000, cache_read_tokens: 40000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const staleRes = handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-stale", transcriptPath: stalePath, lastUserInput: "hi", cwd: tmp },
      env,
    );
    assert.deepEqual(staleRes, {});

    // 2. Active initialized session hits mid_turn_auto compaction + continuation response at invocationNum > 0
    const midPath = path.join(tmp, "mid.jsonl");
    fs.writeFileSync(
      midPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "build feature" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 1000, cache_read_tokens: 100000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    assert.deepEqual(
      handlePreInvocation(
        {
          invocationNum: 0,
          conversationId: "conv-mid",
          transcriptPath: midPath,
          lastUserInput: "build feature",
          cwd: tmp,
        },
        env,
      ),
      {},
    );

    fs.appendFileSync(
      midPath,
      `${[
        JSON.stringify({ type: "CHECKPOINT", step_index: 3 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 4, input_tokens: 20000, cache_read_tokens: 0 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const recovered = handlePreInvocation(
      {
        invocationNum: 3,
        conversationId: "conv-mid",
        transcriptPath: midPath,
        lastUserInput: "build feature",
        cwd: tmp,
      },
      env,
    );
    assert.equal(recovered.injectSteps?.length, 1);
    assert.match(recovered.injectSteps[0].systemMessage.systemMessage, /Post-Compaction State Ledger/);

    // Subsequent tool invocation in the same checkpoint cycle must not re-inject
    assert.deepEqual(
      handlePreInvocation(
        {
          invocationNum: 4,
          conversationId: "conv-mid",
          transcriptPath: midPath,
          lastUserInput: "build feature",
          cwd: tmp,
        },
        env,
      ),
      {},
    );

    // 3. /compact <continue> where lastUserInput is /compact ... and CHECKPOINT landed after it
    // Initialize session first (as in a real session), then append /compact + CHECKPOINT + >360K response
    // with HERDR_ENV=1 to prove warnings are suppressed while Ledger still injects
    const contPath = path.join(tmp, "cont.jsonl");
    fs.writeFileSync(
      contPath,
      `${JSON.stringify({ type: "USER_INPUT", step_index: 9, content: "initial work" })}\n`,
      "utf8",
    );
    assert.deepEqual(
      handlePreInvocation(
        {
          invocationNum: 0,
          conversationId: "conv-cont",
          transcriptPath: contPath,
          lastUserInput: "initial work",
          cwd: tmp,
        },
        { ...env, HERDR_ENV: "1" },
      ),
      {},
    );
    fs.appendFileSync(
      contPath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 10, content: "/compact continue next wave" }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 11 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 12, input_tokens: 15000, cache_read_tokens: 360000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const contRes = handlePreInvocation(
      {
        invocationNum: 1,
        conversationId: "conv-cont",
        transcriptPath: contPath,
        lastUserInput: "/compact continue next wave",
        cwd: tmp,
      },
      { ...env, HERDR_ENV: "1" },
    );
    assert.equal(contRes.injectSteps?.length, 1);
    assert.match(contRes.injectSteps[0].systemMessage.systemMessage, /Post-Compaction State Ledger/);

    // 4. handleStop observing a pre-existing session before first handlePreInvocation must not cause stale Ledger
    const stopFirstPath = path.join(tmp, "stop-first.jsonl");
    fs.writeFileSync(
      stopFirstPath,
      `${[
        JSON.stringify({ type: "CHECKPOINT", step_index: 20 }),
        JSON.stringify({ type: "USER_INPUT", step_index: 21, content: "old work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 22, input_tokens: 1000, cache_read_tokens: 50000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-stop-first",
        transcriptPath: stopFirstPath,
        lastUserInput: "old work",
      },
      { ...env, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" },
      { spawnDispatch: () => {} },
    );
    assert.deepEqual(
      handlePreInvocation(
        {
          invocationNum: 0,
          conversationId: "conv-stop-first",
          transcriptPath: stopFirstPath,
          lastUserInput: "next turn",
          cwd: tmp,
        },
        env,
      ),
      {},
    );

    // 5. Missing/unreadable transcript must not overwrite previously persisted cursor offset
    const stateFile = path.join(dataDir, "state", "conv-mid.json");
    const offsetBefore = JSON.parse(fs.readFileSync(stateFile, "utf8")).transcript_cursor.last_scanned_offset;
    assert.ok(offsetBefore > 0);
    handlePreInvocation(
      {
        invocationNum: 5,
        conversationId: "conv-mid",
        transcriptPath: path.join(tmp, "temporarily-missing.jsonl"),
        lastUserInput: "build feature",
        cwd: tmp,
      },
      env,
    );
    const offsetAfter = JSON.parse(fs.readFileSync(stateFile, "utf8")).transcript_cursor.last_scanned_offset;
    assert.equal(offsetAfter, offsetBefore);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PreInvocation escalates 85% Herdr Context Guard to 100% Soft Boundary cleanly", () => {
  const tmp = makeTempDir("wh-guard-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10000, cache_read_tokens: 300000 }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Non-Herdr at 85% (310K / 360K): silent
    const cliEnv = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "cli") };
    assert.deepEqual(
      handlePreInvocation(
        { invocationNum: 0, conversationId: "conv-g", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
        cliEnv,
      ),
      {},
    );

    // Herdr at 85%: emits compact Context Guard once (with NO protobuf-breaking metadata), then silent on repeat
    const herdrEnv = { HERDR_ENV: "1", AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "herdr") };
    const guard = handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-g", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
      herdrEnv,
    );
    assert.equal(guard.injectSteps?.length, 1);
    assert.match(guard.injectSteps[0].systemMessage.systemMessage, /\[Context Guard\]/);
    assert.equal(guard.injectSteps[0].systemMessage.metadata, undefined);
    assert.deepEqual(
      handlePreInvocation(
        { invocationNum: 1, conversationId: "conv-g", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
        herdrEnv,
      ),
      {},
    );

    // Crossing 100% (365K) in same checkpoint cycle emits Soft Boundary once without duplicating Context Guard
    fs.appendFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, input_tokens: 15000, cache_read_tokens: 350000 })}\n`,
      "utf8",
    );
    const soft = handlePreInvocation(
      { invocationNum: 2, conversationId: "conv-g", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
      herdrEnv,
    );
    assert.equal(soft.injectSteps?.length, 1);
    assert.match(soft.injectSteps[0].systemMessage.systemMessage, /Context Boundary/i);
    assert.equal(soft.injectSteps[0].systemMessage.metadata, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PreInvocation emits once-per-checkpoint soft boundary signal at threshold without duplicating Context Guard", () => {
  const tmp = makeTempDir("wh-soft-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 15000, cache_read_tokens: 350000 }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Herdr surface: soft boundary signal mentions auto-/compact, no duplicate 85% Context Guard
    const herdrEnv = { HERDR_ENV: "1", AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "herdr-data") };
    const firstHerdr = handlePreInvocation(
      { invocationNum: 2, conversationId: "conv-h", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
      herdrEnv,
    );
    assert.equal(firstHerdr.injectSteps?.length, 1);
    assert.match(firstHerdr.injectSteps[0].systemMessage.systemMessage, /Context Boundary/i);
    assert.match(firstHerdr.injectSteps[0].systemMessage.systemMessage, /auto-`\/compact`|Stop/i);

    // Must not fire again on the next invocation in the same checkpoint cycle
    assert.deepEqual(
      handlePreInvocation(
        { invocationNum: 3, conversationId: "conv-h", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
        herdrEnv,
      ),
      {},
    );

    // Non-Herdr surface (IDE/plain CLI): suggests /compact or handoff
    const nonHerdrEnv = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "cli-data") };
    const firstCli = handlePreInvocation(
      { invocationNum: 2, conversationId: "conv-c", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
      nonHerdrEnv,
    );
    assert.equal(firstCli.injectSteps?.length, 1);
    assert.match(firstCli.injectSteps[0].systemMessage.systemMessage, /\/compact/);
    assert.match(firstCli.injectSteps[0].systemMessage.systemMessage, /handoff/i);

    // After a new CHECKPOINT + another 360K crossing, soft boundary fires again for the new cycle
    fs.appendFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "CHECKPOINT", step_index: 3 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 4, input_tokens: 10000, cache_read_tokens: 355000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const secondCycle = handlePreInvocation(
      { invocationNum: 5, conversationId: "conv-h", transcriptPath: tpath, lastUserInput: "work", cwd: tmp },
      herdrEnv,
    );
    assert.equal(secondCycle.injectSteps?.length, 2); // Ledger + new cycle's soft boundary
    assert.match(secondCycle.injectSteps[0].systemMessage.systemMessage, /Post-Compaction State Ledger/);
    assert.match(secondCycle.injectSteps[1].systemMessage.systemMessage, /Context Boundary/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("/compact <continue> re-enables warnings and Stop auto-compact on continuation turns, and Stop retries after cooldown", () => {
  const tmp = makeTempDir("wh-cont-retry-");
  try {
    const tpath = path.join(tmp, "transcript.jsonl");
    const dataDir = path.join(tmp, "data");
    const herdrEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      ANTIGRAVITY_CONVERSATION_ID: "conv-cr",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir,
    };

    // Seed initial turn + /compact continue + checkpoint + 1st continuation response (BOM-prefixed!)
    fs.writeFileSync(
      tpath,
      `\uFEFF${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "start" }),
        JSON.stringify({ type: "USER_INPUT", step_index: 2, content: "/compact continue wave" }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 3 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 4, input_tokens: 15000, cache_read_tokens: 350000 }),
      ].join("\n")}\n`,
      "utf8",
    );

    // 1st turn after /compact continue: warnings stay suppressed (planner_turns_since_checkpoint === 1)
    const first = handlePreInvocation(
      {
        invocationNum: 1,
        conversationId: "conv-cr",
        transcriptPath: tpath,
        lastUserInput: "/compact continue wave",
        cwd: tmp,
      },
      herdrEnv,
    );
    assert.equal(first.injectSteps?.length || 0, 0);

    // 2nd continuation turn (>360K): Soft Boundary warning MUST now re-enable
    fs.appendFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 5, input_tokens: 20000, cache_read_tokens: 360000 })}\n`,
      "utf8",
    );
    const second = handlePreInvocation(
      {
        invocationNum: 2,
        conversationId: "conv-cr",
        transcriptPath: tpath,
        lastUserInput: "/compact continue wave",
        cwd: tmp,
      },
      herdrEnv,
    );
    assert.equal(second.injectSteps?.length, 1);
    assert.match(second.injectSteps[0].systemMessage.systemMessage, /Context Boundary/i);

    // Stop auto-compact MUST also fire on /compact <continue> continuation
    const spawned = [];
    const stopPayload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-cr",
      transcriptPath: tpath,
      lastUserInput: "/compact continue wave",
    };
    handleStop(stopPayload, herdrEnv, { nowSec: 2000, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);

    // Within cooldown: deduped
    handleStop(stopPayload, herdrEnv, { nowSec: 2030, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);

    // After DISPATCH_COOLDOWN_SECONDS elapses on the SAME user_step: retry is allowed
    handleStop(stopPayload, herdrEnv, {
      nowSec: 2000 + DISPATCH_COOLDOWN_SECONDS + 5,
      spawnDispatch: (a) => spawned.push(a),
    });
    assert.equal(spawned.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("consumeExplicitRequest and request-compact handle expiry, pane mismatch, BOM, --cancel, and missing env", () => {
  const tmp = makeTempDir("wh-req-");
  try {
    const dataDir = path.join(tmp, "data");
    const reqDir = path.join(dataDir, "requests");
    const stateDir = path.join(dataDir, "state");
    fs.mkdirSync(reqDir, { recursive: true });

    // Missing conversation ID mentions both env vars
    const noConv = runRequestCompact([], {});
    assert.equal(noConv.code, 1);
    assert.match(noConv.stderr, /ANTIGRAVITY_CONVERSATION_ID/);
    assert.match(noConv.stderr, /ANTIGRAVITY_SOURCE_METADATA/);

    // Missing Herdr env fails cleanly
    const noHerdr = runRequestCompact([], { ANTIGRAVITY_CONVERSATION_ID: "c1" });
    assert.equal(noHerdr.code, 1);

    // Schedule via ANTIGRAVITY_SOURCE_METADATA fallback and cancel
    const metaEnv = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p9",
      ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ conversationId: "c-meta" }),
      AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir,
    };
    assert.equal(runRequestCompact(["--continue", "next"], metaEnv).code, 0);
    const cancelRes = runRequestCompact(["--cancel"], metaEnv);
    assert.equal(cancelRes.code, 0);
    assert.match(cancelRes.stdout, /"status":"cancelled"/);
    assert.match(runRequestCompact(["--cancel"], metaEnv).stdout, /"status":"none"/);

    // Pane mismatch and expired request are ignored & cleaned up
    fs.writeFileSync(
      path.join(reqDir, "c-pane.json"),
      `\uFEFF${JSON.stringify({ pane_id: "other", command: "/compact", requested_at: 1000 })}`,
      "utf8",
    );
    assert.equal(consumeExplicitRequest(reqDir, stateDir, "c-pane", "w1:p9", 1010), null);
    assert.equal(fs.existsSync(path.join(reqDir, "c-pane.json")), false);

    fs.writeFileSync(
      path.join(reqDir, "c-exp.json"),
      JSON.stringify({ pane_id: "w1:p9", command: "/compact", requested_at: 100 }),
      "utf8",
    );
    assert.equal(consumeExplicitRequest(reqDir, stateDir, "c-exp", "w1:p9", 1000), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.4.1 regressions: turn-1 read failure does not emit stale ledger, Stop preserves request file for dispatch, and AGY_HERDR_CONTEXT_WINDOW + sanitizeConvId work", () => {
  const tmp = makeTempDir("wh-v241-");
  try {
    const dataDir = path.join(tmp, "data");
    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir };

    // 1. AGY_HERDR_CONTEXT_WINDOW override & sanitizeConvId traversal guard
    assert.equal(
      resolveThreshold({ AGY_HERDR_CONTEXT_WINDOW: "2M", AGY_HERDR_AUTO_COMPACT_THRESHOLD: "25%" }),
      500_000,
    );
    assert.equal(sanitizeConvId("../escape"), "");
    assert.equal(sanitizeConvId("abc/def"), "");
    assert.equal(sanitizeConvId("conv-123"), "conv-123");

    // 2. Turn-1 read failure (missing transcript) must NOT set pre_invocation_seen=true
    const tp = path.join(tmp, "delayed.jsonl");
    assert.deepEqual(
      handlePreInvocation(
        { invocationNum: 0, conversationId: "conv-delay", transcriptPath: tp, lastUserInput: "hi", cwd: tmp },
        env,
      ),
      {},
    );
    // Now transcript appears with an old checkpoint + post-checkpoint turn -> turn 2 must seed silently (no stale ledger)
    fs.writeFileSync(
      tp,
      `${[
        JSON.stringify({ type: "CHECKPOINT", step_index: 5 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 6, input_tokens: 1000, cache_read_tokens: 20000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    assert.deepEqual(
      handlePreInvocation(
        { invocationNum: 1, conversationId: "conv-delay", transcriptPath: tp, lastUserInput: "hi", cwd: tmp },
        env,
      ),
      {},
    );

    // 3. handleStop keeps request file on disk and passes --request-file to detached dispatch
    const herdrEnv = {
      ...env,
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      ANTIGRAVITY_CONVERSATION_ID: "conv-keep-req",
    };
    assert.equal(runRequestCompact(["--continue", "next step"], herdrEnv).code, 0);
    const reqPath = path.join(dataDir, "requests", "conv-keep-req.json");
    assert.equal(fs.existsSync(reqPath), true);

    const spawned = [];
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-keep-req",
        transcriptPath: tp,
        lastUserInput: "work",
      },
      herdrEnv,
      { nowSec: Date.now() / 1000, spawnDispatch: (a) => spawned.push(a) },
    );
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].includes("--request-file"), "dispatch must receive --request-file");
    assert.equal(fs.existsSync(reqPath), true, "request file must remain on disk until dispatch succeeds");

    // Manual /compact turn (transcript records USER_INPUT /compact at step 7) clears any lingering compact-seam request
    fs.appendFileSync(tp, `${JSON.stringify({ type: "USER_INPUT", step_index: 7, content: "/compact" })}\n`, "utf8");
    handleStop(
      {
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        conversationId: "conv-keep-req",
        transcriptPath: tp,
        lastUserInput: "/compact",
      },
      herdrEnv,
      { nowSec: Date.now() / 1000, spawnDispatch: (a) => spawned.push(a) },
    );
    assert.equal(fs.existsSync(reqPath), false, "manual /compact turn must clear stale request file");

    // 4. handlePreInvocation uses workspacePaths[0] when cwd is omitted
    const gitRepo = path.join(tmp, "ws-repo");
    fs.mkdirSync(gitRepo, { recursive: true });
    spawnSync("git", ["init", "-q", "-b", "feat/ws-ledger", gitRepo], { encoding: "utf8" });
    spawnSync(
      "git",
      [
        "-C",
        gitRepo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { encoding: "utf8" },
    );
    const wsTp = path.join(tmp, "ws-ledger.jsonl");
    fs.writeFileSync(
      wsTp,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "start" }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 2 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const wsRes = handlePreInvocation(
      {
        invocationNum: 0,
        conversationId: "conv-ws-paths",
        transcriptPath: wsTp,
        lastUserInput: "continue",
        workspacePaths: ["\\\\wsl$\\Ubuntu\\ignored", gitRepo],
      },
      env,
    );
    assert.equal(wsRes.injectSteps?.length, 1);
    assert.match(wsRes.injectSteps[0].systemMessage.systemMessage, /feat\/ws-ledger/);
    assert.equal(
      wsRes.injectSteps[0].systemMessage.metadata,
      undefined,
      "injectSteps systemMessage must omit metadata (agy >= 1.5.25 Go protobuf panic regression)",
    );
    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    const hookLog = fs.readFileSync(path.join(dataDir, "state", "hook.log"), "utf8");
    assert.ok(
      hookLog.includes(`[workflow-hygiene@${manifestVer}]`),
      "hook.log entries must include [workflow-hygiene@<version>] tag",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.10.0: Herdr compact instructions, cache-aware delay, hard ceiling bypass, and compact-seam --instructions", () => {
  const tmp = makeTempDir("wh-v210-");
  try {
    assert.equal(resolveCompactInstructions({}), "");
    assert.equal(resolveCompactInstructions({ AGY_HERDR_COMPACT_INSTRUCTIONS: "on" }), DEFAULT_COMPACT_INSTRUCTIONS);
    assert.equal(resolveCompactInstructions({ AGY_HERDR_COMPACT_INSTRUCTIONS: "Focus on tests" }), "Focus on tests");
    assert.equal(resolveCompactDelaySec({}), 0);
    assert.equal(resolveCompactDelaySec({ AGY_HERDR_COMPACT_DELAY_SEC: "240" }), 240);
    assert.equal(resolveHardCeiling({}), 650_000);
    assert.equal(resolveHardCeiling({ AGY_HERDR_HARD_CEILING: "500K" }), 500_000);

    const dataDir = path.join(tmp, "data");
    const tpath = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10_000, cache_read_tokens: 400_000 }),
      ].join("\n")}\n`,
      "utf8",
    );

    const spawned = [];
    const env = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p5",
      ANTIGRAVITY_CONVERSATION_ID: "conv-v210",
      AGY_WORKFLOW_HYGIENE_DATA_DIR: dataDir,
      AGY_HERDR_COMPACT_DELAY_SEC: "240",
      AGY_HERDR_COMPACT_INSTRUCTIONS: "on",
    };
    const payload = {
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-v210",
      transcriptPath: tpath,
      lastUserInput: "work",
    };
    handleStop(payload, env, { nowSec: 5000, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].includes("--delay-sec"));
    assert.equal(spawned[0][spawned[0].indexOf("--delay-sec") + 1], "240");
    assert.ok(spawned[0].some((x) => x.startsWith("/compact Compact without calling any tools.")));

    // Duplicate Stop at +150s (< 240s + 15s delayed cooldown) MUST be suppressed
    handleStop(payload, env, { nowSec: 5150, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 1, "Delayed cooldown must prevent stacking duplicate sleeping workers");

    // Crossing hard ceiling (>= 650K) overrides delayed cooldown immediately and bumps dispatch-gen
    fs.appendFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, input_tokens: 10_000, cache_read_tokens: 660_000 })}\n`,
      "utf8",
    );
    handleStop(payload, env, { nowSec: 5160, spawnDispatch: (a) => spawned.push(a) });
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].includes("--delay-sec"), false);
    assert.ok(spawned[1].some((x) => x.includes("hard-ceiling(")));

    // Earlier sleeping worker (gen=1) must abort immediately during delay because gen bumped to 2
    const supersededRc = handleDispatch(spawned[0].slice(2), env, { sleepFn: () => {} });
    assert.equal(supersededRc, 0);
    const dispatchLog = fs.readFileSync(path.join(dataDir, "state", "dispatch.log"), "utf8");
    assert.match(dispatchLog, /superseded_during_delay\(gen=1\)/);

    // A delayed worker whose user sends a new turn mid-delay must also abort cleanly
    const abortData = path.join(tmp, "data-abort");
    const abortTp = path.join(tmp, "abort-t.jsonl");
    fs.writeFileSync(
      abortTp,
      `${[
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10_000, cache_read_tokens: 400_000 }),
      ].join("\n")}\n`,
      "utf8",
    );
    const abortEnv = { ...env, AGY_WORKFLOW_HYGIENE_DATA_DIR: abortData, AGY_HERDR_COMPACT_DELAY_SEC: "20" };
    const abortSpawned = [];
    handleStop({ ...payload, conversationId: "conv-abort", transcriptPath: abortTp }, abortEnv, {
      nowSec: 6000,
      spawnDispatch: (a) => abortSpawned.push(a),
    });
    assert.equal(abortSpawned.length, 1);
    let ticks = 0;
    handleDispatch(abortSpawned[0].slice(2), abortEnv, {
      sleepFn: () => {
        ticks += 1;
        if (ticks === 1) {
          fs.appendFileSync(
            abortTp,
            `${JSON.stringify({ type: "USER_INPUT", step_index: 3, content: "keep going" })}\n`,
            "utf8",
          );
        }
      },
    });
    assert.equal(ticks, 1);
    assert.match(fs.readFileSync(path.join(abortData, "state", "dispatch.log"), "utf8"), /aborted_during_delay\(20s\)/);

    // compact-seam --instructions appends default instructions cleanly
    const reqRes = runRequestCompact(["--instructions", "--reason", "seam"], env);
    assert.equal(reqRes.code, 0);
    const parsedReq = JSON.parse(reqRes.stdout);
    assert.match(parsedReq.command, /^\/compact Compact without calling any tools\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
