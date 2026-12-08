import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildGlobalHookCommand,
  getGlobalHookStatus,
  HOOK_NAME,
  handlePreToolUse,
  installGlobalHook,
  isSimpleCommand,
  parseManagerArgs,
  rewriteCommand,
  uninstallGlobalHook,
} from "../scripts/run-command-guard.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("isSimpleCommand rejects pipes, chains, redirects, subshells, and multiline scripts", () => {
  assert.equal(isSimpleCommand("gh run watch 12345"), true);
  assert.equal(isSimpleCommand("rg foo src/"), true);
  assert.equal(isSimpleCommand("rg foo src/ | head -n 50"), false);
  assert.equal(isSimpleCommand("set -euo pipefail && rg foo src/"), false);
  assert.equal(isSimpleCommand("rg foo src/; echo done"), false);
  assert.equal(isSimpleCommand("rg foo src/ > out.txt"), false);
  assert.equal(isSimpleCommand("rg $(echo foo) src/"), false);
  assert.equal(isSimpleCommand("rg `echo foo` src/"), false);
  assert.equal(isSimpleCommand("rg foo src/\necho done"), false);
  assert.equal(isSimpleCommand(""), false);
});

test("rewriteCommand applies conservative cross-platform allowlist rewrites and skips bounded or non-matching commands", () => {
  // Rewritten allowlist commands
  assert.equal(rewriteCommand("gh run watch 12345")?.command, "gh run watch 12345 --compact");
  assert.equal(rewriteCommand("gh run watch -- 12345")?.command, "gh run watch --compact -- 12345");
  assert.equal(rewriteCommand("cargo deny check")?.command, "cargo deny -L error check");
  assert.equal(rewriteCommand("rg foo src/")?.command, "rg --max-count 80 foo src/");
  assert.equal(rewriteCommand("git grep foo src/")?.command, "git grep -m 80 foo src/");
  assert.equal(rewriteCommand("grep -rn foo src/")?.command, "grep -m 80 -rn foo src/");
  assert.equal(rewriteCommand("docker compose pull")?.command, "docker compose pull -q");
  assert.equal(rewriteCommand("docker compose pull -- web")?.command, "docker compose pull -q -- web");
  assert.match(parseManagerArgs(["--hooks-path"]).error, /Missing value/);
  assert.match(parseManagerArgs(["--bogus"]).error, /Unknown argument/);
  assert.deepEqual(parseManagerArgs(["--hooks-path", "/tmp/h.json"]), {
    hooksPath: "/tmp/h.json",
    dryRun: false,
    error: "",
  });
  assert.deepEqual(parseManagerArgs(["--dry-run", "--hooks-path", "/tmp/h.json"]), {
    hooksPath: "/tmp/h.json",
    dryRun: true,
    error: "",
  });
  assert.equal(rewriteCommand("rg foo src/ # allow-raw"), null);
  assert.equal(rewriteCommand("gh run watch 123 # allow-shell"), null);
  assert.equal(rewriteCommand("rg foo src/", { env: { AGY_WORKFLOW_HYGIENE_COMMAND_GUARD: "0" } }), null);
  assert.equal(rewriteCommand('rg "foo -c bar" src/')?.command, 'rg --max-count 80 "foo -c bar" src/');
  assert.equal(rewriteCommand('rg --glob="foo -c bar" src/')?.command, 'rg --max-count 80 --glob="foo -c bar" src/');
  assert.equal(rewriteCommand('rg -e"foo -c bar" src/')?.command, 'rg --max-count 80 -e"foo -c bar" src/');
  assert.equal(rewriteCommand("grep 'opt -l' file.txt")?.command, "grep -m 80 'opt -l' file.txt");
  assert.equal(rewriteCommand("rg -- -c src/")?.command, "rg --max-count 80 -- -c src/");

  // Already-bounded or unrelated commands stay untouched
  assert.equal(rewriteCommand("gh run watch 12345 --compact"), null);
  assert.equal(rewriteCommand("cargo deny -L error check"), null);
  assert.equal(rewriteCommand("cargo deny -Lerror check"), null);
  assert.equal(rewriteCommand("cargo deny --log-level warn check"), null);
  assert.equal(rewriteCommand("rg --max-count 20 foo src/"), null);
  assert.equal(rewriteCommand("rg -m10 foo src/"), null);
  assert.equal(rewriteCommand("rg -c foo src/"), null);
  assert.equal(rewriteCommand("rg -nc foo src/"), null);
  assert.equal(rewriteCommand("rg --files src/"), null);
  assert.equal(rewriteCommand("rg-custom foo"), null);
  assert.equal(rewriteCommand("git grep -m 10 foo"), null);
  assert.equal(rewriteCommand("git grep -rl foo"), null);
  assert.equal(rewriteCommand("grep -l foo src/"), null);
  assert.equal(rewriteCommand("grep -rc foo src/"), null);
  assert.equal(rewriteCommand("docker compose pull -q"), null);
  assert.equal(rewriteCommand("git status --short"), null);
  assert.equal(rewriteCommand("set -euo pipefail && rg foo src/ | head -n 50"), null);
});

