import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyHcSelfLabels,
  computeHooksDigest,
  computePluginsDigest,
  resolveInstalledAgyVersion,
  resolveSessionAgyVersion,
  validateHcTerminalId,
  validateSafeConversationId,
} from "../scripts/hc-self-labels.mjs";
import { handlePreInvocation } from "../scripts/herdr-compact-hook.mjs";
import { classifyTranscriptOwnership, isSubagentPayload } from "../scripts/host-compat.mjs";
import { handleSessionStart } from "../scripts/session-start-snapshot.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRootTranscript(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" })}\n`,
    "utf8",
  );
  return filePath;
}

function writeSubagentTranscript(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user." })}\n`,
    "utf8",
  );
  return filePath;
}

function writeInstalledFixtures(geminiHome, eol = "\n") {
  const cfgDir = path.join(geminiHome, "config");
  const plDir = path.join(cfgDir, "plugins", "demo-plugin");
  fs.mkdirSync(plDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "hooks.json"),
    [`{`, `  "global": {`, `    "SessionStart": []`, `  }`, `}`].join(eol) + eol,
    "utf8",
  );
  fs.writeFileSync(
    path.join(plDir, "plugin.json"),
    [`{`, `  "name": "demo-plugin",`, `  "version": "1.2.3"`, `}`].join(eol) + eol,
    "utf8",
  );
  fs.writeFileSync(
    path.join(plDir, "hooks.json"),
    [`{`, `  "demo": {`, `    "Stop": []`, `  }`, `}`].join(eol) + eol,
    "utf8",
  );
}

test("SessionStart stamps all four agy.* labels in a single bounded hc label call", (t) => {
  const tmp = makeTempDir("wh-hc-self-labels-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  writeInstalledFixtures(geminiHome, "\n");

  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return { status: 0, stdout: "", stderr: "" };
  };

  const env = {
    HOME: tmp,
    GEMINI_HOME: geminiHome,
    HC_TERMINAL_ID: "t17",
    ANTIGRAVITY_LS_VERSION: "cli-1.6.7",
    AGY_WORKFLOW_HYGIENE_SNAPSHOT: "off",
  };
  const convId = "abc12345-1234-4abc-8def-1234567890ab";
  const rootTranscript = writeRootTranscript(
    path.join(geminiHome, "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript_full.jsonl"),
  );
  const out = handleSessionStart(
    { conversationId: convId, transcriptPath: rootTranscript, workspacePaths: [tmp] },
    env,
    {
      homeDir: tmp,
      spawnFn,
    },
  );

  // Snapshot is off, so no injectSteps, but self-labeling still ran once
  assert.deepEqual(out, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "herdr-core");
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.timeout, 450);
  assert.equal(calls[0].args[0], "label");
  assert.equal(calls[0].args[1], "t17");
  assert.equal(calls[0].args[2], `agy.conv=${convId}`);
  assert.equal(calls[0].args[3], "agy.ver=1.6.7");
  assert.match(calls[0].args[4], /^agy\.hooks=[0-9a-f]{12}$/);
  assert.match(calls[0].args[5], /^agy\.plugins=[0-9a-f]{12}$/);
});

test("computeHooksDigest and computePluginsDigest are identical across CRLF and LF and respect disabled plugins", (t) => {
  const tmpLf = makeTempDir("wh-digest-lf-");
  const tmpCrlf = makeTempDir("wh-digest-crlf-");
  t.after(() => {
    fs.rmSync(tmpLf, { recursive: true, force: true });
    fs.rmSync(tmpCrlf, { recursive: true, force: true });
  });

  const gLf = path.join(tmpLf, ".gemini");
  const gCrlf = path.join(tmpCrlf, ".gemini");
  writeInstalledFixtures(gLf, "\n");
  writeInstalledFixtures(gCrlf, "\r\n");

  const lfHooks = computeHooksDigest({ env: { GEMINI_HOME: gLf, HOME: tmpLf }, homeDir: tmpLf });
  const crlfHooks = computeHooksDigest({ env: { GEMINI_HOME: gCrlf, HOME: tmpCrlf }, homeDir: tmpCrlf });
  assert.equal(lfHooks, crlfHooks);
  assert.match(lfHooks, /^[0-9a-f]{12}$/);

  const lfPlugins = computePluginsDigest({ env: { GEMINI_HOME: gLf, HOME: tmpLf }, homeDir: tmpLf });
  const crlfPlugins = computePluginsDigest({ env: { GEMINI_HOME: gCrlf, HOME: tmpCrlf }, homeDir: tmpCrlf });
  assert.equal(lfPlugins, crlfPlugins);
  assert.match(lfPlugins, /^[0-9a-f]{12}$/);

  // Disabling demo-plugin changes both digests
  fs.writeFileSync(
    path.join(gLf, "config", "config.json"),
    JSON.stringify({ plugins: { "demo-plugin": { enabled: false } } }),
    "utf8",
  );
  const afterDisablePlugins = computePluginsDigest({ env: { GEMINI_HOME: gLf, HOME: tmpLf }, homeDir: tmpLf });
  assert.equal(afterDisablePlugins, "none");
  assert.notEqual(computeHooksDigest({ env: { GEMINI_HOME: gLf, HOME: tmpLf }, homeDir: tmpLf }), lfHooks);
});

