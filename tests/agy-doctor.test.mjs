import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  extractPinnedInvariants,
  extractPreCheckpointContext,
  handlePreInvocation,
} from "../scripts/herdr-compact-hook.mjs";
import { isPluginInstalled, resolveSharedSessionId } from "../scripts/host-compat.mjs";
import { handleSessionStart } from "../scripts/session-start-snapshot.mjs";
import { runDoctor } from "../skills/agy-doctor/scripts/doctor.mjs";

test("resolveSharedSessionId prefers rootConversationId then parentConversationId then conversationId", () => {
  assert.equal(resolveSharedSessionId({ rootConversationId: "root-1", conversationId: "sub-1" }), "root-1");
  assert.equal(resolveSharedSessionId({ parentConversationId: "par-1", conversationId: "sub-1" }), "par-1");
  assert.equal(resolveSharedSessionId({ conversationId: "conv-1" }), "conv-1");
  assert.equal(resolveSharedSessionId({}), "");
});

test("session-start-snapshot skips duplicate tree when agy-fast is installed unless forced", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-fast-dedup-"));
  try {
    const geminiHome = path.join(tmp, ".gemini");
    const fastDir = path.join(geminiHome, "config", "plugins", "agy-fast");
    fs.mkdirSync(fastDir, { recursive: true });
    fs.writeFileSync(path.join(fastDir, "plugin.json"), JSON.stringify({ name: "agy-fast", version: "0.2.10" }));

    const ws = path.join(tmp, "project");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test" } }));

    const env = { GEMINI_HOME: geminiHome, HOME: tmp };
    assert.equal(isPluginInstalled("agy-fast", { env, homeDir: tmp }), true);

    // Deduped when agy-fast is installed
    assert.deepEqual(handleSessionStart({ workspacePaths: [ws] }, env, { homeDir: tmp }), {});

    // Explicit force still emits snapshot
    const forced = handleSessionStart(
      { workspacePaths: [ws] },
      { ...env, AGY_WORKFLOW_HYGIENE_SNAPSHOT: "force" },
      { homeDir: tmp },
    );
    assert.equal(forced.injectSteps?.length, 1);
    assert.match(forced.injectSteps[0].systemMessage.systemMessage, /\[Workspace Snapshot\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("anti-amnesia post-compaction ledger injects pinned invariants, pre-checkpoint edited files, and last check status", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-anti-amnesia-"));
  try {
    const ws = path.join(tmp, "workspace");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, "AGENTS.md"),
      [
        "# Guide",
        "## Core Invariants",
        "- NEVER add custom agents/*.md to public plugins (4x quota).",
        "- Always preserve API v1 wire compatibility.",
        "```bash",
        "- NEVER match code fence content",
        "```",
      ].join("\n"),
      "utf8",
    );

    const invs = extractPinnedInvariants(ws);
    assert.equal(invs.length, 2);
    assert.match(invs[0], /NEVER add custom agents/);

    const tpath = path.join(tmp, "transcript.jsonl");
    const rows = [
      { type: "USER_INPUT", step_index: 1, content: "refactor auth" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [{ name: "edit_file", arguments: { Path: path.join(ws, "src/auth.mjs") } }],
      },
      { type: "GENERIC", step_index: 3, content: "ok" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        tool_calls: [
          {
            id: "c1",
            name: "run_command",
            arguments: { CommandLine: "node --test tests/auth.test.mjs", toolSummary: "Auth unit tests" },
          },
        ],
      },
      { type: "GENERIC", step_index: 5, tool_call_id: "c1", content: "Command exited with code 0." },
      { type: "CHECKPOINT", step_index: 6, content: "compacted" },
    ];
    fs.writeFileSync(tpath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const pre = extractPreCheckpointContext(tpath, 6, ws);
    assert.deepEqual(pre.editedFiles, ["src/auth.mjs"]);
    assert.equal(pre.lastCheck, "Auth unit tests: passed");

    // Live Antigravity schema: tc.args with JSON-encoded strings + FIFO GENERIC (no tc.id / tool_call_id)
    const liveTp = path.join(tmp, "live-transcript.jsonl");
    const liveRows = [
      { type: "USER_INPUT", step_index: 1, content: "edit and test" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(path.join(ws, "src/auth.mjs")) } },
          { name: "edit_file", args: { Path: JSON.stringify(path.join(ws, "src/auth.mjs")) } },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify("node --test tests/auth.test.mjs"),
              toolSummary: JSON.stringify("Live FIFO tests"),
            },
          },
        ],
      },
      { type: "GENERIC", step_index: 3, content: "Showing lines 1-10 of 10" },
      { type: "GENERIC", step_index: 4, content: "Made 1 replacement" },
      { type: "GENERIC", step_index: 5, content: "Command exited with code 0." },
      { type: "CHECKPOINT", step_index: 6, content: "compacted" },
    ];
    fs.writeFileSync(liveTp, `${liveRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const livePre = extractPreCheckpointContext(liveTp, 6, ws);
    assert.deepEqual(livePre.editedFiles, ["src/auth.mjs"]);
    assert.deepEqual(livePre.recentReads, ["src/auth.mjs"]);
    assert.equal(livePre.lastCheck, "Live FIFO tests: passed");

    const env = { AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "data") };
    const out = handlePreInvocation(
      { conversationId: "conv-amnesia-1", transcriptPath: tpath, workspacePaths: [ws] },
      env,
    );
    assert.equal(out.injectSteps?.length, 1);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /Pre-checkpoint edited files \(re-read before further edits\): src\/auth\.mjs/);
    assert.match(msg, /Last verification before checkpoint: Auth unit tests: passed/);
    assert.match(msg, /Pinned invariants \(do not violate\):.*NEVER add custom agents/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("agy-doctor detects 4x custom agents, 20K rules budget, duplicate plugins, PreToolUse {} deny trap, and MCP bloat", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-doctor-"));
  try {
    const geminiHome = path.join(tmp, ".gemini");
    const cfgDir = path.join(geminiHome, "config");
    const ws = path.join(tmp, "repo");
    fs.mkdirSync(path.join(cfgDir, "plugins", "demo-plugin", "agents"), { recursive: true });
    fs.mkdirSync(path.join(geminiHome, "antigravity-cli", "plugins", "demo-plugin"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".agents", "rules"), { recursive: true });

    // Clean duplicate plugins + custom agent
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "demo-plugin", "plugin.json"),
      JSON.stringify({ name: "demo-plugin", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(geminiHome, "antigravity-cli", "plugins", "demo-plugin", "plugin.json"),
      JSON.stringify({ name: "demo-plugin", version: "0.9.0" }),
    );
    fs.writeFileSync(path.join(cfgDir, "plugins", "demo-plugin", "agents", "expensive.md"), "# custom agent\n");

    // Bad hooks.json with PreToolUse empty {} fallback, $PLUGIN_ROOT, and grouped SessionStart (#1096)
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "demo-plugin", "hooks.json"),
      JSON.stringify({
        bad: {
          SessionStart: [{ hooks: [{ type: "command", command: "node -e \"process.stdout.write('{}')\"" }] }],
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: "node -e \"process.stdout.write('{}')\"" }],
            },
          ],
          Stop: [{ type: "command", command: "python3 $PLUGIN_ROOT/stop.py" }],
        },
      }),
    );

    // Oversized always_on rules (> 20K tokens => > 80KB)
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "rule ".repeat(17_000), "utf8");

    // 6 enabled MCP servers + 1 orphaned cache dir duplicated across CLI & App + 1 plugin-bundled MCP server
    const mcpServers = {};
    for (let i = 1; i <= 6; i += 1) mcpServers[`srv${i}`] = { command: "node", args: ["s.js"] };
    fs.writeFileSync(path.join(cfgDir, "mcp_config.json"), JSON.stringify({ mcpServers }));
    fs.mkdirSync(path.join(geminiHome, "antigravity-cli", "mcp", "orphaned-srv"), { recursive: true });
    fs.writeFileSync(path.join(geminiHome, "antigravity-cli", "mcp", "orphaned-srv", "tool.json"), "{}");
    fs.mkdirSync(path.join(geminiHome, "antigravity", "mcp", "orphaned-srv"), { recursive: true });
    fs.writeFileSync(path.join(geminiHome, "antigravity", "mcp", "orphaned-srv", "tool.json"), "{}");
    fs.mkdirSync(path.join(cfgDir, "plugins", "bundled-mcp-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "bundled-mcp-plugin", "plugin.json"),
      JSON.stringify({ name: "bundled-mcp-plugin", version: "1.0.0", mcpServers: { docs: { command: "node" } } }),
    );
    fs.mkdirSync(path.join(geminiHome, "antigravity-cli", "mcp", "bundled-mcp-plugin_docs"), { recursive: true });
    fs.writeFileSync(
      path.join(geminiHome, "antigravity-cli", "mcp", "bundled-mcp-plugin_docs", "search.json"),
      JSON.stringify({ parameters: { anyOf: [{ type: "string" }, { type: "number" }] } }),
    );
    fs.writeFileSync(
      path.join(geminiHome, "antigravity-cli", "mcp", "bundled-mcp-plugin_docs", "desc-only.json"),
      JSON.stringify({ description: 'Mentions "anyOf": in plain prose only', parameters: { type: "object" } }),
    );
    // 0-byte Hub summary DB triggers crash-loop recovery warning
    fs.mkdirSync(path.join(geminiHome, "antigravity"), { recursive: true });
    fs.writeFileSync(path.join(geminiHome, "antigravity", "agyhub_summaries_proto.pb"), "");

    const report = runDoctor({ env: { GEMINI_HOME: geminiHome, HOME: tmp }, homeDir: tmp, workspace: ws });
    const codes = new Set(report.findings.map((f) => f.code));
    assert.equal(codes.has("duplicate-plugin"), true);
    assert.equal(codes.has("custom-agent-4x-quota"), true);
    assert.equal(codes.has("rules-budget-exceeded"), true);
    assert.equal(codes.has("hooks-grouped-lifecycle-error"), true);
    assert.equal(codes.has("pretooluse-empty-object-deny"), true);
    assert.equal(codes.has("hook-plugin-root-var"), true);
    assert.equal(codes.has("hook-nonportable-shell"), true);
    assert.equal(codes.has("mcp-stale-cache-dir"), true);
    assert.equal(codes.has("mcp-schema-anyof-oneof"), true);
    assert.equal(report.summary.mcpAnyOfSchemas, 1);
    assert.equal(codes.has("hub-db-corrupt-or-empty"), true);
    assert.equal(
      report.summary.staleMcpCacheDirs,
      1,
      "Duplicate stale dirs must deduplicate and skip bundled plugin MCP",
    );
    assert.equal(codes.has("mcp-turn1-footprint"), true);
    assert.ok(report.summary.counts.ERROR >= 3);

    // Disabled plugins in config.json must be excluded, and agy-dream SessionStart must NOT trigger snapshot conflict
    fs.mkdirSync(path.join(cfgDir, "plugins", "agy-dream"), { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "agy-dream", "plugin.json"),
      JSON.stringify({ name: "agy-dream", version: "1.2.1" }),
    );
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "agy-dream", "hooks.json"),
      JSON.stringify({
        "agy-dream-lifecycle": {
          SessionStart: [{ type: "command", command: "node -e \"m.runCli('session-start')\"" }],
        },
      }),
    );
    fs.writeFileSync(
      path.join(cfgDir, "config.json"),
      JSON.stringify({ plugins: { "demo-plugin": { enabled: false } } }),
    );
    const cleanReport = runDoctor({ env: { GEMINI_HOME: geminiHome, HOME: tmp }, homeDir: tmp, workspace: ws });
    const cleanCodes = new Set(cleanReport.findings.map((f) => f.code));
    assert.equal(cleanCodes.has("custom-agent-4x-quota"), false, "Disabled plugin agents must be skipped");
    assert.equal(cleanCodes.has("duplicate-plugin"), false, "Disabled duplicate plugin must be skipped");
    assert.equal(cleanCodes.has("multiple-session-start-snapshots"), false, "agy-dream SessionStart is not a snapshot");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2.10.0 agy-doctor checks ~/.agents/skills duplicates, disabled MCP ACP bug, 24KB rule cap, 64-char plugin MCP prefix, dotdir/__pycache__, and bloated hub DB", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-doctor-v210-"));
  try {
    const geminiHome = path.join(tmp, ".gemini");
    const cfgDir = path.join(geminiHome, "config");
    const ws = path.join(tmp, "repo");
    fs.mkdirSync(path.join(tmp, ".agents", "skills", "shared-skill"), { recursive: true });
    fs.mkdirSync(path.join(cfgDir, "plugins", "long-plugin-name-for-mcp-prefix-test", "skills", "shared-skill"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(cfgDir, "plugins", "long-plugin-name-for-mcp-prefix-test", "__pycache__"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(ws, ".agents", "rules"), { recursive: true });

    fs.writeFileSync(path.join(tmp, ".agents", "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\n");
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "long-plugin-name-for-mcp-prefix-test", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\n---\n",
    );
    fs.writeFileSync(
      path.join(cfgDir, "plugins", "long-plugin-name-for-mcp-prefix-test", "plugin.json"),
      JSON.stringify({
        name: "long-plugin-name-for-mcp-prefix-test",
        version: "1.0.0",
        mcpServers: { "very-long-server-name": { command: "node" } },
      }),
    );

    // >24KB single rule file
    fs.writeFileSync(path.join(ws, ".agents", "rules", "huge.md"), "x".repeat(25_000), "utf8");

    // Disabled MCP server triggers #2446/#1088 warning
    fs.writeFileSync(
      path.join(cfgDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { "off-srv": { command: "node", disabled: true } } }),
    );

    // Bloated >= 50 MiB Hub DB
    fs.mkdirSync(path.join(geminiHome, "antigravity"), { recursive: true });
    const dbPath = path.join(geminiHome, "antigravity", "conversation_summaries.db");
    const fd = fs.openSync(dbPath, "w");
    fs.ftruncateSync(fd, 51 * 1024 * 1024);
    fs.closeSync(fd);

    const report = runDoctor({ env: { GEMINI_HOME: geminiHome, HOME: tmp }, homeDir: tmp, workspace: ws });
    const codes = new Set(report.findings.map((f) => f.code));
    assert.equal(codes.has("duplicate-skill"), true);
    assert.equal(codes.has("rule-file-size-cap"), true);
    assert.equal(codes.has("mcp-disabled-acp-bug"), true);
    assert.equal(codes.has("mcp-plugin-tool-name-64char"), true);
    assert.equal(codes.has("plugin-dotdir-or-pycache"), true);
    assert.equal(codes.has("hub-db-bloat"), true);
    assert.equal(report.summary.disabledMcpServers, 1);
    assert.equal(report.summary.duplicateSkills, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
