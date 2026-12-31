import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BG_TASK_LOG_BLOAT_BYTES, runDoctor } from "../skills/agy-doctor/scripts/doctor.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("agy-doctor detects OAuth DCR failures in dated cli-*.log, git core.fsmonitor=true, and >=50 MiB task logs", (t) => {
  const tmp = makeTempDir("agy-doc-167-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  const logDir = path.join(geminiHome, "antigravity-cli", "log");
  const taskDir = path.join(geminiHome, "antigravity-cli", "brain", "conv-demo", ".system_generated", "tasks");
  const wsDir = path.join(tmp, "repo-demo");
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".git"), { recursive: true });

  fs.writeFileSync(
    path.join(logDir, "cli-20261231_120000.log"),
    "W1231 12:00:01 mcp_auth.go:1985] OAuth setup failed for demo-oauth-mcp: OAuth client ID required: server supports neither client ID metadata documents nor dynamic client registration\n",
  );
  fs.writeFileSync(path.join(wsDir, ".git", "config"), "[core]\n\tfsmonitor = true\n");

  const bigLog = path.join(taskDir, "task-1.log");
  const fd = fs.openSync(bigLog, "w");
  try {
    fs.ftruncateSync(fd, BG_TASK_LOG_BLOAT_BYTES);
  } finally {
    fs.closeSync(fd);
  }

  const report = runDoctor({
    homeDir: tmp,
    workspace: wsDir,
    env: { HOME: tmp, USERPROFILE: tmp, GEMINI_HOME: geminiHome },
  });
  const codes = new Set(report.findings.map((f) => f.code));
  assert.equal(codes.has("cli-mcp-oauth-dcr-failed"), true);
  assert.equal(codes.has("git-fsmonitor-plugin-install"), true);
  assert.equal(codes.has("bg-task-log-bloat"), true);
});
