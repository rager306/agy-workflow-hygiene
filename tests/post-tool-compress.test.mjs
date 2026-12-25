import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  classifyOutputKind,
  compressToolResult,
  DEFAULT_MAX_CHARS,
  handlePostToolUse,
  handlePostToolUseAsync,
} from "../scripts/post-tool-compress.mjs";

test("handlePostToolUse passes through short outputs, missing result, non-run_command, and disabled env", () => {
  assert.deepEqual(handlePostToolUse({ toolCall: { name: "run_command" } }), {});
  assert.deepEqual(handlePostToolUse({ toolCall: { name: "run_command" }, result: "short output" }), {});
  assert.deepEqual(
    handlePostToolUse({ toolCall: { name: "read_file" }, result: "x".repeat(25_000) }),
    {},
    "Must not compress read_file outputs",
  );
  assert.deepEqual(
    handlePostToolUse(
      { toolCall: { name: "run_command" }, result: "line\n".repeat(4000) },
      { AGY_POSTTOOL_COMPRESS: "0" },
    ),
    {},
  );
});

test("handlePostToolUse compresses oversized run_command output, preserves diagnostics, and spills full log", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wh-posttool-"));
  try {
    const lines = [];
    for (let i = 1; i <= 400; i += 1) {
      if (i === 180) lines.push("error[E0425]: cannot find value `foo` in this scope");
      else if (i === 240) lines.push("test result: FAILED. 12 passed; 1 failed");
      else lines.push(`compiling crate module_${i} -- verbose trace payload ${"a".repeat(55)}`);
    }
    const raw = lines.join("\n");
    const out = handlePostToolUse(
      {
        conversationId: "conv-12345678",
        stepIdx: 42,
        toolCall: { name: "run_command", args: { CommandLine: "cargo test" } },
        result: raw,
      },
      { AGY_POSTTOOL_MAX_CHARS: "4000", AGY_POSTTOOL_SPILL_DIR: tmpDir },
    );

    assert.equal(typeof out.overwriteResult, "string");
    assert.ok(out.overwriteResult.length < raw.length * 0.5);
    assert.match(out.overwriteResult, /Compressed by workflow-hygiene@/);
    assert.match(out.overwriteResult, /L180: error\[E0425\]/);
    assert.match(out.overwriteResult, /L240: test result: FAILED/);
    assert.match(out.overwriteResult, /Full log:/);

    const spills = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".log"));
    assert.equal(spills.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, spills[0]), "utf8"), raw);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("compressToolResult handles giant single-line payloads without throwing", () => {
  const giant = `{"start":true,"data":"${"x".repeat(20_000)}","end":true}`;
  const out = compressToolResult(giant, { maxChars: 4000 });
  assert.equal(typeof out, "string");
  assert.ok(out.length < 4000);
  assert.match(out, /\[JSON skeleton\]/);
  assert.match(out, /chars omitted/);
  assert.match(out, /"start":\s*true/);
  assert.match(out, /"end":\s*true/);
});

