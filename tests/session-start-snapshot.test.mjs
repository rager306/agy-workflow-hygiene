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

test("isUnsafeSnapshotRoot blocks root, home, and OS directories", () => {
  const fakeHome = path.join(os.tmpdir(), "fake-home-dir");
  assert.equal(isUnsafeSnapshotRoot(fakeHome, fakeHome), true);
  assert.equal(isUnsafeSnapshotRoot(path.parse(fakeHome).root, fakeHome), true);
  assert.equal(isUnsafeSnapshotRoot("", fakeHome), true);
  assert.equal(isUnsafeSnapshotRoot(path.join(fakeHome, "project-a"), fakeHome), false);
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
    fs.writeFileSync(path.join(tmp, "Cargo.toml"), "[workspace]\nmembers = [\"crates/a\"]\n", "utf8");
    fs.writeFileSync(path.join(tmp, "Justfile"), "gate:\n  echo ok\ncheck crate:\n  echo ok\n", "utf8");

    const snap = buildWorkspaceSnapshot(tmp);
    assert.ok(snap);
    assert.ok(Buffer.byteLength(snap.text, "utf8") <= MAX_SNAPSHOT_BYTES);
    assert.match(snap.text, /\[Workspace Snapshot\]/);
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
