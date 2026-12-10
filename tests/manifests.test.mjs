import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripBom } from "../scripts/host-compat.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plugin.json and hooks.json are valid, zero custom agents, and zero active PreToolUse hooks by default", () => {
  const manifest = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8")));
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName);
  assert.ok(manifest.version);
  assert.ok(manifest.logo);
  assert.equal(fs.existsSync(path.join(ROOT, manifest.logo)), true);
  assert.equal(fs.existsSync(path.join(ROOT, "agents")), false, "Must ship zero custom agents (R8 4x quota guard)");

  const hooks = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8")));
  const group = hooks["workflow-hygiene-lifecycle"];
  assert.ok(group);
  assert.ok(Array.isArray(group.SessionStart) && group.SessionStart.length === 1);
  assert.ok(Array.isArray(group.PostToolUse) && group.PostToolUse.length === 1);
  assert.equal(group.PostToolUse[0].matcher, "run_command|call_mcp_tool|mcp_.*");
  assert.ok(Array.isArray(group.PostToolUse[0].hooks) && group.PostToolUse[0].hooks.length === 1);
  assert.ok(Array.isArray(group.PreInvocation) && group.PreInvocation.length === 1);
  assert.ok(Array.isArray(group.PostInvocation) && group.PostInvocation.length === 1);
  assert.ok(Array.isArray(group.Stop) && group.Stop.length === 1);

  // R1 / AE1: default plugin hooks.json must ship zero active PreToolUse handlers (0 ms overhead on run_command)
  for (const [name, cfg] of Object.entries(hooks)) {
    if (cfg?.enabled === false) continue;
    assert.equal(cfg?.PreToolUse, undefined, `Hook group ${name} must not ship active PreToolUse by default`);
  }

  const serializedHooks = JSON.stringify(hooks);
  assert.equal(serializedHooks.includes("$PLUGIN_ROOT"), false);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal check for disallowed hook placeholder
  assert.equal(serializedHooks.includes("${PLUGIN_ROOT}"), false);
  assert.equal(serializedHooks.includes("python3"), false);
  assert.equal(
    serializedHooks.includes(".agents"),
    false,
    "Hooks loader must not fall back to untrusted workspace .agents/plugins",
  );

  const biome = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "biome.json"), "utf8")));
  assert.ok(Array.isArray(biome.files?.includes));
  assert.equal(
    biome.files.includes.some((pattern) => pattern.endsWith(".md")),
    false,
    "Biome must not format SKILL.md or Markdown files",
  );

  const rules = fs.readFileSync(path.join(ROOT, "rules", "AGENTS.md"), "utf8");
  assert.equal(rules.includes("/root/"), false, "Rules must not hardcode root home path"); // leak-check-ignore
  assert.match(rules, /\*\*R8 —/);
});

function assertStrictYamlFrontmatter(frontmatter, label) {
  const lines = frontmatter.split(/\r?\n/);
  let blockIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (blockIndent >= 0) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }
    const kv = /^([ \t]*)([A-Za-z0-9_-]+):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!kv) continue;
    const key = kv[2];
    const rawVal = (kv[3] ?? "").trim();
    if (!rawVal) continue;
    if (/^[>|][+-]?\d*$/.test(rawVal) || /^[>|]\d+[+-]?$/.test(rawVal)) {
      blockIndent = kv[1].length;
      continue;
    }
    const isQuoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
    if (isQuoted) continue;
    assert.equal(
      /:(?:\s|$)/.test(rawVal),
      false,
      `${label} frontmatter field "${key}" contains unquoted ":" followed by space/EOL (breaks strict YAML parsers such as agy 1.3.5); quote it or use ">-"`,
    );
    assert.equal(
      /\s#/.test(rawVal),
      false,
      `${label} frontmatter field "${key}" contains unquoted " #" (treated as YAML comment); quote it or use ">-"`,
    );
  }
}

test("every skill folder in workflow-hygiene has valid strict-YAML SKILL.md frontmatter and <=24KB", () => {
  const skillsDir = path.join(ROOT, "skills");
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  assert.ok(entries.length >= 3);
  for (const entry of entries) {
    const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
    assert.equal(fs.existsSync(skillMd), true, `Missing SKILL.md in ${entry.name}`);
    const content = stripBom(fs.readFileSync(skillMd, "utf8"));
    assert.ok(Buffer.byteLength(content, "utf8") <= 24_000, `${entry.name}/SKILL.md exceeds 24KB limit`);
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    assert.ok(fmMatch, `Missing or unclosed YAML frontmatter in ${entry.name}/SKILL.md`);
    assertStrictYamlFrontmatter(fmMatch[1], `${entry.name}/SKILL.md`);
    const nameMatch = /^name:\s*(.+)$/m.exec(fmMatch[1]);
    assert.ok(nameMatch, `Missing frontmatter name in ${entry.name}/SKILL.md`);
    const parsedName = nameMatch[1]
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();
    assert.equal(parsedName, entry.name, `Frontmatter name mismatch in ${entry.name}/SKILL.md`);
  }
  assert.throws(
    () => assertStrictYamlFrontmatter("name: demo\ndescription: A (CLI, WSL): checks stuff", "fixture"),
    /unquoted ":"/,
  );
});

test("hooks.json inline ESM loaders execute cleanly on hit and fail open with {} when plugin dir is absent", () => {
  const hooks = JSON.parse(stripBom(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8")));
  const group = hooks["workflow-hygiene-lifecycle"];
  const commands = [
    group.SessionStart[0].command,
    group.PostToolUse[0].hooks[0].command,
    group.PreInvocation[0].command,
    group.PostInvocation[0].command,
    group.Stop[0].command,
  ];

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "wh-loader-miss-"));
  try {
    for (const cmd of commands) {
      // Hit path (PLUGIN_ROOT points to this repo) with empty stdin -> valid {} JSON
      const hit = spawnSync(cmd, {
        shell: true,
        input: "{}",
        encoding: "utf8",
        env: { ...process.env, PLUGIN_ROOT: ROOT },
        windowsHide: true,
      });
      assert.equal(hit.status, 0, `Loader hit failed: ${hit.stderr}`);
      assert.deepEqual(JSON.parse(hit.stdout.trim()), {});

      // Miss path (fully isolated HOME/USERPROFILE/GEMINI_HOME/cwd) -> hit===0 fails open with {}
      const miss = spawnSync(cmd, {
        shell: true,
        cwd: emptyDir,
        input: "{}",
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: emptyDir,
          USERPROFILE: emptyDir,
          GEMINI_HOME: path.join(emptyDir, ".gemini"),
          PLUGIN_ROOT: path.join(emptyDir, "missing-1"),
          AGY_PLUGIN_ROOT: path.join(emptyDir, "missing-2"),
        },
        windowsHide: true,
      });
      assert.equal(miss.status, 0, `Loader miss failed: ${miss.stderr}`);
      assert.deepEqual(JSON.parse(miss.stdout.trim()), {});
    }
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
