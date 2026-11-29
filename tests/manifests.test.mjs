import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("plugin.json and hooks.json are valid and contain zero custom agents or /root hardcodes", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName);
  assert.ok(manifest.version);
  assert.ok(manifest.logo);
  assert.equal(fs.existsSync(path.join(ROOT, manifest.logo)), true);
  assert.equal(fs.existsSync(path.join(ROOT, "agents")), false, "Must ship zero custom agents (R8 4x quota guard)");

  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
  const group = hooks["workflow-hygiene-lifecycle"];
  assert.ok(group);
  assert.ok(Array.isArray(group.SessionStart) && group.SessionStart.length === 1);
  assert.ok(Array.isArray(group.PreInvocation) && group.PreInvocation.length === 1);
  assert.ok(Array.isArray(group.Stop) && group.Stop.length === 1);
  const serializedHooks = JSON.stringify(hooks);
  assert.equal(serializedHooks.includes("$PLUGIN_ROOT"), false);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal check for disallowed hook placeholder
  assert.equal(serializedHooks.includes("${PLUGIN_ROOT}"), false);
  assert.equal(serializedHooks.includes("python3"), false);

  const biome = JSON.parse(fs.readFileSync(path.join(ROOT, "biome.json"), "utf8"));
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
