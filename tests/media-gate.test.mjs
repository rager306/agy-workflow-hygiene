import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BULK_MEDIA_COUNT,
  evaluateMediaGate,
  LARGE_MEDIA_BYTES,
  parseMediaGateArgs,
  R8_MULTIMODAL_TOKEN_CLIFF,
} from "../scripts/media-gate.mjs";

test("media-gate enforces R8 deterministic fast paths (high context, bulk/large media, non-media) with zero API calls", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-media-gate-"));
  try {
    const isoEnv = {
      HOME: tmp,
      GEMINI_HOME: path.join(tmp, ".gemini"),
      PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
      AGY_MEDIA_GATE_DECISION: "on",
      GEMINI_API_KEY: "dummy-key",
    };
    let fetchCalls = 0;
    const failFetch = async () => {
      fetchCalls += 1;
      throw new Error("must not call API on deterministic fast paths");
    };

    const nonMedia = await evaluateMediaGate({
      contextTokens: 20_000,
      files: [{ path: "README.md", bytes: 2048 }],
      env: isoEnv,
      homeDir: tmp,
      fetchFn: failFetch,
    });
    assert.equal(nonMedia.action, "skip_non_media");
    assert.equal(nonMedia.usedModel, false);

    const cliff = await evaluateMediaGate({
      contextTokens: R8_MULTIMODAL_TOKEN_CLIFF,
      files: [{ path: "ui.png", bytes: 40_000 }],
      env: isoEnv,
      homeDir: tmp,
      fetchFn: failFetch,
    });
    assert.equal(cliff.action, "delegate_subagent");
    assert.equal(cliff.reason, "high_context_ttft_cliff");

    const bulkFiles = Array.from({ length: BULK_MEDIA_COUNT }, (_, i) => ({ path: `shot-${i}.png`, bytes: 20_000 }));
    const bulk = await evaluateMediaGate({
      contextTokens: 30_000,
      files: bulkFiles,
      env: isoEnv,
      homeDir: tmp,
      fetchFn: failFetch,
    });
    assert.equal(bulk.action, "delegate_subagent");
    assert.equal(bulk.reason, "bulk_or_large_media");

    const large = await evaluateMediaGate({
      contextTokens: 30_000,
      files: [{ path: "huge.webp", bytes: LARGE_MEDIA_BYTES }],
      env: isoEnv,
      homeDir: tmp,
      fetchFn: failFetch,
    });
    assert.equal(large.action, "delegate_subagent");
    assert.equal(large.reason, "bulk_or_large_media");
    assert.equal(fetchCalls, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("media-gate uses gemini-decision-2 in gray zone with 429 cascade and low-confidence fail-safe delegation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-media-gate-api-"));
  try {
    const isoEnv = {
      HOME: tmp,
      GEMINI_HOME: path.join(tmp, ".gemini"),
      PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
      AGY_MEDIA_GATE_DECISION: "on",
      GEMINI_API_KEY: "dummy-key",
    };

    // Disabled by default -> deterministic low-context direct_read, mid-context delegate_subagent
    const offLow = await evaluateMediaGate({
      contextTokens: 40_000,
      files: [{ path: "layout.png", bytes: 50_000 }],
      env: { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent") },
      homeDir: tmp,
    });
    assert.equal(offLow.action, "direct_read");
    assert.equal(offLow.reason, "decision_disabled");

    const offMid = await evaluateMediaGate({
      contextTokens: 110_000,
      files: [{ path: "layout.png", bytes: 50_000 }],
      env: { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent") },
      homeDir: tmp,
    });
    assert.equal(offMid.action, "delegate_subagent");

    // 429 cascade -> gemini-decision-1 + high-confidence direct_read
    const seenModels = [];
    const directRes = await evaluateMediaGate({
      contextTokens: 55_000,
      files: [{ path: "modal.png", bytes: 64_000 }],
      task: "Check spacing on the login modal header",
      env: isoEnv,
      homeDir: tmp,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(init.body);
        seenModels.push(body.model);
        if (body.model === "gemini-decision-2") {
          return { ok: false, status: 429, text: async () => "rate limited" };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                inspection_route: { type: "choice", choice: "direct_read", confidence: 0.88 },
                needs_pixels: { type: "noul", noul: 0.91, confidence: 0.9 },
              },
            }),
        };
      },
    });
    assert.deepEqual(seenModels, ["gemini-decision-2", "gemini-decision-1"]);
    assert.equal(directRes.action, "direct_read");
    assert.equal(directRes.model, "gemini-decision-1");
    assert.equal(directRes.fallbackFrom, "gemini-decision-2");

    // Low-confidence direct_read (< 0.72) -> fail-safe delegate_subagent
    const lowConf = await evaluateMediaGate({
      contextTokens: 60_000,
      files: [{ path: "chart.png", bytes: 64_000 }],
      task: "Inspect chart",
      env: isoEnv,
      homeDir: tmp,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            answers: {
              inspection_route: { type: "choice", choice: "direct_read", confidence: 0.54 },
              needs_pixels: { type: "noul", noul: 0.6, confidence: 0.55 },
            },
          }),
      }),
    });
    assert.equal(lowConf.action, "delegate_subagent");
    assert.equal(lowConf.reason, "low_confidence_delegate");

    // High-confidence text_metadata_sufficient
    const metaOnly = await evaluateMediaGate({
      contextTokens: 45_000,
      files: [{ path: "logo.png", bytes: 12_000 }],
      task: "Verify the logo.png path in manifest",
      env: isoEnv,
      homeDir: tmp,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            answers: {
              inspection_route: { type: "choice", choice: "text_metadata_sufficient", confidence: 0.93 },
              needs_pixels: { type: "noul", noul: 0.08, confidence: 0.94 },
            },
          }),
      }),
    });
    assert.equal(metaOnly.action, "text_metadata_sufficient");

    // Shared decision.json mediaGate.enabled branch + undefined fetch response fails open cleanly
    fs.mkdirSync(path.join(tmp, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".gemini", "config", "decision.json"),
      JSON.stringify({ model: "gemini-decision-2", mediaGate: { enabled: true } }),
      "utf8",
    );
    const cfgEnv = {
      HOME: tmp,
      GEMINI_HOME: path.join(tmp, ".gemini"),
      PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
      GEMINI_API_KEY: "dummy-key",
    };
    const undefFetchRes = await evaluateMediaGate({
      contextTokens: 40_000,
      files: [{ path: "panel.png", bytes: 18_000 }],
      task: "Check spacing",
      env: cfgEnv,
      homeDir: tmp,
      fetchFn: async () => undefined,
    });
    assert.equal(undefFetchRes.action, "direct_read");
    assert.equal(undefFetchRes.reason, "fetch_error");

    // CLI argument parser
    const parsed = parseMediaGateArgs([
      "--tokens",
      "120000",
      "--files",
      "a.png,b.webp",
      "--task",
      "check ui",
      "--json",
    ]);
    assert.equal(parsed.contextTokens, 120_000);
    assert.deepEqual(parsed.files, ["a.png", "b.webp"]);
    assert.equal(parsed.task, "check ui");
    assert.equal(parsed.json, true);
    assert.throws(() => parseMediaGateArgs(["--tokens", "-1"]), /Invalid --tokens/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