test("handlePreToolUse honors allow+overwrite contract, double-opt-in rtk delegation, and fail-open fallback", () => {
  // Non-run_command passes through with explicit decision:"allow" (Antigravity treats {} as deny)
  assert.deepEqual(handlePreToolUse({ toolCall: { name: "read_file", args: { Path: "a.js" } } }, {}), {
    decision: "allow",
  });

  // Native allow+overwrite
  assert.deepEqual(
    handlePreToolUse({ toolCall: { name: "run_command", args: { CommandLine: "gh run watch 99" } } }, {}),
    {
      decision: "allow",
      overwrite: { CommandLine: "gh run watch 99 --compact" },
    },
  );

  // Without AGY_WORKFLOW_HYGIENE_RTK=1, rtk probe is never called
  let probed = false;
  assert.deepEqual(
    handlePreToolUse(
      { toolCall: { name: "run_command", args: { CommandLine: "cargo test" } } },
      {},
      {
        isRtkAvailable: () => {
          probed = true;
          return true;
        },
      },
    ),
    { decision: "allow" },
  );
  assert.equal(probed, false);

  // With AGY_WORKFLOW_HYGIENE_RTK=1 and rtk available: delegates safe allowlisted command
  assert.deepEqual(
    handlePreToolUse(
      { toolCall: { name: "run_command", args: { CommandLine: "cargo test --workspace" } } },
      { AGY_WORKFLOW_HYGIENE_RTK: "1" },
      { isRtkAvailable: () => true },
    ),
    {
      decision: "allow",
      overwrite: { CommandLine: "rtk cargo test --workspace" },
    },
  );

  // With AGY_WORKFLOW_HYGIENE_RTK=1 and rtk missing: fails open with explicit decision:"allow"
  assert.deepEqual(
    handlePreToolUse(
      { toolCall: { name: "run_command", args: { CommandLine: "cargo test --workspace" } } },
      { AGY_WORKFLOW_HYGIENE_RTK: "1" },
      { isRtkAvailable: () => false },
    ),
    { decision: "allow" },
  );
  assert.deepEqual(
    handlePreToolUse(
      { toolCall: { name: "run_command", args: { CommandLine: "gh run watch 42" } } },
      { AGY_WORKFLOW_HYGIENE_RTK: "1" },
      { isRtkAvailable: () => false },
    ),
    {
      decision: "allow",
      overwrite: { CommandLine: "gh run watch 42 --compact" },
    },
  );
});

