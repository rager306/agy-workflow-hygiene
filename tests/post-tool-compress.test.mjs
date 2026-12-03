import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compressToolResult, handlePostToolUse } from "../scripts/post-tool-compress.mjs";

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
  assert.match(out, /chars omitted/);
  assert.match(out, /"start":true/);
  assert.match(out, /"end":true/);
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
