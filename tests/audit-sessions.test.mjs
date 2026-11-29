import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditTranscriptFiles,
  classifyCmd,
  findDuplicateSkills,
  findTranscripts,
  formatReport,
} from "../skills/token-audit/scripts/audit-sessions.mjs";

test("classifyCmd identifies cross-platform, workflow, and wrapped commands", () => {
  assert.equal(classifyCmd("rg foo src/"), "grep_rg");
  assert.equal(classifyCmd("Select-String -Pattern foo"), "grep_rg");
  assert.equal(classifyCmd("just gate"), "just_gate");
  assert.equal(classifyCmd("gh run watch 123"), "gh_run_watch");
  assert.equal(classifyCmd("just preflight --json"), "harness_reports");
  assert.equal(classifyCmd('set -euo pipefail && cd "/path with spaces" && FOO=1 rg foo src/'), "grep_rg");
  assert.equal(classifyCmd("env RUST_LOG=debug cargo test --workspace"), "cargo_test");
  assert.equal(classifyCmd("Set-Location repo; Select-String -Pattern foo"), "grep_rg");
  assert.equal(classifyCmd("set -e\ncd repo\ngit status --short"), "git");
});

test("findTranscripts discovers CLI and IDE surfaces and audits R8 custom-agent 4x risk", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-"));
  try {
    const cliLogDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "conv-cli-1", ".system_generated", "logs");
    const ideLogDir = path.join(tmp, ".gemini", "antigravity-ide", "brain", "conv-ide-1", ".system_generated", "logs");
    fs.mkdirSync(cliLogDir, { recursive: true });
    fs.mkdirSync(ideLogDir, { recursive: true });

    const cliTranscript = `${[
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
    ].join("\n")}\n`;

    fs.writeFileSync(path.join(cliLogDir, "transcript.jsonl"), cliTranscript, "utf8");
    fs.writeFileSync(
      path.join(ideLogDir, "transcript.jsonl"),
      `${JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 400,
        cache_read_tokens: 10000,
        output_tokens: 50,
        tool_calls: [],
      })}\n`,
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

test("auditTranscriptFiles splits Root vs Subagent, detects cache drops, preserves full read paths, and reports Turn-1 baseline", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v22-"));
  try {
    const rootLog = path.join(tmp, ".gemini", "antigravity-cli", "brain", "root1111", ".system_generated", "logs");
    const subLog = path.join(tmp, ".gemini", "antigravity-cli", "brain", "sub22222", ".system_generated", "logs");
    fs.mkdirSync(rootLog, { recursive: true });
    fs.mkdirSync(subLog, { recursive: true });

    const rootLines = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-11-29T10:00:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/crate-a/src/lib.rs") } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/crate-b/src/lib.rs") } },
        ],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-11-29T10:00:10Z",
        model: "gemini-4-neon-high",
        input_tokens: 2000,
        cache_read_tokens: 100000,
        output_tokens: 100,
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/repo/crate-a/src/lib.rs") } }],
      }),
      // Non-checkpoint cache drop with 30s gap (<120s)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-11-29T10:00:40Z",
        model: "gemini-4-neon-high",
        input_tokens: 105000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [],
      }),
      // Restore cache then drop after 240s (>=120s)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        created_at: "2026-11-29T10:00:50Z",
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 106000,
        output_tokens: 100,
        tool_calls: [],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        created_at: "2026-11-29T10:04:50Z",
        model: "gemini-4-neon-high",
        input_tokens: 110000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [],
      }),
      // Restore cache then drop with missing created_at (unknown bucket)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 6,
        created_at: "2026-11-29T10:05:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 112000,
        output_tokens: 100,
        tool_calls: [],
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 7,
        model: "gemini-4-neon-high",
        input_tokens: 115000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [],
      }),
      // Checkpoint resets prevPlanner so cold post-checkpoint turn is NOT counted as a cache drop
      JSON.stringify({ type: "CHECKPOINT", step_index: 8 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 9,
        created_at: "2026-11-29T10:05:10Z",
        model: "gemini-4-neon-high",
        input_tokens: 30000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(path.join(rootLog, "transcript.jsonl"), `${rootLines.join("\n")}\n`, "utf8");

    const subLines = [
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        step_index: 0,
        content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-11-29T10:01:00Z",
        model: "gemini-4-flash",
        input_tokens: 15000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(path.join(subLog, "transcript.jsonl"), `${subLines.join("\n")}\n`, "utf8");

    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "all", sessions: 10 });
    const report = auditTranscriptFiles(entries);

    assert.equal(report.rootStats.sessions, 1);
    assert.equal(report.subagentStats.sessions, 1);
    assert.equal(report.subagentModels.get("gemini-4-flash"), 1);
    assert.deepEqual(report.rootTurn1Tokens, [20_000]);

    assert.equal(report.cacheDrops.count, 3);
    assert.equal(report.cacheDrops.under120s.count, 1);
    assert.equal(report.cacheDrops.over120s.count, 1);
    assert.equal(report.cacheDrops.unknown.count, 1);
    assert.equal(report.cacheDrops.uncachedIn, 330_000);

    assert.equal(report.readPerFile.get("/repo/crate-a/src/lib.rs (root1111)"), 2);
    assert.equal(report.readPerFile.get("/repo/crate-b/src/lib.rs (root1111)"), 1);

    const text = formatReport(report);
    assert.match(text, /Root vs Subagent:/);
    assert.match(text, /Turn-1 root baseline:/);
    assert.match(text, /Non-checkpoint cache drops: 3/);
    assert.match(text, /\/repo\/crate-a\/src\/lib\.rs \(root1111\):2x/);
    assert.doesNotMatch(text, /NaN/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("findDuplicateSkills detects duplicates between user skills and plugin skills dynamically", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-dup-skills-"));
  try {
    const userSkill = path.join(tmp, ".agents", "skills", "clean-code");
    const plugSkill = path.join(tmp, ".gemini", "config", "plugins", "universal-skills", "skills", "clean-code");
    const uniqueSkill = path.join(tmp, ".agents", "skills", "my-custom");
    fs.mkdirSync(userSkill, { recursive: true });
    fs.mkdirSync(plugSkill, { recursive: true });
    fs.mkdirSync(uniqueSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, "SKILL.md"), '---\r\nname: "clean-code"  \r\n---\r\n', "utf8");
    fs.writeFileSync(path.join(plugSkill, "SKILL.md"), "---\nname: clean-code\n---\n", "utf8");
    fs.writeFileSync(path.join(uniqueSkill, "SKILL.md"), "---\nname: my-custom\n---\n", "utf8");

    const dups = findDuplicateSkills({ homeDir: tmp });
    assert.equal(dups.length, 1);
    assert.equal(dups[0].name, "clean-code");
    assert.deepEqual(dups[0].sources, ["~/.agents/skills", "plugin:universal-skills"]);

    fs.rmSync(userSkill, { recursive: true, force: true });
    assert.deepEqual(findDuplicateSkills({ homeDir: tmp }), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
