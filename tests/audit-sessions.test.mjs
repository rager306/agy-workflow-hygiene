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
  findTranscriptsWithMeta,
  formatReport,
  isChainedShellCmd,
  isPotentiallyMutatingShellCmd,
  parseCliArgs,
  scanMcpConfig,
  scanSkillInventory,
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
  assert.equal(classifyCmd('git commit -m "fix rg harness"'), "git");
  assert.equal(classifyCmd("git grep foo src/"), "grep_rg");
  assert.equal(classifyCmd("python3 -m pytest tests/"), "test_runner");
  assert.equal(classifyCmd("pnpm test -- --reporter=dot"), "test_runner");
  assert.equal(classifyCmd("node -e 'console.log(1)'"), "inline_script");
  assert.equal(classifyCmd("python3 -c 'print(1)'"), "inline_script");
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

test("scanSkillInventory and scanMcpConfig report Turn-1 footprint, disable-model-invocation, and unused skills/MCPs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-turn1-footprint-"));
  try {
    const usedDir = path.join(tmp, ".agents", "skills", "used-skill");
    const unusedDir = path.join(tmp, ".agents", "skills", "bloated-unused");
    const manualDir = path.join(tmp, ".agents", "skills", "manual-only");
    const plugDir = path.join(tmp, ".gemini", "config", "plugins", "demo-plugin", "skills", "plug-skill");
    const disabledPlugDir = path.join(tmp, ".gemini", "config", "plugins", "off-plugin", "skills", "off-skill");
    const defaultOffPlugDir = path.join(
      tmp,
      ".gemini",
      "config",
      "plugins",
      "manifest-off",
      "skills",
      "manifest-off-skill",
    );
    const cfgDir = path.join(tmp, ".gemini", "config");
    const logDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "conv-fp-1", ".system_generated", "logs");
    for (const d of [usedDir, unusedDir, manualDir, plugDir, disabledPlugDir, defaultOffPlugDir, cfgDir, logDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    fs.writeFileSync(
      path.join(usedDir, "SKILL.md"),
      '\uFEFF---\r\nname: "used-skill" \r\ndescription: >-\r\n  Frequently read skill.\r\n---\r\n# Body\r\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(unusedDir, "SKILL.md"),
      `---\nname: bloated-unused\ndescription: "${"Detailed unused description ".repeat(10)}"\n---\n# Body\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(manualDir, "SKILL.md"),
      '---\nname: manual-only\ndescription: Invoked only via slash command.\ndisable-model-invocation: "true"\n---\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(plugDir, "SKILL.md"),
      "---\nname: plug-skill\ndescription: Plugin skill.\n---\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(disabledPlugDir, "SKILL.md"),
      "---\nname: off-skill\ndescription: Should be skipped via config.json.\n---\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(defaultOffPlugDir, "SKILL.md"),
      "---\nname: manifest-off-skill\ndescription: Should be skipped via plugin.json disabled.\n---\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, ".gemini", "config", "plugins", "manifest-off", "plugin.json"),
      JSON.stringify({ name: "manifest-off", disabled: true }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(cfgDir, "config.json"),
      `\uFEFF${JSON.stringify({ plugins: { "off-plugin": { enabled: false } } })}`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(cfgDir, "mcp_config.json"),
      `\uFEFF${JSON.stringify({
        mcpServers: {
          "codebase-memory-mcp": { command: "cbm" },
          "docs-mcp": { command: "docs" },
          "idle-mcp": { command: "idle" },
          "suspended-mcp": { command: "old", disabled: true },
        },
      })}`,
      "utf8",
    );
    const badMcpPath = path.join(tmp, "broken-mcp.json");
    fs.writeFileSync(badMcpPath, "{not-valid-json", "utf8");

    const winSkillPath = "C:\\Users\\dev\\.agents\\skills\\Used-Skill\\SKILL.md"; // leak-check-ignore
    const transcript = `${[
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 18000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(winSkillPath) } },
          {
            name: "call_mcp_tool",
            args: { ServerName: JSON.stringify("codebase-memory-mcp"), ToolName: JSON.stringify("search_graph") },
          },
          { name: "read_resource", args: { ServerName: JSON.stringify("docs-mcp"), Uri: JSON.stringify("doc://1") } },
        ],
      }),
    ].join("\n")}\n`;
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), transcript, "utf8");

    const inv = scanSkillInventory({ homeDir: tmp });
    assert.equal(inv.activeCount, 3);
    assert.equal(inv.manualOnlyCount, 1);
    assert.equal(inv.bySource.user, 2);
    assert.equal(inv.bySource.plugins, 1);
    assert.ok(inv.estTokens > 50);

    const mcp = scanMcpConfig({ homeDir: tmp });
    assert.deepEqual(mcp, {
      enabled: ["codebase-memory-mcp", "docs-mcp", "idle-mcp"],
      disabled: ["suspended-mcp"],
    });
    assert.equal(scanMcpConfig({ mcpConfigPath: path.join(tmp, "missing.json") }), null);
    assert.equal(scanMcpConfig({ mcpConfigPath: badMcpPath }), null);

    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "all", sessions: 10 });
    const report = auditTranscriptFiles(entries);
    assert.equal(report.skillReads.get("used-skill"), 1);
    assert.equal(report.mcpServerCalls.get("codebase-memory-mcp"), 1);
    assert.equal(report.mcpServerCalls.get("docs-mcp"), 1);

    const text = formatReport(report, { skillInventory: inv, mcpConfig: mcp });
    assert.match(
      text,
      /Turn-1 skill footprint: 3 active \(~[0-9,]+ tok; user=2, plugins=1, builtin=0\), 1 manual-only/,
    );
    assert.match(text, /Unused active user skills \(0 reads in window\): 1\/2 \[bloated-unused\(~\d+t\)\]/);
    assert.match(text, /Global MCP servers: 3 enabled, 1 disabled/);
    assert.match(text, /Unused enabled MCP servers \(0 calls in window\): idle-mcp \(tip: agy mcp disable <name>\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditTranscriptFiles splits chained vs genuine single-tool turns, counts streaks, tracks view_file, oversized kinds, and cache-drop causes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v24-"));
  try {
    const convDir = path.join(tmp, ".gemini", "antigravity-ide", "brain", "conv-v24", ".system_generated");
    const logDir = path.join(convDir, "logs");
    const step4Dir = path.join(convDir, "steps", "4");
    const step6Dir = path.join(convDir, "steps", "6");
    for (const d of [logDir, step4Dir, step6Dir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(step4Dir, "output.txt"), "x".repeat(12_000), "utf8");
    fs.writeFileSync(path.join(step6Dir, "output.txt"), "y".repeat(15_000), "utf8");

    const lines = [
      // Turn 1: R5-compliant chained run_command -> NOT genuine unbatched
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-11-30T00:00:00Z",
        input_tokens: 18000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("git status && git diff --stat") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 2, status: "DONE", content: "ok" }),
      // Turn 2: oversized pnpm test (lone simple run_command -> genuine streak 1)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-11-30T00:00:10Z",
        input_tokens: 2000,
        cache_read_tokens: 100000,
        output_tokens: 100,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("pnpm test") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 4, status: "DONE", content: "ok" }),
      // Turn 3: oversized python3 -c (genuine streak 2)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        created_at: "2026-11-30T00:00:20Z",
        input_tokens: 2000,
        cache_read_tokens: 110000,
        output_tokens: 100,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("python3 -c 'print(1)'") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 6, status: "DONE", content: "ok" }),
      // SYSTEM_MESSAGE wakeup followed by <120s cache drop + IDE view_file on image (genuine streak 3!)
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        step_index: 7,
        content: "<SYSTEM_MESSAGE>\n[Message] sender=task-1\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 8,
        created_at: "2026-11-30T00:00:45Z",
        input_tokens: 160000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [{ name: "view_file", args: { AbsolutePath: JSON.stringify("/repo/shot.png") } }],
      }),
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), `\uFEFF${lines.join("\n")}\n`, "utf8");

    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "ide", sessions: 10 });
    assert.equal(entries.length, 1);
    const report = auditTranscriptFiles(entries);

    assert.equal(report.singleToolTurns, 4);
    assert.equal(report.singleChainedCmdTurns, 1);
    assert.equal(report.genuineSingleToolTurns, 3);
    assert.equal(report.singleCmdKinds.get("git"), undefined, "chained R5 git command must not enter singleCmdKinds");
    assert.equal(report.singleCmdKinds.get("test_runner"), 1);
    assert.equal(report.singleCmdKinds.get("inline_script"), 1);
    assert.equal(report.singleUncachedIn, 164_000, "chained R5 turn tokens must not inflate genuine singleUncachedIn");
    assert.equal(isChainedShellCmd('rg "foo|bar" src/'), false);
    assert.equal(isChainedShellCmd("rg 'a;b' src/"), false);
    assert.equal(isChainedShellCmd("rg foo src/ | head -n 20"), true);
    assert.equal(report.singleStreaksGe3, 1);
    assert.equal(report.maxSingleStreak, 3);
    assert.equal(report.readTotal, 1);
    assert.equal(report.highCtxImageReads, 1);
    assert.equal(report.oversizedCountByKind.get("test_runner"), 1);
    assert.equal(report.oversizedCountByKind.get("inline_script"), 1);
    assert.equal(report.cacheDrops.byCause.system_wakeup, 1);

    const text = formatReport(report);
    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    assert.ok(text.includes(`[workflow-hygiene@${manifestVer}]`));
    assert.match(text, /genuine unbatched=3\/4 \(75\.0%\)/);
    assert.match(text, /chained run_command\(R5\)=1\/4 \(25\.0%\)/);
    assert.match(text, /streaks\(>=3\)=1, max=3/);
    assert.match(text, /causes: wakeup=1, user=0, tool=0, other=0/);
    assert.match(text, /Top cache-break culprits:/);
    assert.match(text, /test_runner=1/);
    assert.match(text, /inline_script=1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditTranscriptFiles detects bounded-autonomy identical tool loops (3/6), cache-break culprits, and disk-spill output.txt rereads", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v25-"));
  try {
    const logDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "loop1234", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    const lines = [];
    // 6 consecutive identical tool calls -> triggers streaksGe3=1, streaksGe6=1, maxRepeat=6
    for (let i = 1; i <= 6; i += 1) {
      lines.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: i * 2 - 1,
          created_at: `2026-11-30T10:00:${String(i * 5).padStart(2, "0")}Z`,
          input_tokens: i === 1 ? 15000 : 1000,
          cache_read_tokens: i === 1 ? 0 : 60000,
          output_tokens: 50,
          tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("cargo test foo") } }],
        }),
      );
      lines.push(JSON.stringify({ type: "GENERIC", step_index: i * 2, status: "ERROR", content: "failed" }));
    }
    // Cache drop followed by spill output.txt reread
    lines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 15,
        created_at: "2026-11-30T10:00:50Z",
        input_tokens: 75000,
        cache_read_tokens: 0,
        output_tokens: 80,
        tool_calls: [
          {
            name: "read_file",
            args: { Path: JSON.stringify("/workspace/.system_generated/steps/12/output.txt") },
          },
        ],
      }),
    );

    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "cli", sessions: 5 });
    const report = auditTranscriptFiles(entries);

    assert.equal(report.loopSignals.streaksGe3, 1);
    assert.equal(report.loopSignals.streaksGe6, 1);
    assert.equal(report.loopSignals.maxRepeat, 6);
    assert.equal(report.spillRereads, 1);
    assert.equal(report.cacheDrops.offenders.length, 1);
    assert.equal(report.cacheDrops.offenders[0].convId, "loop1234");
    assert.equal(report.cacheDrops.offenders[0].step, 15);
    assert.deepEqual(report.cacheDrops.offenders[0].prevTools, ["run_command:cargo_test"]);
    assert.deepEqual(report.cacheDrops.offenders[0].curTools, ["read_file:output.txt"]);

    const text = formatReport(report);
    assert.match(
      text,
      /Loop signals \(bounded-autonomy\): streaks\(>=3\)=1, critical\(>=6\)=1, max_repeat=6 \[run_command:cargo_test=6\]/,
    );
    assert.match(text, /spill_rereads=1/);
    assert.match(
      text,
      /Top cache-break culprits: loop1234:15\(75,000t,20s,tool_step prev=\[run_command:cargo_test\] cur=\[read_file:output\.txt\]\)/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditTranscriptFiles tracks redundant unchanged reads and redundant passing verify reruns without false positives", () => {
  assert.equal(isPotentiallyMutatingShellCmd("node --test 2>&1"), false);
  assert.equal(isPotentiallyMutatingShellCmd("cargo fmt --all -- --check"), false);
  assert.equal(isPotentiallyMutatingShellCmd('rg "a > b" src/'), false);
  assert.equal(isPotentiallyMutatingShellCmd("biome ci --error-on-warnings ."), false);
  assert.equal(isPotentiallyMutatingShellCmd("biome check --write ."), true);
  assert.equal(isPotentiallyMutatingShellCmd("cargo fmt --all"), true);
  assert.equal(isPotentiallyMutatingShellCmd("git checkout -- foo.js"), true);
  assert.equal(isPotentiallyMutatingShellCmd("echo hi > out.txt"), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v281-"));
  try {
    const logDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "redun123", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    const lines = [
      // 1. Read whole file + read 801-1200 continuation (NOT redundant) + ByteOffset continuation (NOT redundant)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 15000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs") } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs"), StartLine: 801, EndLine: 1200 } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs"), ByteOffset: 46080 } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 2, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 3, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 4, status: "DONE", content: "ok" }),
      // 2. Redundant re-read of whole file + redundant covered sub-range L10-L50 -> +2 redundantUnchangedReads
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        input_tokens: 1000,
        cache_read_tokens: 50000,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs") } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs"), StartLine: 10, EndLine: 50 } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 6, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 7, status: "DONE", content: "ok" }),
      // 3. Edit big.mjs, then re-read -> legitimate post-edit re-read (NOT redundant)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 8,
        input_tokens: 1000,
        cache_read_tokens: 52000,
        output_tokens: 50,
        tool_calls: [
          { name: "edit_file", args: { Path: JSON.stringify("/repo/big.mjs"), Target: '"a"', Replacement: '"b"' } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 9, status: "DONE", content: "ok" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 10,
        input_tokens: 1000,
        cache_read_tokens: 54000,
        output_tokens: 50,
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 11, status: "DONE", content: "ok" }),
      // 4. Batched multi-range reads where #1 & #2 fail and #3 succeeds -> retrying #1/#2 NOT redundant, re-reading #3 IS redundant
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 12,
        input_tokens: 1000,
        cache_read_tokens: 55000,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 1, EndLine: 200 } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 201, EndLine: 400 } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 401, EndLine: 600 } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 13, status: "ERROR", error: "transient lock 1" }),
      JSON.stringify({ type: "GENERIC", step_index: 14, status: "ERROR", error: "transient lock 2" }),
      JSON.stringify({ type: "GENERIC", step_index: 15, status: "DONE", content: "ok" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 16,
        input_tokens: 1000,
        cache_read_tokens: 56000,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 1, EndLine: 200 } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 201, EndLine: 400 } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/flaky.mjs"), StartLine: 401, EndLine: 600 } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 17, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 18, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 19, status: "DONE", content: "ok" }),
      // 4b. Live-appending background task log read twice -> NOT redundant
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 20,
        input_tokens: 1000,
        cache_read_tokens: 56500,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/brain/abc/.system_generated/tasks/task-42.log") } },
          { name: "read_file", args: { Path: JSON.stringify("/brain/abc/.system_generated/tasks/task-42.log") } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 21, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 22, status: "DONE", content: "ok" }),
      // 5. Passing verify command, then redundant rerun with no edits -> +1 redundantVerifyReruns
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 16,
        input_tokens: 1000,
        cache_read_tokens: 57000,
        output_tokens: 50,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("node --test tests/*.test.mjs") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 17, status: "DONE", content: "Command exited with code 0." }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 18,
        input_tokens: 1000,
        cache_read_tokens: 58000,
        output_tokens: 50,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("node  --test   tests/*.test.mjs") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 19, status: "DONE", content: "Command exited with code 0." }),
      // 6. Mutating formatter clears both loadedReads and passedVerifyCmds -> re-read & verify rerun NOT redundant
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 20,
        input_tokens: 1000,
        cache_read_tokens: 59000,
        output_tokens: 50,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("biome check --write .") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 21, status: "DONE", content: "Command exited with code 0." }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 22,
        input_tokens: 1000,
        cache_read_tokens: 60000,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("node --test tests/*.test.mjs") } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 23, status: "DONE", content: "ok" }),
      JSON.stringify({ type: "GENERIC", step_index: 24, status: "DONE", content: "Command exited with code 0." }),
      // 7. Failing verify command followed by rerun -> NOT redundant (only passing tests are cached)
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 25,
        input_tokens: 1000,
        cache_read_tokens: 61000,
        output_tokens: 50,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("cargo test foo") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 26, status: "DONE", content: "Command exited with code 1." }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 27,
        input_tokens: 1000,
        cache_read_tokens: 62000,
        output_tokens: 50,
        tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify("cargo test foo") } }],
      }),
      JSON.stringify({ type: "GENERIC", step_index: 28, status: "DONE", content: "Command exited with code 0." }),
      // 8. Checkpoint resets loadedReads & passedVerifyCmds -> post-checkpoint reads/verifies NOT redundant
      JSON.stringify({ type: "CHECKPOINT", step_index: 29 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 30,
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 50,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify("/repo/big.mjs") } },
          { name: "run_command", args: { CommandLine: JSON.stringify("cargo test foo") } },
        ],
      }),
    ];

    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");
    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "cli", sessions: 5 });
    const report = auditTranscriptFiles(entries);

    assert.equal(report.redundantUnchangedReads, 3);
    assert.equal(report.redundantReadFiles.get("/repo/big.mjs (redun123)"), 2);
    assert.equal(report.redundantReadFiles.get("/repo/flaky.mjs (redun123)"), 1);
    assert.equal(report.redundantVerifyReruns, 1);
    assert.equal(report.redundantVerifyCmds.get("test_runner"), 1);

    const text = formatReport(report);
    assert.match(text, /redundant_unchanged=3/);
    assert.match(text, /Top redundant unchanged reads: \/repo\/big\.mjs \(redun123\):2x/);
    assert.match(text, /redundant_verify=1/);
    assert.match(text, /\[redundant: test_runner=1\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditTranscriptFiles tracks idle_wakeup(>=25m), mid-session model switches, PostToolUse savings, and SYSTEM_SDK subagents", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v290-"));
  try {
    const rootLog = path.join(tmp, ".gemini", "antigravity-cli", "brain", "root2900", ".system_generated", "logs");
    const subLog = path.join(tmp, ".gemini", "antigravity-cli", "brain", "sub29000", ".system_generated", "logs");
    fs.mkdirSync(rootLog, { recursive: true });
    fs.mkdirSync(subLog, { recursive: true });

    const rootLines = [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-08T10:00:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 15000,
        cache_read_tokens: 100000,
        output_tokens: 100,
        tool_calls: [
          { name: "run_command", args: { CommandLine: JSON.stringify("cargo test") } },
          { name: "read_file", args: { Path: JSON.stringify("/repo/fixture.log") } },
        ],
      }),
      JSON.stringify({
        type: "GENERIC",
        step_index: 2,
        status: "DONE",
        content:
          "[Compressed by workflow-hygiene@2.9.0: 12,000 chars / 200 lines -> 2,000 chars (-83%). Full log: /tmp/x.log]\nok",
      }),
      // read_file containing the same header string must NOT inflate compressorHits
      JSON.stringify({
        type: "GENERIC",
        step_index: 2,
        status: "DONE",
        content:
          "[Compressed by workflow-hygiene@2.9.0: 20,000 chars / 400 lines -> 2,000 chars (-90%). Full log: /tmp/y.log]",
      }),
      // Mid-session model switch without checkpoint -> modelSwitches = 1
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-12-08T10:00:20Z",
        model: "gemini-4-flash",
        input_tokens: 2000,
        cache_read_tokens: 110000,
        output_tokens: 80,
        tool_calls: [],
      }),
      // 30m idle system_wakeup cache drop -> idleWakeupDrains = 1
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        step_index: 4,
        content: "<SYSTEM_MESSAGE>\n[Message] sender=daemon\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        created_at: "2026-12-08T10:30:20Z",
        model: "gemini-4-flash",
        input_tokens: 115000,
        cache_read_tokens: 0,
        output_tokens: 80,
        tool_calls: [],
      }),
      // Checkpoint resets prevModel so switching model after checkpoint does NOT count
      JSON.stringify({ type: "CHECKPOINT", step_index: 6 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 7,
        created_at: "2026-12-08T10:31:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 25000,
        cache_read_tokens: 0,
        output_tokens: 80,
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(path.join(rootLog, "transcript.jsonl"), `${rootLines.join("\n")}\n`, "utf8");

    const subLines = [
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM_SDK",
        step_index: 0,
        content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-08T10:01:00Z",
        model: "gemini-4-flash",
        input_tokens: 10000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [],
      }),
    ];
    fs.writeFileSync(path.join(subLog, "transcript.jsonl"), `${subLines.join("\n")}\n`, "utf8");

    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "cli", sessions: 10 });
    const report = auditTranscriptFiles(entries);

    assert.equal(report.rootStats.sessions, 1);
    assert.equal(report.subagentStats.sessions, 1);
    assert.equal(report.cacheDrops.idleWakeupDrains.count, 1);
    assert.equal(report.cacheDrops.idleWakeupDrains.uncachedIn, 115_000);
    assert.equal(report.modelSwitches, 1);
    assert.equal(report.compressorHits, 1);
    assert.equal(report.compressorSavedChars, 10_000);

    const text = formatReport(report);
    assert.match(text, /idle_wakeup\(>=25m\)=1\(115,000t\)/);
    assert.match(text, /mid_session_model_switches=1/);
    assert.match(text, /PostToolUse compressed=1 \(saved 9\.8 KiB \/ ~2,632 tok\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.10.0: --surface ide falls back to Desktop 2.0 app brain, findTranscriptsWithMeta flags truncation, and report tracks compaction quality + surface breakdown", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v210-"));
  try {
    const cliLog = path.join(tmp, ".gemini", "antigravity-cli", "brain", "cli21000", ".system_generated", "logs");
    const appLog = path.join(tmp, ".gemini", "antigravity", "brain", "app21000", ".system_generated", "logs");
    fs.mkdirSync(cliLog, { recursive: true });
    fs.mkdirSync(appLog, { recursive: true });

    fs.writeFileSync(
      path.join(cliLog, "transcript.jsonl"),
      `${[
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-10T10:00:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 10_000,
          cache_read_tokens: 390_000,
          output_tokens: 100,
          tool_calls: [{ name: "mcp_demo_search", args: { q: JSON.stringify("x") } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          step_index: 2,
          status: "DONE",
          content: "[Compressed by workflow-hygiene@2.10.0: 15,000 chars / 200 lines -> 3,000 chars (-80%).]",
        }),
        // Premature compaction (120s <= 300s) with low saving (260K / 400K = 65% > 50%)
        JSON.stringify({ type: "CHECKPOINT", step_index: 3, created_at: "2026-12-10T10:02:00Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 4,
          created_at: "2026-12-10T10:02:05Z",
          model: "gemini-4-neon-high",
          input_tokens: 260_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [],
        }),
        // Dormant compaction (>= 24h later) with healthy saving (40K / 260K)
        JSON.stringify({ type: "CHECKPOINT", step_index: 5, created_at: "2026-12-12T10:02:05Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 6,
          created_at: "2026-12-12T10:02:10Z",
          model: "gemini-4-neon-high",
          input_tokens: 40_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    fs.writeFileSync(
      path.join(appLog, "transcript.jsonl"),
      `${[
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-10T11:00:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 20_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify("/repo/a.mjs") } }],
        }),
        JSON.stringify({ type: "GENERIC", step_index: 2, status: "ERROR", error: "target not found" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 3,
          created_at: "2026-12-10T11:00:20Z",
          model: "gemini-4-flash",
          input_tokens: 25_000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // --surface ide falls back to antigravity/brain when antigravity-ide/brain is absent
    const ideFallback = findTranscripts({ homeDir: tmp, env: {}, surface: "ide", sessions: 10 });
    assert.equal(ideFallback.length, 1);
    assert.equal(ideFallback[0].surface, "app");

    // Truncation metadata and --max-sessions 0 unlimited parsing
    const metaTrunc = findTranscriptsWithMeta({ homeDir: tmp, env: {}, surface: "all", sessions: 1 });
    assert.equal(metaTrunc.totalMatched, 2);
    assert.equal(metaTrunc.truncated, true);
    assert.equal(parseCliArgs(["--max-sessions", "0"]).sessions, Number.POSITIVE_INFINITY);
    assert.equal(parseCliArgs(["--limit", "5"]).sessions, 5);
    assert.equal(parseCliArgs(["--top", "8"]).sessions, 8);
    assert.equal(parseCliArgs(["--days", "7"]).sessions, 5_000);

    const allMeta = findTranscriptsWithMeta({ homeDir: tmp, env: {}, surface: "all", sessions: 0 });
    const report = auditTranscriptFiles(allMeta.entries);
    assert.equal(report.compressorHits, 1, "eager mcp_* compressed result must count toward compressorHits");
    assert.equal(report.compactions.total, 2);
    assert.equal(report.compactions.measured, 2);
    assert.equal(report.compactions.lowSaving, 1);
    assert.equal(report.compactions.premature, 1);
    assert.equal(report.compactions.dormant, 1);
    assert.equal(report.bySurface.get("app").modelSwitches, 1);
    assert.equal(report.bySurface.get("app").editErrors, 1);

    const text = formatReport(report, { totalMatched: 2, truncated: true });
    assert.match(text, /truncated: showing 2 of 2/);
    assert.match(text, /Compaction quality: measured=2\/2/);
    assert.match(text, /low_saving\(>50%\)=1, premature\(<=300s\)=1, dormant\(>=24h\)=1/);
    assert.match(text, /Surface breakdown: app\(1s, switches=1, edit_err=100\.0%/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.19.0 token-audit tracks planModeDrops, repeated root prompt motifs, and CodeScene over-polling tip", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-audit-v219-"));
  try {
    const logDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", "conv-v219", ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const rows = [
      { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>/universal-skills:repo-next</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-22T01:00:00Z",
        input_tokens: 5_000,
        cache_read_tokens: 200_000,
        output_tokens: 100,
        tool_calls: [{ name: "enter_plan_mode", args: {} }],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        created_at: "2026-12-22T01:00:10Z",
        input_tokens: 210_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: Array.from({ length: 26 }, () => ({
          name: "call_mcp_tool",
          args: { ServerName: '"codescene"', ToolName: '"code_health_score"' },
        })),
      },
      { type: "USER_INPUT", step_index: 6, content: "<USER_REQUEST>/universal-skills:repo-next</USER_REQUEST>" },
    ];
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );

    const entries = findTranscripts({ homeDir: tmp, env: {}, surface: "cli", sessions: 10 });
    const report = auditTranscriptFiles(entries);
    assert.equal(report.planModeCalls, 1);
    assert.equal(report.cacheDrops.planModeDrops.count, 1);
    assert.equal(report.cacheDrops.planModeDrops.uncachedIn, 210_000);
    assert.equal(report.promptMotifs.get("/universal-skills:repo-next"), 2);

    const text = formatReport(report, { mcpConfig: { enabled: ["codescene", "repowise"], disabled: [] } });
    assert.match(text, /plan_mode=1\(210,000t\)/);
    assert.match(text, /CodeScene over-polling: codescene=26 vs codebase-memory-mcp=0, repowise=0/);
    assert.match(text, /Repeated root prompt motifs \(>=2x\): "\/universal-skills:repo-next"=2x/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
