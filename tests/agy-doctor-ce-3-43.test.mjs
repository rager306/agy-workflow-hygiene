import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../skills/agy-doctor/scripts/doctor.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("agy-doctor flags retired CE 3.43 skill references without false-positiving on replacements", (t) => {
  const tmp = makeTempDir("agy-doc-ce-skills-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  const globalRules = path.join(geminiHome, "config", "rules");
  const wsDir = path.join(tmp, "repo-demo");
  const wsRules = path.join(wsDir, ".agents", "rules");
  fs.mkdirSync(globalRules, { recursive: true });
  fs.mkdirSync(wsRules, { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, "AGENTS.md"),
    "Use /ce-commit and ce-worktree for changes; avoid ce-compound-refresh.\n",
  );
  fs.writeFileSync(
    path.join(wsRules, "clean.md"),
    "Always ship via /ce-commit-push-pr and refresh via /ce-compound refresh.\n",
  );
  fs.writeFileSync(path.join(globalRules, "global-retired.md"), "Run /ce-promote or ce-test-xcode after release.\n");

  const report = runDoctor({
    homeDir: tmp,
    workspace: wsDir,
    env: { HOME: tmp, USERPROFILE: tmp, GEMINI_HOME: geminiHome },
  });
  const retiredFindings = report.findings.filter((f) => f.code === "ce-retired-skill-ref");
  assert.equal(retiredFindings.length, 2);

  const wsHit = retiredFindings.find((f) => f.target === path.resolve(wsDir, "AGENTS.md"));
  assert.ok(wsHit);
  assert.match(wsHit.message, /ce-commit -> \/ce-commit-push-pr/);
  assert.match(wsHit.message, /ce-worktree ->/);
  assert.match(wsHit.message, /ce-compound-refresh -> \/ce-compound refresh/);

  const globalHit = retiredFindings.find((f) => f.target === path.resolve(globalRules, "global-retired.md"));
  assert.ok(globalHit);
  assert.match(globalHit.message, /ce-promote ->/);
  assert.match(globalHit.message, /ce-test-xcode ->/);
});

test("agy-doctor flags active retired CE config keys and ignores commented examples", (t) => {
  const tmp = makeTempDir("agy-doc-ce-cfg-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  const wsDir = path.join(tmp, "repo-demo");
  const ceDir = path.join(wsDir, ".compound-engineering");
  fs.mkdirSync(ceDir, { recursive: true });

  fs.writeFileSync(
    path.join(ceDir, "config.yaml"),
    [
      "# ce-config-template-version: 14",
      "docs_root: .compound-engineering/artifacts",
      "# packs:",
      "work_engine_mode: prefer",
      "ce_promote_spiral_optout: true",
      "plan_use_fable: true",
      "pr_branding: true",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(ceDir, "config.local.yaml"),
    ["# commented work_engine_effort:", "packs:", "  - source: ./local-pack", "work_delegate_model: codex"].join("\n"),
  );

  const report = runDoctor({
    homeDir: tmp,
    workspace: wsDir,
    env: { HOME: tmp, USERPROFILE: tmp, GEMINI_HOME: geminiHome },
  });
  const cfgFindings = report.findings.filter((f) => f.code === "ce-retired-config-keys");
  assert.equal(cfgFindings.length, 2);
  const mainCfg = cfgFindings.find((f) => f.target.endsWith("config.yaml"));
  assert.ok(mainCfg);
  assert.match(mainCfg.message, /work_engine_mode/);
  assert.match(mainCfg.message, /ce_promote_spiral_optout/);
  assert.match(mainCfg.message, /plan_use_fable/);
  assert.match(mainCfg.message, /pr_branding/);
  assert.doesNotMatch(mainCfg.message, /\bpacks\b/);

  const localCfg = cfgFindings.find((f) => f.target.endsWith("config.local.yaml"));
  assert.ok(localCfg);
  assert.match(localCfg.message, /\bpacks\b/);
  assert.match(localCfg.message, /work_delegate_model/);
  assert.doesNotMatch(localCfg.message, /work_engine_effort/);
});

test("agy-doctor flags missing plugin.json component paths while allowing inline hooks and valid files", (t) => {
  const tmp = makeTempDir("agy-doc-manifest-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  const pluginsRoot = path.join(geminiHome, "config", "plugins");
  const goodDir = path.join(pluginsRoot, "good-plugin");
  const badDir = path.join(pluginsRoot, "bad-plugin");
  fs.mkdirSync(path.join(goodDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(goodDir, "skills"), { recursive: true });
  fs.mkdirSync(badDir, { recursive: true });

  fs.writeFileSync(path.join(goodDir, "assets", "logo.svg"), "<svg/>");
  fs.writeFileSync(path.join(goodDir, "extra-cmd.md"), "# cmd\n");
  fs.writeFileSync(
    path.join(goodDir, "plugin.json"),
    JSON.stringify({
      name: "good-plugin",
      version: "1.0.0",
      logo: "assets/logo.svg",
      skills: ["skills"],
      commands: ["./extra-cmd.md"],
      hooks: [{ Stop: [] }],
    }),
  );

  fs.writeFileSync(
    path.join(badDir, "plugin.json"),
    JSON.stringify({
      name: "bad-plugin",
      version: "1.0.0",
      logo: "assets/missing.svg",
      skills: ["./missing-skills"],
      agents: ["../good-plugin/extra-cmd.md"],
      commands: ["C:\\abs\\escape.md", "/etc/hosts"],
      hooks: ["./missing-hooks.json", { Stop: [] }],
    }),
  );

  const report = runDoctor({
    homeDir: tmp,
    env: { HOME: tmp, USERPROFILE: tmp, GEMINI_HOME: geminiHome },
  });
  const missingFindings = report.findings.filter((f) => f.code === "plugin-manifest-missing-path");
  assert.equal(missingFindings.length, 1);
  assert.match(missingFindings[0].message, /bad-plugin/);
  assert.match(missingFindings[0].message, /logo:assets\/missing\.svg/);
  assert.match(missingFindings[0].message, /skills:\.\/missing-skills/);
  assert.match(missingFindings[0].message, /agents:\.\.\/good-plugin\/extra-cmd\.md/);
  assert.match(missingFindings[0].message, /commands:C:\\abs\\escape\.md/);
  assert.match(missingFindings[0].message, /commands:\/etc\/hosts/);
  assert.match(missingFindings[0].message, /hooks:\.\/missing-hooks\.json/);
});