test("subagent payloads, subagent transcripts, and unset HC_TERMINAL_ID never spawn hc", (t) => {
  const tmp = makeTempDir("wh-hc-guards-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const subTranscript = path.join(tmp, "sub-transcript.jsonl");
  fs.writeFileSync(
    subTranscript,
    `${JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "This is not actually sent by the user." })}\n`,
    "utf8",
  );

  let called = 0;
  const spawnFn = () => {
    called += 1;
    return { status: 0, stdout: "", stderr: "" };
  };
  const baseEnv = { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), HC_TERMINAL_ID: "t17" };

  assert.equal(
    applyHcSelfLabels({ isSubagent: true, conversationId: "abc12345-sub" }, baseEnv, { spawnFn }).reason,
    "subagent",
  );
  assert.equal(
    applyHcSelfLabels({ parentConversationId: "root-12345678", conversationId: "sub-12345678" }, baseEnv, { spawnFn })
      .reason,
    "subagent",
  );
  assert.equal(
    applyHcSelfLabels({ parent_conversation_id: "root-12345678", conversationId: "sub-12345678" }, baseEnv, { spawnFn })
      .reason,
    "subagent",
  );
  assert.equal(
    applyHcSelfLabels({ transcriptPath: subTranscript, conversationId: "sub-12345678" }, baseEnv, { spawnFn }).reason,
    "subagent",
  );
  assert.equal(
    applyHcSelfLabels(
      { conversationId: "abc12345-root" },
      { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini") },
      { spawnFn },
    ).reason,
    "no_terminal_id",
  );
  assert.equal(called, 0);
});

test("self-labeling falls back from herdr-core to hc on ENOENT, fails open, and rejects malformed IDs", (t) => {
  const tmp = makeTempDir("wh-hc-validate-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(validateHcTerminalId("-bad"), "");
  assert.equal(validateHcTerminalId("t17; rm -rf /"), "");
  assert.equal(validateHcTerminalId("t17"), "t17");
  assert.equal(validateSafeConversationId("abc; rm -rf /"), "");
  assert.equal(validateSafeConversationId("--dangerously-skip-permissions"), "");
  assert.equal(validateSafeConversationId("../etc/passwd"), "");
  assert.equal(
    validateSafeConversationId("abc12345-1234-4abc-8def-1234567890ab"),
    "abc12345-1234-4abc-8def-1234567890ab",
  );

  const bins = [];
  const res = applyHcSelfLabels(
    { conversationId: "bad;injection" },
    { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), HC_TERMINAL_ID: "t17", ANTIGRAVITY_LS_VERSION: "cli-1.6.7" },
    {
      homeDir: tmp,
      spawnFn: (bin, args) => {
        bins.push({ bin, args });
        if (bin === "herdr-core") return { status: null, error: { code: "ENOENT" } };
        return { status: 1, stdout: "", stderr: "socket down" };
      },
    },
  );
  assert.equal(res.applied, false);
  assert.deepEqual(
    bins.map((b) => b.bin),
    ["herdr-core", "hc"],
  );
  assert.equal(
    bins[0].args.some((a) => a.startsWith("agy.conv=")),
    false,
    "Malformed conversation ID must be omitted",
  );
});

test("resolveSessionAgyVersion prefers env while resolveInstalledAgyVersion prefers disk binary", () => {
  const spawnFn = () => ({ status: 0, stdout: "1.6.8\n", stderr: "" });
  const env = { ANTIGRAVITY_LS_VERSION: "cli-1.6.7" };

  assert.equal(resolveSessionAgyVersion({ env, spawnFn }), "1.6.7");
  assert.equal(resolveInstalledAgyVersion({ env, spawnFn }), "1.6.8");
  assert.equal(resolveInstalledAgyVersion({ env, spawnFn: () => ({ status: 1, stdout: "" }) }), "1.6.7");
});

test("SessionStart without confirmed root transcript omits agy.conv and never clobbers root terminal label", (t) => {
  const tmp = makeTempDir("wh-hc-subagent-sessionstart-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  writeInstalledFixtures(geminiHome, "\n");

  const calls = [];
  const spawnFn = (bin, args) => {
    calls.push({ bin, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  const env = {
    HOME: tmp,
    GEMINI_HOME: geminiHome,
    HC_TERMINAL_ID: "t1m",
    ANTIGRAVITY_LS_VERSION: "cli-1.6.7",
    AGY_WORKFLOW_HYGIENE_SNAPSHOT: "off",
  };

  // Live Antigravity subagent SessionStart: no isSubagent flag and transcript file does not exist yet
  const subConvId = "e95c5635-0019-4256-8d72-97d725cc95f4";
  const resMissing = applyHcSelfLabels({ conversationId: subConvId }, env, { homeDir: tmp, spawnFn });
  assert.equal(resMissing.applied, true);
  assert.equal(resMissing.convSkippedReason, "missing");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].args.some((a) => a.startsWith("agy.conv=")),
    false,
    "Unverified missing transcript must never write or overwrite agy.conv",
  );

  // Once the subagent transcript is written in brain/, discovery catches it even without payload.transcriptPath
  writeSubagentTranscript(
    path.join(geminiHome, "antigravity-cli", "brain", subConvId, ".system_generated", "logs", "transcript_full.jsonl"),
  );
  const resDiscoveredSub = applyHcSelfLabels({ conversationId: subConvId }, env, { homeDir: tmp, spawnFn });
  assert.equal(resDiscoveredSub.applied, false);
  assert.equal(resDiscoveredSub.reason, "subagent");
  assert.equal(calls.length, 1, "Discovered subagent transcript must not spawn hc");

  // Extended subagent payload / env signals also skip hc without spawning
  assert.equal(isSubagentPayload({ is_subagent: true }), true);
  assert.equal(isSubagentPayload({ rootConversationId: "root-11111111", conversationId: "sub-22222222" }), true);
  assert.equal(isSubagentPayload({ conversationId: "sub-22222222" }, { ANTIGRAVITY_IS_SUBAGENT: "1" }), true);
  assert.equal(
    isSubagentPayload({ conversationId: "sub-22222222" }, { ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-11111111" }),
    true,
  );
});

test("handlePreInvocation stamps verified root agy.conv once per terminal+conversation and skips subagents", (t) => {
  const tmp = makeTempDir("wh-hc-preinv-label-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const geminiHome = path.join(tmp, ".gemini");
  writeInstalledFixtures(geminiHome, "\n");
  const rootConvId = "ec139264-ec63-4491-818a-6a174af3b519";
  const subConvId = "e95c5635-0019-4256-8d72-97d725cc95f4";
  const rootTpath = writeRootTranscript(path.join(tmp, "root-transcript.jsonl"));
  const subTpath = writeSubagentTranscript(path.join(tmp, "sub-transcript.jsonl"));
  assert.equal(classifyTranscriptOwnership(rootTpath), "root");
  assert.equal(classifyTranscriptOwnership(subTpath), "subagent");
  assert.equal(classifyTranscriptOwnership(path.join(tmp, "does-not-exist.jsonl")), "missing");

  const calls = [];
  const spawnFn = (bin, args) => {
    calls.push({ bin, args });
    return { status: 0, stdout: "", stderr: "" };
  };
  const env = {
    HOME: tmp,
    GEMINI_HOME: geminiHome,
    PLUGIN_DATA: path.join(tmp, "data"),
    HC_TERMINAL_ID: "t1m",
    ANTIGRAVITY_LS_VERSION: "cli-1.6.7",
  };

  // Turn 1 root PreInvocation stamps agy.conv
  handlePreInvocation({ conversationId: rootConvId, transcriptPath: rootTpath }, env, { homeDir: tmp, spawnFn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.includes(`agy.conv=${rootConvId}`), true);

  // Turn 2 same root conversation + terminal is cached (no repeat hc label spawn)
  handlePreInvocation({ conversationId: rootConvId, transcriptPath: rootTpath }, env, { homeDir: tmp, spawnFn });
  assert.equal(calls.length, 1);

  // Subagent PreInvocation never spawns hc label
  handlePreInvocation({ conversationId: subConvId, transcriptPath: subTpath }, env, { homeDir: tmp, spawnFn });
  assert.equal(calls.length, 1);
});
