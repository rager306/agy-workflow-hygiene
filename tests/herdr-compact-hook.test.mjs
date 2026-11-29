import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  handlePreInvocation,
  handleStop,
  isCompactInput,
  isPromptReadyAndEmpty,
  parseTokenSpec,
  readTranscriptMetrics,
  resolveThreshold,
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

test("resolveThreshold respects explicit env and AGY_CLI_AUTO_COMPACT_OVERRIDE", () => {
  assert.equal(resolveThreshold({}), 360_000);
  assert.equal(resolveThreshold({ AGY_HERDR_AUTO_COMPACT_THRESHOLD: "300K" }), 300_000);
  assert.equal(resolveThreshold({ AGY_HERDR_AUTO_COMPACT_THRESHOLD: "off" }), 0);
  assert.equal(resolveThreshold({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "350K" }), 290_000);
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

  const draftScreen = [
    "──────────────────────────────",
    "> half typed prompt",
    "──────────────────────────────",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(draftScreen)[0], false);

  const overlayScreen = [
    "──────────────────────────────",
    ">",
    "──────────────────────────────",
    "Allow once  Allow always  esc to cancel",
  ].join("\n");
  assert.equal(isPromptReadyAndEmpty(overlayScreen)[0], false);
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
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "/compact" }),
        JSON.stringify({ type: "CHECKPOINT", step_index: 2 }),
      ].join("\n") + "\n",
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
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "work" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, input_tokens: 10000, cache_read_tokens: 360000 }),
      ].join("\n") + "\n",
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
    let spawned = [];
    handleStop(basePayload, { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") }, {
      spawnDispatch: (args) => spawned.push(args),
    });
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