test("installGlobalHook, getGlobalHookStatus, and uninstallGlobalHook preserve sibling hooks and refuse malformed JSON", () => {
  const tmp = makeTempDir("wh-guard-hooks-");
  try {
    const hooksPath = path.join(tmp, "config", "hooks.json");
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    const sibling = {
      herdr: { PreInvocation: [{ type: "command", command: "echo herdr", timeout: 10 }] },
    };
    fs.writeFileSync(hooksPath, `\uFEFF${JSON.stringify(sibling, null, 2)}\n`, "utf8");

    assert.equal(getGlobalHookStatus({ hooksPath, env: {} }).installed, false);

    // Dry-run reports plan without mutating hooks.json or creating .bak
    const dry = installGlobalHook({ hooksPath, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.status, "dry_run");
    assert.equal(dry.wouldBackup, true);
    assert.equal(getGlobalHookStatus({ hooksPath, env: {} }).installed, false);
    assert.equal(fs.existsSync(`${hooksPath}.bak`), false);

    const ins1 = installGlobalHook({ hooksPath });
    assert.equal(ins1.ok, true);
    assert.equal(ins1.backupPath, `${hooksPath}.bak`);
    assert.equal(fs.existsSync(`${hooksPath}.bak`), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${hooksPath}.bak`, "utf8").replace(/^\uFEFF/, "")), sibling);
    assert.equal(getGlobalHookStatus({ hooksPath, env: {} }).installed, true);

    // Sibling hook preserved, matcher is run_command, and no untrusted workspace fallback
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    assert.deepEqual(parsed.herdr, sibling.herdr);
    assert.equal(parsed[HOOK_NAME].PreToolUse[0].matcher, "run_command");
    const hookCmd = parsed[HOOK_NAME].PreToolUse[0].hooks[0].command;
    assert.equal(hookCmd.includes("$PLUGIN_ROOT"), false);
    assert.equal(hookCmd.includes(".agents"), false);
    assert.equal(hookCmd.includes(",'.'"), false);

    // Idempotent re-install
    assert.equal(installGlobalHook({ hooksPath }).ok, true);

    // Dry-run uninstall reports wouldRemove without mutating hooks.json
    const dryUn = uninstallGlobalHook({ hooksPath, dryRun: true });
    assert.equal(dryUn.ok, true);
    assert.equal(dryUn.status, "dry_run");
    assert.equal(dryUn.wouldRemove, true);
    assert.equal(getGlobalHookStatus({ hooksPath, env: {} }).installed, true);

    // Uninstall removes only HOOK_NAME
    const un = uninstallGlobalHook({ hooksPath });
    assert.equal(un.ok, true);
    assert.equal(un.changed, true);
    const after = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    assert.deepEqual(after, sibling);
    assert.equal(uninstallGlobalHook({ hooksPath }).changed, false);

    // Malformed hooks.json must NOT be clobbered
    fs.writeFileSync(hooksPath, "{broken", "utf8");
    const badIns = installGlobalHook({ hooksPath });
    assert.equal(badIns.ok, false);
    assert.equal(fs.readFileSync(hooksPath, "utf8"), "{broken");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("generated inline ESM loader executes end-to-end and fails open when plugin is absent", () => {
  const cmd = buildGlobalHookCommand();
  const payload = `\uFEFF${JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "gh run watch 7" } } })}`;

  const hit = spawnSync(cmd, {
    shell: true,
    input: payload,
    encoding: "utf8",
    env: { ...process.env, PLUGIN_ROOT },
    windowsHide: true,
  });
  assert.equal(hit.status, 0);
  assert.deepEqual(JSON.parse(hit.stdout.trim()), {
    decision: "allow",
    overwrite: { CommandLine: "gh run watch 7 --compact" },
  });

  // Isolated empty dir where plugin does not exist -> fails open with {}
  const emptyDir = makeTempDir("wh-guard-empty-");
  try {
    const miss = spawnSync(cmd, {
      shell: true,
      cwd: emptyDir,
      input: payload,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: emptyDir,
        USERPROFILE: emptyDir,
        GEMINI_HOME: path.join(emptyDir, ".gemini"),
        PLUGIN_ROOT: path.join(emptyDir, "missing"),
        AGY_PLUGIN_ROOT: path.join(emptyDir, "missing2"),
      },
      windowsHide: true,
    });
    assert.equal(miss.status, 0);
    assert.deepEqual(JSON.parse(miss.stdout.trim()), { decision: "allow" });
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
