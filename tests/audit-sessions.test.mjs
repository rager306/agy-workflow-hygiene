import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditTranscriptFiles,
  classifyCmd,
  findTranscripts,
  formatReport,
} from "../skills/token-audit/scripts/audit-sessions.mjs";

test("classifyCmd identifies cross-platform and workflow commands", () => {
  assert.equal(classifyCmd("rg foo src/"), "grep_rg");
  assert.equal(classifyCmd("Select-String -Pattern foo"), "grep_rg");
  assert.equal(classifyCmd("just gate"), "just_gate");
  assert.equal(classifyCmd("gh run watch 123"), "gh_run_watch");
  assert.equal(classifyCmd("just preflight --json"), "harness_reports");
});

test("findTranscripts discovers CLI and IDE surfaces and audits R8 custom-agent 4x risk", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-"));
  try {
    const cliLogDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "conv-cli-1", ".system_generated", "logs");
    const ideLogDir = path.join(tmp, ".gemini", "antigravity-ide", "brain", "conv-ide-1", ".system_generated", "logs");
    fs.mkdirSync(cliLogDir, { recursive: true });
    fs.mkdirSync(ideLogDir, { recursive: true });

    const cliTranscript = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 1000,
        cache_read_tokens: 50000,
        output_tokens: 200,
        tool_calls: [
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("self") } },
          { name: "invoke_subagent", args: { TypeName: JSON.stringify("custom-reviewer") } },
        ],
      }),
      JSON.stringify({ type: "CHECKPOINT", step_index: 2 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        input_tokens: 10000,
        cache_read_tokens: 160000,
        output_tokens: 100,
        tool_calls: [
          { name: "define_subagent", args: { Name: JSON.stringify("my-custom") } },
          { name: "read_file", args: { Path: JSON.stringify("/workspace/ui/screen.png") } },
        ],
      }),
    ].join("\n") + "\n";

    fs.writeFileSync(path.join(cliLogDir, "transcript.jsonl"), cliTranscript, "utf8");
    fs.writeFileSync(
      path.join(ideLogDir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 400,
        cache_read_tokens: 10000,
        output_tokens: 50,
        tool_calls: [],
      }) + "\n",
      "utf8",
    );

    const foundAll = findTranscripts({ homeDir: tmp, env: {}, surface: "all", sessions: 10 });
    assert.equal(foundAll.length, 2);

    const foundIde = findTranscripts({ homeDir: tmp, env: {}, surface: "ide", sessions: 10 });
    assert.equal(foundIde.length, 1);
    assert.equal(foundIde[0].surface, "ide");

    const report = auditTranscriptFiles(foundAll);
    assert.equal(report.totalTurns, 3);
    assert.equal(report.checkpoints, 1);
    assert.equal(report.subagentBuiltinCalls, 1);
    assert.equal(report.subagentCustomCalls.get("custom-reviewer"), 1);
    assert.equal(report.defineSubagentCalls, 1);
    assert.equal(report.highCtxImageReads, 1);

    const text = formatReport(report);
    assert.match(text, /builtin\(1x\)=1, custom\(4x-risk\)=1, define_subagent=1 \[custom-reviewer=1\]/);
    assert.match(text, /% cache hit/);
    assert.match(text, /est\. billable_eq\(1:0\.1:5\)=/);
    assert.match(text, /high_ctx\(>150K\)_images=1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
