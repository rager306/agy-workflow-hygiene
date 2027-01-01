import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeHooksDigest, computePluginsDigest } from "../scripts/hc-self-labels.mjs";
import { runDoctor } from "../skills/agy-doctor/scripts/doctor.mjs";
import { classifyLiveResumeMode, redactResumeArgv } from "../skills/agy-doctor/scripts/doctor-checks-hc.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupPluginsAndRegistry(tmp, registryWorkspaces) {
  const geminiHome = path.join(tmp, ".gemini");
  const cfgDir = path.join(geminiHome, "config");
  const plDir = path.join(cfgDir, "plugins", "demo-plugin");
  fs.mkdirSync(plDir, { recursive: true });
  fs.writeFileSync(path.join(plDir, "plugin.json"), JSON.stringify({ name: "demo-plugin", version: "1.0.0" }), "utf8");
  fs.writeFileSync(path.join(plDir, "hooks.json"), JSON.stringify({ g: { Stop: [] } }), "utf8");
  fs.writeFileSync(path.join(cfgDir, "agent-mail.json"), JSON.stringify({ workspaces: registryWorkspaces }), "utf8");
  return { geminiHome, cfgDir, plDir };
}

test("agy-doctor detects hc registry resume/metadata drift and stale agy.* labels identically on Linux and Windows without leaking agy.conv", (t) => {
  const tmp = makeTempDir("wh-doctor-hc-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { geminiHome } = setupPluginsAndRegistry(tmp, [
    {
      surface: "cli-hc",
      hcTerminalName: "worker-a",
      agentName: "worker-a",
      projectKey: "/workspace/worker-a",
      bootResumeMode: "fresh",
      hcKeep: true,
      tier: "standard",
      herdrSpace: "Work",
    },
    {
      surface: "cli-hc",
      hcTerminalName: "worker-b",
      agentName: "worker-b",
      projectKey: "/workspace/worker-b",
      bootResumeMode: "continue",
      hcKeep: true,
    },
  ]);

  const env = { GEMINI_HOME: geminiHome, HOME: tmp, HC_TERMINAL_ID: "t17" };
  const currentHooks = computeHooksDigest({ env, homeDir: tmp });
  const currentPlugins = computePluginsDigest({ env, homeDir: tmp });
  const privateConvId = "conv-demo-0000-0000-0000-000000000001";

  const hcTerminals = [
    {
      address: "t17",
      name: "worker-a",
      cwd: "/workspace/worker-a",
      state: "live",
      keep: false,
      argv: ["agy", "--conversation", privateConvId],
      labels: {
        agent: "worker-a",
        tier: "fast",
        "herdr.space": "Other",
        "agy.conv": privateConvId,
        "agy.ver": "1.6.6",
        "agy.hooks": "000000000000",
        "agy.plugins": "111111111111",
      },
    },
    {
      address: "t18",
      name: "worker-b",
      cwd: "/workspace/worker-b",
      state: "live",
      keep: true,
      argv: ["agy", "--conversation", "conv-fresh-0000-0000-0000-000000000002"],
      labels: {
        agent: "worker-b",
        "agy.conv": "conv-fresh-0000-0000-0000-000000000002",
        "agy.ver": "1.6.7",
        "agy.hooks": currentHooks,
        "agy.plugins": currentPlugins,
      },
    },
  ];

  for (const platform of ["linux", "win32"]) {
    const rep = runDoctor({
      env,
      homeDir: tmp,
      platform,
      hcTerminals,
      installedAgyVersion: "1.6.7",
      adminSettingsPath: path.join(tmp, "missing-admin.json"),
      cliLogPath: path.join(tmp, "missing-cli.log"),
      listProcesses: () => [],
    });

    const codes = new Set(rep.findings.map((f) => f.code));
    assert.equal(rep.summary.terminalBackend, "hc");
    assert.equal(rep.summary.hcTerminals.live, 2);
    assert.equal(rep.summary.hcTerminals.labeled, 2);
    assert.equal(rep.summary.hcTerminals.stale, 1);
    assert.equal(rep.summary.hcTerminals.drift, 1);

    assert.equal(codes.has("hc-registry-resume-drift"), true, `resume drift expected on ${platform}`);
    assert.equal(codes.has("hc-registry-metadata-drift"), true, `metadata drift expected on ${platform}`);
    assert.equal(codes.has("hc-session-stale-agy-version"), true, `stale ver expected on ${platform}`);
    assert.equal(codes.has("hc-session-stale-hooks"), true, `stale hooks expected on ${platform}`);
    assert.equal(codes.has("hc-session-stale-plugins"), true, `stale plugins expected on ${platform}`);
    assert.equal(codes.has("terminal-backend-unmanaged"), false);
    assert.equal(codes.has("terminal-backend-herdr-deprecated"), false);

    // worker-b runs --conversation while bootResumeMode is "continue" -> zero drift/stale findings for t18
    assert.equal(
      rep.findings.some((f) => f.target === "t18 (worker-b)"),
      false,
      "Fresh terminal running --conversation under continue mode must produce zero false positives",
    );

    // DLP guard: neither privateConvId nor conv-fresh may appear anywhere in JSON report
    const serialized = JSON.stringify(rep);
    assert.equal(serialized.includes(privateConvId), false, "agy.conv must never leak in doctor output");
    assert.equal(serialized.includes("conv-fresh-0000"), false, "conversation ID must be redacted");
    assert.match(serialized, /--conversation <redacted>/);
  }
});

