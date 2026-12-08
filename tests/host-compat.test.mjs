import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  detectSurface,
  discoverBrainDirs,
  discoverBuiltinSkillDirs,
  isSubagentPayload,
  isSubagentTranscript,
  readJsonFileSafe,
  readPluginManifest,
  readPluginVersion,
  resolveDataDirs,
  resolveGeminiConfigDir,
  resolveGeminiHome,
  stripBom,
  writeFileAtomic,
} from "../scripts/host-compat.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("stripBom, readJsonFileSafe, and writeFileAtomic handle BOM, errors, and temp cleanup", () => {
  const tmp = makeTempDir("wh-hc-io-");
  try {
    assert.equal(stripBom("\uFEFFhello"), "hello");
    assert.equal(stripBom("plain"), "plain");

    const goodPath = path.join(tmp, "nested", "good.json");
    writeFileAtomic(goodPath, `\uFEFF${JSON.stringify({ ok: true })}\n`);
    assert.deepEqual(readJsonFileSafe(goodPath), { ok: true });

    const badPath = path.join(tmp, "bad.json");
    fs.writeFileSync(badPath, "{invalid", "utf8");
    assert.equal(readJsonFileSafe(badPath), null);
    assert.equal(readJsonFileSafe(path.join(tmp, "missing.json")), null);

    // Rename into an existing directory throws and must clean up the .tmp.<pid> file
    const dirTarget = path.join(tmp, "as-dir");
    fs.mkdirSync(dirTarget);
    assert.throws(() => writeFileAtomic(dirTarget, "content"));
    assert.equal(fs.existsSync(`${dirTarget}.tmp.${process.pid}`), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isSubagentPayload and isSubagentTranscript handle BOM and >64 KiB first line", () => {
  const tmp = makeTempDir("wh-hc-sub-");
  try {
    assert.equal(isSubagentPayload({ isSubagent: true }), true);
    assert.equal(isSubagentPayload({ parentConversationId: "parent-1" }), true);
    assert.equal(isSubagentPayload({ parentConversationId: "  " }), false);

    const bomSub = path.join(tmp, "bom-sub.jsonl");
    fs.writeFileSync(
      bomSub,
      `\uFEFF${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      })}\n`,
      "utf8",
    );
    assert.equal(isSubagentTranscript(bomSub), true);

    // Large (>80 KiB) first-line subagent SYSTEM_MESSAGE must still be detected
    const bigSub = path.join(tmp, "big-sub.jsonl");
    fs.writeFileSync(
      bigSub,
      `${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. ${"A".repeat(80_000)}`,
      })}\n`,
      "utf8",
    );
    assert.equal(isSubagentTranscript(bigSub), true);

    const sdkSub = path.join(tmp, "sdk-sub.jsonl");
    fs.writeFileSync(
      sdkSub,
      `${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM_SDK",
        content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
      })}\n`,
      "utf8",
    );
    assert.equal(isSubagentTranscript(sdkSub), true);

    const rootFile = path.join(tmp, "root.jsonl");
    fs.writeFileSync(rootFile, `\uFEFF${JSON.stringify({ type: "USER_INPUT", content: "hello" })}\n`, "utf8");
    assert.equal(isSubagentTranscript(rootFile), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectSurface, discoverBrainDirs, resolveGeminiConfigDir, and discoverBuiltinSkillDirs honor GEMINI_HOME and app/desktop parity", () => {
  const tmp = makeTempDir("wh-hc-surf-");
  try {
    const customGemini = path.join(tmp, "custom-gemini");
    const appDataDir = path.join(tmp, "appdata", "antigravity");
    const appBrain = path.join(appDataDir, "brain");
    const ideBuiltin = path.join(customGemini, "antigravity-ide", "builtin", "skills");
    fs.mkdirSync(appBrain, { recursive: true });
    fs.mkdirSync(ideBuiltin, { recursive: true });

    const env = { GEMINI_HOME: customGemini, ANTIGRAVITY_APP_DATA_DIR: appDataDir };
    assert.equal(detectSurface({ env }), "app");
    assert.equal(resolveGeminiHome({ env, homeDir: tmp }), path.resolve(customGemini));
    assert.equal(resolveGeminiConfigDir({ env, homeDir: tmp }), path.join(path.resolve(customGemini), "config"));

    const foundApp = discoverBrainDirs({ surface: "app", env, homeDir: tmp });
    assert.equal(foundApp.length, 1);
    assert.equal(foundApp[0].surface, "app");
    assert.equal(foundApp[0].dir, path.resolve(appBrain));

    // "desktop" alias must match the same directory
    const foundDesktop = discoverBrainDirs({ surface: "desktop", env, homeDir: tmp });
    assert.equal(foundDesktop.length, 1);
    assert.equal(foundDesktop[0].dir, path.resolve(appBrain));

    const builtins = discoverBuiltinSkillDirs({ env, homeDir: tmp });
    assert.deepEqual(builtins, [path.resolve(ideBuiltin)]);

    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    assert.equal(readPluginVersion(import.meta.url), manifestVer);
    assert.equal(readPluginManifest(import.meta.url).name, "workflow-hygiene");
    assert.equal(readPluginVersion("not-a-file-url"), "unknown");

    // P1 split-brain fix: hook PLUGIN_DATA and agent shell ANTIGRAVITY_APP_DATA_DIR resolve to the same directory
    const expectedPluginData = path.join(path.resolve(appDataDir), "plugin_data", "workflow-hygiene");
    assert.equal(resolveDataDirs({ PLUGIN_DATA: expectedPluginData }).baseDir, expectedPluginData);
    assert.equal(resolveDataDirs({ ANTIGRAVITY_APP_DATA_DIR: appDataDir }).baseDir, expectedPluginData);
    assert.equal(
      resolveDataDirs({ AGY_WORKFLOW_HYGIENE_DATA_DIR: path.join(tmp, "explicit"), PLUGIN_DATA: expectedPluginData })
        .baseDir,
      path.join(tmp, "explicit"),
    );

    // Single existing surface plugin_data directory is discovered when ANTIGRAVITY_APP_DATA_DIR is unset
    const cliPluginData = path.join(customGemini, "antigravity-cli", "plugin_data", "workflow-hygiene");
    fs.mkdirSync(cliPluginData, { recursive: true });
    assert.equal(resolveDataDirs({ GEMINI_HOME: customGemini }, { homeDir: tmp }).baseDir, path.resolve(cliPluginData));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