test("classifyOutputKind and kind-aware compression handle JSON, diff, markdown, and unclosed code fences", () => {
  assert.equal(classifyOutputKind('{"ok":true}'), "json");
  assert.equal(classifyOutputKind("diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b"), "diff");
  assert.equal(classifyOutputKind("# H1\n\n## H2\n\n### H3\ntext"), "markdown");
  assert.equal(classifyOutputKind("plain log line\nanother line"), "log");

  // 1. Nested JSON payload preserves priority keys & array counts
  const bigJson = JSON.stringify({
    items: Array.from({ length: 120 }, (_, i) => ({ id: i, payload: "v".repeat(120) })),
    status: "failed",
    error: "schema mismatch on item 42",
    total: 120,
  });
  const jsonOut = compressToolResult(bigJson, { maxChars: 3000 });
  assert.equal(typeof jsonOut, "string");
  assert.match(jsonOut, /\[JSON skeleton\]/);
  assert.match(jsonOut, /"error":\s*"schema mismatch on item 42"/);
  assert.match(jsonOut, /"status":\s*"failed"/);
  assert.match(jsonOut, /\+117 more items/);

  // 2. Unified diff digest preserves per-file headers and +/- counts across middle files
  const diffParts = [];
  for (let i = 1; i <= 12; i += 1) {
    diffParts.push(
      `diff --git a/src/file${i}.mjs b/src/file${i}.mjs`,
      `--- a/src/file${i}.mjs`,
      `+++ b/src/file${i}.mjs`,
      `@@ -1,3 +1,5 @@`,
      `-const old${i} = "${"o".repeat(120)}";`,
      `+const next${i} = "${"n".repeat(120)}";`,
      `+const extra${i} = "${"e".repeat(120)}";`,
      ...Array.from({ length: 20 }, (_, j) => ` context_${i}_${j} ${"c".repeat(60)}`),
    );
  }
  const diffOut = compressToolResult(diffParts.join("\n"), { maxChars: 4000 });
  assert.equal(typeof diffOut, "string");
  assert.match(diffOut, /\[Diff digest: 12 file\(s\)\]/);
  assert.match(diffOut, /diff --git a\/src\/file6\.mjs b\/src\/file6\.mjs \(\+2\/-1\)/);

  // 3. Markdown outline closes dangling code fences in Head
  const mdLines = [
    "# Top Heading",
    "```js",
    ...Array.from({ length: 80 }, (_, i) => `const line${i} = "${"m".repeat(90)}";`),
    "```",
    "## Middle Section",
    "### Details",
    "#### Appendix",
    ...Array.from({ length: 60 }, (_, i) => `- item ${i}: ${"d".repeat(80)}`),
  ];
  const mdOut = compressToolResult(mdLines.join("\n"), { maxChars: 3000 });
  assert.equal(typeof mdOut, "string");
  assert.match(mdOut, /\[Markdown outline \(4 headings\)\]/);
  const headSection = mdOut.split("[Tail]")[0];
  const fenceCount = (headSection.match(/^```/gm) || []).length;
  assert.equal(fenceCount % 2, 0, "Markdown Head section must close dangling code fences");

  // 4. TAP test output with >=3 `# ` lines & `not ok 1` MUST stay "log" and preserve middle diagnostics
  const tapLines = [
    "TAP version 13",
    "# Subtest: suite A",
    "# tests 200",
    ...Array.from({ length: 120 }, (_, i) => `ok ${i + 1} - passing case ${"p".repeat(50)}`),
    "not ok 121 - critical failure in middle",
    ...Array.from({ length: 120 }, (_, i) => `ok ${i + 122} - passing case ${"q".repeat(50)}`),
    "# pass 239",
    "# fail 1",
  ];
  const tapRaw = tapLines.join("\n");
  assert.equal(classifyOutputKind(tapRaw), "log");
  const tapOut = compressToolResult(tapRaw, { maxChars: 3000 });
  assert.match(tapOut, /not ok 121 - critical failure in middle/);

  // 5. Tail starting mid-code-block with only a closing fence must stay balanced (no dangling open fence)
  const fencedLog = [
    ...Array.from({ length: 60 }, (_, i) => `setup line ${i}: ${"s".repeat(55)}`),
    "```sh",
    ...Array.from({ length: 80 }, (_, i) => `echo step ${i} ${"x".repeat(60)}`),
    "```",
    "done",
  ].join("\n");
  const fencedOut = compressToolResult(fencedLog, { maxChars: 3000 });
  const tailPart = fencedOut.split("[Tail")[1] || "";
  assert.equal(
    (tailPart.match(/^```/gm) || []).length % 2,
    0,
    "Tail starting mid-fence must balance its closing fence",
  );

  // 6. Markdown with 40 long headings stays within tight maxChars=2000 budget
  const manyHeadings = Array.from(
    { length: 40 },
    (_, i) => `## Heading ${i} ${"h".repeat(95)}\nbody ${"b".repeat(80)}`,
  ).join("\n");
  const tightMd = compressToolResult(manyHeadings, { maxChars: 2000 });
  assert.ok(tightMd && tightMd.length <= 2000, `Expected <=2000 chars, got ${tightMd?.length}`);
});

test("compressToolResult preserves PascalCase errors omitted from 20-line long outputs", () => {
  const lines = [];
  for (let i = 1; i <= 20; i += 1) {
    if (i === 10) lines.push("TypeError: Cannot read properties of undefined (reading 'foo')");
    else lines.push(`step_${i}: ${"z".repeat(400)}`);
  }
  const out = compressToolResult(lines.join("\n"), { maxChars: 3000 });
  assert.equal(typeof out, "string");
  assert.match(out, /L10: TypeError:/);
});

test("handlePostToolUse compresses call_mcp_tool below 10 KiB cliff and summarizes trusted Antigravity output.txt offloads", () => {
  assert.ok(DEFAULT_MAX_CHARS < 10_240, "Default threshold must sit below Antigravity's 10 KiB offload cliff");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wh-posttool-offload-"));
  try {
    // 1. Oversized call_mcp_tool inline result (8 KB > 6 KB default)
    const mcpRaw = Array.from({ length: 160 }, (_, i) => `mcp row ${i}: ${"m".repeat(50)}`).join("\n");
    const mcpOut = handlePostToolUse(
      { toolCall: { name: "call_mcp_tool" }, result: mcpRaw },
      { AGY_POSTTOOL_SPILL_DIR: path.join(tmpDir, "spills") },
    );
    assert.equal(typeof mcpOut.overwriteResult, "string");
    assert.ok(mcpOut.overwriteResult.length < mcpRaw.length);

    // 1b. Eager mcp_* tool result (v2.10.0)
    const eagerMcpOut = handlePostToolUse(
      { toolCall: { name: "mcp_gemini-api_gemini_search_docs" }, result: mcpRaw },
      { AGY_POSTTOOL_SPILL_DIR: path.join(tmpDir, "spills") },
    );
    assert.equal(typeof eagerMcpOut.overwriteResult, "string");
    assert.ok(eagerMcpOut.overwriteResult.length < mcpRaw.length);

    // 2. Trusted Antigravity offload file under GEMINI_HOME
    const geminiHome = path.join(tmpDir, ".gemini");
    const stepDir = path.join(geminiHome, "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "42");
    fs.mkdirSync(stepDir, { recursive: true });
    const offloadFile = path.join(stepDir, "output.txt");
    const fullLines = Array.from({ length: 260 }, (_, i) =>
      i === 120 ? "error[E0308]: mismatched types in solver" : `trace line ${i}: ${"t".repeat(55)}`,
    );
    fs.writeFileSync(offloadFile, fullLines.join("\n"), "utf8");

    const preview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(offloadFile).href}.\n\npreview...`;
    const offloadOut = handlePostToolUse(
      { conversationId: "conv-1", toolCall: { name: "run_command" }, result: preview },
      { GEMINI_HOME: geminiHome },
    );
    assert.equal(typeof offloadOut.overwriteResult, "string");
    assert.match(offloadOut.overwriteResult, /L121: error\[E0308\]/);
    assert.ok(offloadOut.overwriteResult.includes(offloadFile));

    // 3. Cross-conversation offload URI, unanchored spoofed stdout, or symlinked output.txt MUST be rejected
    assert.deepEqual(
      handlePostToolUse(
        { conversationId: "other-conv", toolCall: { name: "run_command" }, result: preview },
        { GEMINI_HOME: geminiHome },
      ),
      {},
      "Cross-conversation offload URI must be rejected",
    );
    assert.deepEqual(
      handlePostToolUse(
        { conversationId: "conv-1", toolCall: { name: "run_command" }, result: `spoofed output: ${preview}` },
        { GEMINI_HOME: geminiHome },
      ),
      {},
      "Unanchored offload URI inside arbitrary stdout must be rejected",
    );
    const evilFile = path.join(tmpDir, "output.txt");
    fs.writeFileSync(evilFile, "secret\n".repeat(2000), "utf8");
    const evilPreview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(evilFile).href}.`;
    assert.deepEqual(
      handlePostToolUse({ toolCall: { name: "run_command" }, result: evilPreview }, { GEMINI_HOME: geminiHome }),
      {},
    );
    const secretCfg = path.join(geminiHome, "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(secretCfg), { recursive: true });
    fs.writeFileSync(secretCfg, "secret-token\n".repeat(1000), "utf8");
    const symStepDir = path.join(geminiHome, "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "43");
    fs.mkdirSync(symStepDir, { recursive: true });
    const symOut = path.join(symStepDir, "output.txt");
    try {
      fs.symlinkSync(secretCfg, symOut);
      const symPreview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${pathToFileURL(symOut).href}.`;
      assert.deepEqual(
        handlePostToolUse(
          { conversationId: "conv-1", toolCall: { name: "run_command" }, result: symPreview },
          { GEMINI_HOME: geminiHome },
        ),
        {},
        "Symlinked output.txt pointing at ~/.gemini/config must be rejected",
      );
    } catch {
      // ignore symlink EPERM on unprivileged Windows
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.12.0 handlePostToolUseAsync runs opt-in Decision 2 middle-block survival filter on >12 KiB logs and fails open", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wh-posttool-dec2-"));
  try {
    const fakeKey = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("");
    const lines = [];
    for (let i = 1; i <= 260; i += 1) {
      if (i === 130) {
        lines.push(`NOTE: critical schema migration warning at step 130 (redacted check ${fakeKey})`);
      } else {
        lines.push(`verbose build log line ${i}: ${"x".repeat(55)}`);
      }
    }
    const raw = lines.join("\n");
    assert.ok(raw.length > 12_288);

    let seenBody = null;
    const out = await handlePostToolUseAsync(
      {
        conversationId: "conv-dec2",
        toolCall: { name: "run_command", args: { CommandLine: "npm run build" } },
        result: raw,
      },
      {
        AGY_POSTTOOL_DECISION_FILTER: "on",
        AGY_POSTTOOL_SPILL_DIR: tmpDir,
        GEMINI_API_KEY: "dummy-key",
      },
      {
        fetchFn: async (_url, init) => {
          seenBody = JSON.parse(init.body);
          const answers = {};
          for (const qk of Object.keys(seenBody.questions)) {
            answers[qk] = { type: "noul", noul: qk === "keep_b10" ? 0.91 : 0.1, confidence: 0.9 };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ answers }) };
        },
      },
    );
    assert.equal(seenBody?.model, "gemini-decision-2");
    assert.equal(seenBody?.input.includes(fakeKey), false, "Must redact secrets before sending blocks");
    assert.match(out.overwriteResult, /\[Key middle blocks \(Decision 2, 1\)\]/);
    assert.ok(
      out.overwriteResult.length <= DEFAULT_MAX_CHARS,
      `Expected <=${DEFAULT_MAX_CHARS}, got ${out.overwriteResult.length}`,
    );

    // Shared decision.json postToolFilter.enabled activates filter without AGY_POSTTOOL_DECISION_FILTER env
    const geminiHome = path.join(tmpDir, ".gemini");
    fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(geminiHome, "config", "decision.json"),
      JSON.stringify({ model: "gemini-decision-2", postToolFilter: { enabled: true } }),
      "utf8",
    );
    let cfgCalls = 0;
    const cfgOut = await handlePostToolUseAsync(
      { toolCall: { name: "run_command" }, result: raw },
      { GEMINI_HOME: geminiHome, HOME: tmpDir, AGY_POSTTOOL_SPILL_DIR: tmpDir, GEMINI_API_KEY: "dummy-key" },
      {
        homeDir: tmpDir,
        fetchFn: async () => {
          cfgCalls += 1;
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ answers: { keep_b10: { type: "noul", noul: 0.89, confidence: 0.89 } } }),
          };
        },
      },
    );
    assert.equal(cfgCalls, 1);
    assert.match(cfgOut.overwriteResult, /Decision 2/);

    // Fails open to deterministic compression on HTTP 500
    const failOpen = await handlePostToolUseAsync(
      { toolCall: { name: "run_command" }, result: raw },
      { AGY_POSTTOOL_DECISION_FILTER: "on", AGY_POSTTOOL_SPILL_DIR: tmpDir, GEMINI_API_KEY: "dummy-key" },
      { fetchFn: async () => ({ ok: false, status: 500, text: async () => "err" }) },
    );
    assert.match(failOpen.overwriteResult, /Compressed by workflow-hygiene@/);
    assert.equal(failOpen.overwriteResult.includes("Decision 2"), false);

    // Exhausted deadlineAt headroom skips Decision API and preserves deterministic compression
    let budgetCalls = 0;
    const tightBudget = await handlePostToolUseAsync(
      { toolCall: { name: "run_command" }, result: raw },
      { AGY_POSTTOOL_DECISION_FILTER: "on", AGY_POSTTOOL_SPILL_DIR: tmpDir, GEMINI_API_KEY: "dummy-key" },
      {
        deadlineAt: Date.now() + 500,
        fetchFn: async () => {
          budgetCalls += 1;
          throw new Error("should not be called");
        },
      },
    );
    assert.equal(budgetCalls, 0);
    assert.match(tightBudget.overwriteResult, /Compressed by workflow-hygiene@/);

    // v2.14.0: 429 cascades to gemini-decision-1 and low-confidence uncertain block (conf < 0.72, p >= 0.35) is kept
    const isoHome = path.join(tmpDir, "iso-cascade");
    fs.mkdirSync(isoHome, { recursive: true });
    const ptModels = [];
    const lowConfOut = await handlePostToolUseAsync(
      { toolCall: { name: "run_command" }, result: raw },
      {
        HOME: isoHome,
        GEMINI_HOME: path.join(isoHome, ".gemini"),
        PI_CODING_AGENT_DIR: path.join(isoHome, ".omp", "agent"),
        AGY_POSTTOOL_DECISION_FILTER: "on",
        AGY_POSTTOOL_SPILL_DIR: tmpDir,
        GEMINI_API_KEY: "dummy-key",
      },
      {
        homeDir: isoHome,
        fetchFn: async (_url, init) => {
          const b = JSON.parse(init.body);
          ptModels.push(b.model);
          if (b.model === "gemini-decision-2") {
            return { ok: false, status: 429, text: async () => "quota" };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ answers: { keep_b10: { type: "noul", noul: 0.42, confidence: 0.58 } } }),
          };
        },
      },
    );
    assert.deepEqual(ptModels, ["gemini-decision-2", "gemini-decision-1"]);
    assert.match(lowConfOut.overwriteResult, /uncertain/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildSampleGrepLines(fileCount, matchesPerFile) {
  return Array.from({ length: fileCount * matchesPerFile }, (_, idx) => {
    const f = Math.floor(idx / matchesPerFile) + 1;
    const m = (idx % matchesPerFile) + 1;
    return `src/module_${f}.rs:${m * 10}:    let value_${m} = compute_something(${"x".repeat(45)});`;
  });
}

test("v2.20.0 compressToolResult folds grep/rg digests and unwraps MCP text JSON envelopes", () => {
  const grepRaw = buildSampleGrepLines(30, 6).join("\n");
  assert.equal(classifyOutputKind(grepRaw), "grep");
  const grepOut = compressToolResult(grepRaw, { maxChars: 3000 });
  assert.equal(typeof grepOut, "string");
  assert.match(grepOut, /\[Grep digest: 180 matches across 30 file\(s\)\]/);
  assert.match(grepOut, /src\/module_1\.rs \(6 matches\)/);

  const innerJson = JSON.stringify({
    status: "ok",
    findings: Array.from({ length: 80 }, (_, i) => ({ id: i, detail: "d".repeat(120) })),
    score: 9.4,
  });
  const envOut = compressToolResult(JSON.stringify({ content: [{ type: "text", text: innerJson }] }), {
    maxChars: 3000,
  });
  assert.equal(typeof envOut, "string");
  assert.match(envOut, /\[JSON skeleton\]/);
  assert.match(envOut, /"score":\s*9\.4/);
  assert.match(envOut, /\+77 more items/);
});

test("v2.20.0 compressToolResult preserves warning-only cargo clippy spills when zero errors exist", () => {
  const clippyLines = Array.from({ length: 240 }, (_, i) => `   Compiling crate_${i + 1} v0.1.0 (${"c".repeat(55)})`);
  clippyLines[119] = "warning: unused variable `cache_key` in src/engine.rs:42";
  clippyLines[134] = "warning[clippy::needless_borrow]: expression creates a reference";
  const clippyOut = compressToolResult(clippyLines.join("\n"), { maxChars: 3000 });
  assert.equal(typeof clippyOut, "string");
  assert.match(clippyOut, /L120: warning: unused variable/);
  assert.match(clippyOut, /L135: warning\[clippy::needless_borrow\]/);
});

test("v2.20.0 grep classifier rejects timestamped logs, handles Windows paths, and preserves multi-block MCP envelopes", () => {
  const tsLogs = Array.from(
    { length: 80 },
    (_, i) => `2026-12-25T01:02:${String(i % 60).padStart(2, "0")}: service tick ${"t".repeat(50)}`,
  );
  tsLogs[40] = "12:34:56: ERROR critical boom in worker";
  assert.equal(classifyOutputKind(tsLogs.join("\n")), "log");

  const winGrep = Array.from(
    { length: 60 },
    (_, i) => `C:\\repo\\src\\mod_${i % 10}.rs:${i + 1}: fn handle_${i}(${"a".repeat(50)}) {}`,
  ).join("\n");
  assert.equal(classifyOutputKind(winGrep), "grep");
  assert.match(
    compressToolResult(winGrep, { maxChars: 3000 }) || "",
    /\[Grep digest: 60 matches across 10 file\(s\)\]/,
  );

  const multiBlock = JSON.stringify({
    content: [
      {
        type: "text",
        text: JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => `item-${i}-${"x".repeat(80)}`) }),
      },
      { type: "text", text: "CRITICAL_TRAILING_SUMMARY_BLOCK" },
    ],
  });
  const multiOut = compressToolResult(multiBlock, { maxChars: 2000 });
  assert.equal(typeof multiOut, "string");
  assert.match(multiOut, /CRITICAL_TRAILING_SUMMARY_BLOCK/);
});