test("agy-doctor surfaces unmanaged and deprecated herdr terminal backends and honors explicit boolean hcKeep", (t) => {
  const tmp = makeTempDir("wh-doctor-backend-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { geminiHome } = setupPluginsAndRegistry(tmp, [
    {
      surface: "cli-hc",
      hcTerminalName: "worker-c",
      agentName: "worker-c",
      bootResumeMode: "continue",
      // hcKeep intentionally omitted: must NOT flag drift even when live keep=false
    },
  ]);

  const unmanagedRep = runDoctor({
    env: { GEMINI_HOME: geminiHome, HOME: tmp },
    homeDir: tmp,
    hcTerminals: [
      {
        address: "t19",
        name: "worker-c",
        state: "live",
        keep: false,
        argv: ["agy", "-c"],
        labels: { agent: "worker-c" },
      },
    ],
    adminSettingsPath: path.join(tmp, "missing-admin.json"),
    cliLogPath: path.join(tmp, "missing-cli.log"),
    listProcesses: () => [],
  });
  assert.equal(unmanagedRep.summary.terminalBackend, "unmanaged");
  assert.equal(
    unmanagedRep.findings.some((f) => f.code === "terminal-backend-unmanaged" && f.severity === "INFO"),
    true,
  );
  assert.equal(
    unmanagedRep.findings.some((f) => f.code === "hc-registry-metadata-drift"),
    false,
    "Omitted hcKeep must not trigger metadata drift",
  );

  const herdrRep = runDoctor({
    env: { GEMINI_HOME: geminiHome, HOME: tmp, HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" },
    homeDir: tmp,
    hcTerminals: [],
    adminSettingsPath: path.join(tmp, "missing-admin.json"),
    cliLogPath: path.join(tmp, "missing-cli.log"),
    listProcesses: () => [],
  });
  assert.equal(herdrRep.summary.terminalBackend, "herdr");
  const depFinding = herdrRep.findings.find((f) => f.code === "terminal-backend-herdr-deprecated");
  assert.ok(depFinding);
  assert.equal(depFinding.severity, "WARN");
  assert.match(depFinding.message, /2\.26\.x/);
  assert.match(depFinding.message, /1\.10\.x/);
  assert.match(depFinding.message, /cli-hc/);
});

