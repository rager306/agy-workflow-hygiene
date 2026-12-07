import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildWorkspaceSnapshot,
  handleSessionStart,
  isUnsafeSnapshotRoot,
  MAX_SNAPSHOT_BYTES,
} from "../scripts/session-start-snapshot.mjs";

test("isUnsafeSnapshotRoot blocks dynamic OS roots, home, and parent users dir", () => {
  const fakeUsersParent = path.join(os.tmpdir(), "users");
  const fakeHome = path.join(fakeUsersParent, "dev-home");
  const dynamicEnv = {
    SystemRoot: path.join(os.tmpdir(), "CustomWin"),
    ProgramFiles: path.join(os.tmpdir(), "CustomProgFiles"),
  };
  assert.equal(isUnsafeSnapshotRoot(fakeHome, fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(fakeUsersParent, fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(dynamicEnv.SystemRoot, fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(dynamicEnv.ProgramFiles, fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(path.parse(fakeHome).root, fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(os.tmpdir(), fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot("", fakeHome, dynamicEnv), true);
  assert.equal(isUnsafeSnapshotRoot(path.join(fakeHome, "project-a"), "", dynamicEnv), false);
  assert.equal(isUnsafeSnapshotRoot(path.join(fakeHome, "project-a"), fakeHome, dynamicEnv), false);
});

test("buildWorkspaceSnapshot excludes truncation sentinel from entry count and handles UTF-8 BOM package.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-snap-many-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      `\uFEFF${JSON.stringify({ name: "bom-demo", scripts: { build: "node build.mjs" } })}`,
      "utf8",
    );
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(path.join(tmp, `file-${String(i).padStart(2, "0")}.txt`), "x\n", "utf8");
    }
    const snap = buildWorkspaceSnapshot(tmp);
    assert.ok(snap);
    assert.match(snap.text, /package\.json scripts: build/);
    assert.match(snap.text, /\.\.\. \(\+\d+ more top-level entries\)/);
    assert.match(snap.badge, /24 top entries/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildWorkspaceSnapshot emits <=1.5KiB snapshot with tree and entrypoints, skipping node_modules/target", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-snap-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"));
    fs.mkdirSync(path.join(tmp, "node_modules", "bigpkg"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "target", "debug"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src", "index.ts"), "export {};\n", "utf8");
    fs.writeFileSync(
      path.join(tmp, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "node --test", lint: "eslint ." } }),
      "utf8",
    );
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), '[workspace]\nmembers = ["crates/a"]\n', "utf8");
    fs.writeFileSync(path.join(tmp, "Justfile"), "gate:\n  echo ok\ncheck crate:\n  echo ok\n", "utf8");

    const snap = buildWorkspaceSnapshot(tmp);
    assert.ok(snap);
    assert.ok(Buffer.byteLength(snap.text, "utf8") <= MAX_SNAPSHOT_BYTES);
    assert.match(snap.text, /\[Workspace Snapshot\]/);
    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    assert.ok(snap.text.includes(`workflow-hygiene@${manifestVer}`));
    assert.ok(snap.badge.includes(`workflow-hygiene@${manifestVer}`));
    assert.match(snap.text, /package\.json scripts: test, lint/);
    assert.match(snap.text, /Cargo\.toml \(Rust workspace\)/);
    assert.match(snap.text, /Justfile recipes: gate, check/);
    assert.match(snap.text, /src\/ \(index\.ts\)/);
    assert.equal(snap.text.includes("node_modules"), false);
    assert.equal(snap.text.includes("target/"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSessionStart skips subagents and honors AGY_WORKFLOW_HYGIENE_SNAPSHOT=off", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wh-snap-opt-"));
  try {
    fs.writeFileSync(path.join(tmp, "README.md"), "# hi\n", "utf8");
    assert.deepEqual(handleSessionStart({ cwd: tmp, isSubagent: true }, {}), {});
    assert.deepEqual(handleSessionStart({ cwd: tmp }, { AGY_WORKFLOW_HYGIENE_SNAPSHOT: "off" }), {});
    const res = handleSessionStart({ cwd: tmp }, {});
    assert.equal(res.injectSteps?.length, 1);
    assert.match(res.injectSteps[0].systemMessage.systemMessage, /\[Workspace Snapshot\]/);
    assert.equal(res.injectSteps[0].systemMessage.metadata, undefined);

    // Unsafe cwd falls back cleanly to valid workspacePaths[0]
    const wsRes = handleSessionStart({ cwd: os.homedir(), workspacePaths: [tmp] }, { HOME: os.homedir() });
    assert.equal(wsRes.injectSteps?.length, 1);
    assert.match(wsRes.injectSteps[0].systemMessage.systemMessage, /\[Workspace Snapshot\]/);
    assert.equal(wsRes.injectSteps[0].systemMessage.metadata, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