test("redactResumeArgv and classifyLiveResumeMode handle all resume flag styles safely", () => {
  assert.deepEqual(redactResumeArgv(["agy", "--conversation", "abc-123", "--flag"]), [
    "agy",
    "--conversation",
    "<redacted>",
    "--flag",
  ]);
  assert.deepEqual(redactResumeArgv(["omp", "--resume=xyz-789"]), ["omp", "--resume=<redacted>"]);
  assert.deepEqual(redactResumeArgv(["agy", "-r", "secret-id"]), ["agy", "-r", "<redacted>"]);
  assert.equal(classifyLiveResumeMode(["agy", "--conversation", "abc"]), "conversation");
  assert.equal(classifyLiveResumeMode(["agy", "-c"]), "continue");
  assert.equal(classifyLiveResumeMode(["agy"]), "fresh");
});

test("agy-doctor reads real keyed-object agent-mail.json workspaces map with agent/bootTier/factoryId/hcSpace/hcTab", (t) => {
  const tmp = makeTempDir("wh-doctor-hc-map-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const geminiHome = path.join(tmp, ".gemini");
  const cfgDir = path.join(geminiHome, "config");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "agent-mail.json"),
    JSON.stringify({
      workspaces: {
        "/workspace/map-worker": {
          agent: "map-worker",
          surface: "cli-hc",
          hcTerminalName: "map-worker",
          bootTier: "core",
          factoryId: "fac-1",
          hcSpace: "sp-map",
          hcTab: "tb-map",
          hcKeep: true,
          bootResumeMode: "fresh",
        },
      },
    }),
    "utf8",
  );

  const rep = runDoctor({
    env: { GEMINI_HOME: geminiHome, HOME: tmp, HC_TERMINAL_ID: "t20" },
    homeDir: tmp,
    hcTerminals: [
      {
        address: "t20",
        name: "map-worker",
        cwd: "/workspace/map-worker",
        state: "live",
        keep: true,
        argv: ["agy", "-c"],
        labels: {
          agent: "map-worker",
          tier: "on-demand",
          factory: "fac-1",
          "herdr.space": "sp-map",
          "herdr.tab": "tb-map",
        },
      },
    ],
    adminSettingsPath: path.join(tmp, "missing-admin.json"),
    cliLogPath: path.join(tmp, "missing-cli.log"),
    listProcesses: () => [],
  });
  const codes = new Set(rep.findings.map((f) => f.code));
  assert.equal(codes.has("hc-registry-resume-drift"), true);
  assert.equal(codes.has("hc-registry-metadata-drift"), true);

  // Omitted bootResumeMode defaults to "auto" (matching herdr-fleet-up / mail-config) -> zero drift on bare ["agy"]
  fs.writeFileSync(
    path.join(cfgDir, "agent-mail.json"),
    JSON.stringify({
      workspaces: {
        "/workspace/auto-worker": {
          agent: "auto-worker",
          surface: "cli-hc",
          hcTerminalName: "auto-worker",
        },
      },
    }),
    "utf8",
  );
  const autoRep = runDoctor({
    env: { GEMINI_HOME: geminiHome, HOME: tmp, HERDR_ENV: "1", HC_TERMINAL_ID: "t21" },
    homeDir: tmp,
    hcTerminals: [
      {
        address: "t21",
        name: "auto-worker",
        cwd: "/workspace/auto-worker",
        state: "live",
        argv: ["agy"],
        labels: { agent: "auto-worker" },
      },
    ],
    adminSettingsPath: path.join(tmp, "missing-admin.json"),
    cliLogPath: path.join(tmp, "missing-cli.log"),
    listProcesses: () => [],
  });
  // HERDR_ENV=1 without HERDR_PANE_ID falls back to hc when HC_TERMINAL_ID is set
  assert.equal(autoRep.summary.terminalBackend, "hc");
  assert.equal(
    autoRep.findings.some((f) => f.code === "hc-registry-resume-drift"),
    false,
    "Omitted bootResumeMode (auto) must not flag drift on bare agy",
  );
});
