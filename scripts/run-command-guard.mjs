#!/usr/bin/env node
/**
 * Opt-in, cross-platform Antigravity `PreToolUse` conservative command guard
 * and update-safe global `~/.gemini/config/hooks.json` manager.
 *
 * Default plugin installations do NOT register this hook (0 ms latency).
 * Users who opt in via `node scripts/run-command-guard.mjs install` get safe,
 * fail-open `overwrite` rewriting for simple non-chained noisy commands plus
 * optional double-opt-in `rtk` delegation (`AGY_WORKFLOW_HYGIENE_RTK=1`).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  installHookWatchdog,
  readBoundedStdinAsync,
  readPluginVersion,
  resolveGeminiConfigDir,
  stripBom,
  writeFileAtomic,
} from "./host-compat.mjs";

export const HOOK_NAME = "workflow-hygiene-command-guard";
const PLUGIN_VERSION = readPluginVersion(import.meta.url);

const COMPLEX_SHELL_RE = /[\r\n|;&<>`]|(?:\$\()/;
const BYPASS_MARKER_RE = /(?:^|\s)#\s*allow-(?:raw|shell)\b/i;
const RTK_ALLOWLIST_RE =
  /^(?:git\s+(?:status|diff|log)\b|cargo\s+(?:test|nextest|clippy|check)\b|pytest\b|(?:npm|pnpm)\s+test\b)/;

/**
 * Returns true only for simple, single-line shell commands without pipes,
 * chains, redirections, or command substitutions.
 * @param {string} raw
 * @returns {boolean}
 */
export function isSimpleCommand(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return !COMPLEX_SHELL_RE.test(trimmed);
}

function defaultCheckRtk() {
  try {
    const res = spawnSync("rtk", ["--version"], {
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Extract unquoted CLI option tokens (tokens starting with `-`, stopping at `--`)
 * so flag checks never false-match inside quoted search patterns like `rg "foo -c bar"`.
 * @param {string} argsStr
 * @returns {string}
 */
function extractOptionText(argsStr) {
  const s = String(argsStr || "");
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    if (s[i] === "'" || s[i] === '"') {
      const quote = s[i];
      i += 1;
      while (i < s.length && s[i] !== quote) {
        if (quote === '"' && s[i] === "\\" && i + 1 < s.length) i += 2;
        else i += 1;
      }
      if (i < s.length) i += 1;
      continue;
    }
    let unquoted = "";
    while (i < s.length && !/\s/.test(s[i])) {
      if (s[i] === "'" || s[i] === '"') {
        const quote = s[i];
        i += 1;
        while (i < s.length && s[i] !== quote) {
          if (quote === '"' && s[i] === "\\" && i + 1 < s.length) i += 2;
          else i += 1;
        }
        if (i < s.length) i += 1;
      } else {
        unquoted += s[i];
        i += 1;
      }
    }
    if (unquoted === "--") break;
    if (unquoted.startsWith("-")) tokens.push(unquoted);
  }
  return tokens.join(" ");
}

function insertFlagBeforeDashDash(cmd, flag) {
  let i = 0;
  while (i < cmd.length) {
    while (i < cmd.length && /\s/.test(cmd[i])) i += 1;
    if (i >= cmd.length) break;
    const tokStart = i;
    let unquoted = "";
    while (i < cmd.length && !/\s/.test(cmd[i])) {
      if (cmd[i] === "'" || cmd[i] === '"') {
        const quote = cmd[i];
        i += 1;
        while (i < cmd.length && cmd[i] !== quote) {
          if (quote === '"' && cmd[i] === "\\" && i + 1 < cmd.length) i += 2;
          else i += 1;
        }
        if (i < cmd.length) i += 1;
      } else {
        unquoted += cmd[i];
        i += 1;
      }
    }
    if (unquoted === "--") {
      const before = cmd.slice(0, tokStart).trimEnd();
      const after = cmd.slice(tokStart);
      return `${before} ${flag} ${after}`;
    }
  }
  return `${cmd} ${flag}`;
}

/**
 * Compute a safe, tool-native rewrite for a simple noisy command, or `null`
 * when the command should execute unmodified.
 * @param {string} rawCmd
 * @param {{ env?: NodeJS.ProcessEnv, isRtkAvailable?: () => boolean }} [opts]
 * @returns {{ command: string, reason: string } | null}
 */
export function rewriteCommand(rawCmd, opts = {}) {
  const env = opts.env ?? process.env;
  const disabledFlag = String(env.AGY_WORKFLOW_HYGIENE_COMMAND_GUARD ?? "")
    .trim()
    .toLowerCase();
  if (["0", "off", "false", "disabled"].includes(disabledFlag)) return null;
  if (!isSimpleCommand(rawCmd)) return null;
  const cmd = rawCmd.trim();
  if (BYPASS_MARKER_RE.test(cmd)) return null;

  // Optional double-opt-in external rtk delegation (never bundled)
  if (env.AGY_WORKFLOW_HYGIENE_RTK === "1" && !/^rtk(?:\s|$)/.test(cmd) && RTK_ALLOWLIST_RE.test(cmd)) {
    const checkRtk = typeof opts.isRtkAvailable === "function" ? opts.isRtkAvailable : defaultCheckRtk;
    if (checkRtk()) {
      return { command: `rtk ${cmd}`, reason: "rtk" };
    }
  }

  // 1. gh run watch -> insert --compact before `--` if present
  const ghWatchMatch = /^gh\s+run\s+watch(?:\s+(.*))?$/.exec(cmd);
  if (ghWatchMatch) {
    const optText = extractOptionText(ghWatchMatch[1] || "");
    if (!/(?:^|\s)(?:--compact|--help|-h)(?:\s|$)/.test(optText)) {
      return { command: insertFlagBeforeDashDash(cmd, "--compact"), reason: "gh_run_watch_compact" };
    }
    return null;
  }

  // 2. cargo deny <subcmd> -> insert -L error immediately after `cargo deny`
  const cargoDenyMatch = /^cargo\s+deny\s+(.+)$/.exec(cmd);
  if (cargoDenyMatch) {
    const optText = extractOptionText(cargoDenyMatch[1]);
    if (!/(?:^|\s)(?:-L\S*|--log-level(?:=\S*)?|--help|-h|--version|-V)(?:\s|$)/.test(optText)) {
      return { command: `cargo deny -L error ${cargoDenyMatch[1]}`, reason: "cargo_deny_error_level" };
    }
    return null;
  }

  // 3. Bare rg <args> -> insert --max-count 80 (cross-platform tool-native flag)
  const rgMatch = /^rg\s+(.+)$/.exec(cmd);
  if (rgMatch) {
    const optText = extractOptionText(rgMatch[1]);
    if (
      !/(?:^|\s)(?:-[A-Za-z]*[mcl][A-Za-z0-9]*|--max-count|--count|--count-matches|--files-with-matches|--files|--stats|--version|-V|--help|-h)(?:\s|=|$)/.test(
        optText,
      )
    ) {
      return { command: `rg --max-count 80 ${rgMatch[1]}`, reason: "rg_max_count" };
    }
    return null;
  }

  // 4. Bare git grep <args> -> insert -m 80
  const gitGrepMatch = /^git\s+grep\s+(.+)$/.exec(cmd);
  if (gitGrepMatch) {
    const optText = extractOptionText(gitGrepMatch[1]);
    if (
      !/(?:^|\s)(?:-[A-Za-z]*[mcl][A-Za-z0-9]*|--max-count|--count|--files-with-matches|--name-only|--help|-h)(?:\s|=|$)/.test(
        optText,
      )
    ) {
      return { command: `git grep -m 80 ${gitGrepMatch[1]}`, reason: "git_grep_max_count" };
    }
    return null;
  }

  // 5. Bare grep <args> -> insert -m 80
  const grepMatch = /^grep\s+(.+)$/.exec(cmd);
  if (grepMatch) {
    const optText = extractOptionText(grepMatch[1]);
    if (
      !/(?:^|\s)(?:-[A-Za-z]*[mcl][A-Za-z0-9]*|--max-count|--count|--files-with-matches|--version|-V|--help)(?:\s|=|$)/.test(
        optText,
      )
    ) {
      return { command: `grep -m 80 ${grepMatch[1]}`, reason: "grep_max_count" };
    }
    return null;
  }

  // 6. docker compose pull -> insert -q before `--` if present
  const dcPullMatch = /^docker\s+compose\s+pull(?:\s+(.*))?$/.exec(cmd);
  if (dcPullMatch) {
    const optText = extractOptionText(dcPullMatch[1] || "");
    if (!/(?:^|\s)(?:-q|--quiet|--help|-h)(?:\s|$)/.test(optText)) {
      return { command: insertFlagBeforeDashDash(cmd, "-q"), reason: "docker_compose_pull_quiet" };
    }
    return null;
  }

  return null;
}

/**
 * Antigravity `PreToolUse` handler. Always emits an explicit `decision`
 * (`"allow"` on passthrough/fail-open) because Antigravity treats `{}` in
 * `PreToolUse` as a tool denial.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ isRtkAvailable?: () => boolean }} [opts]
 */
export function handlePreToolUse(payload, env = process.env, opts = {}) {
  const toolName = String(payload?.toolCall?.name || "")
    .trim()
    .toLowerCase();
  if (toolName !== "run_command") return { decision: "allow" };
  const cmd = payload?.toolCall?.args?.CommandLine;
  if (typeof cmd !== "string" || !cmd.trim()) return { decision: "allow" };

  const rewritten = rewriteCommand(cmd, { env, isRtkAvailable: opts.isRtkAvailable });
  if (!rewritten) return { decision: "allow" };
  return {
    decision: "allow",
    overwrite: {
      CommandLine: rewritten.command,
    },
  };
}

/**
 * Cross-platform inline ESM loader command for global `~/.gemini/config/hooks.json`.
 * Never shell-expands `$PLUGIN_ROOT` and fails open with `{"decision":"allow"}` if the plugin is removed.
 */
export function buildGlobalHookCommand() {
  return (
    "node -e \"var f=require('fs'),p=require('path'),o=require('os'),u=require('url'),e=process.env,h='',hit=0;" +
    "try{h=o.homedir()}catch(x){}" +
    "for(var d of[e.PLUGIN_ROOT,e.AGY_PLUGIN_ROOT,e.GEMINI_HOME?p.join(e.GEMINI_HOME,'config','plugins','workflow-hygiene'):'',h?p.join(h,'.gemini','config','plugins','workflow-hygiene'):'']){" +
    "if(d){var s=p.resolve(d,'scripts','run-command-guard.mjs');" +
    "if(f.existsSync(s)&&f.existsSync(p.resolve(d,'plugin.json'))){hit=1;import(u.pathToFileURL(s).href).then(function(m){m.runCli('pre-tool-use')}).catch(function(){process.stdout.write(JSON.stringify({decision:'allow'}))});break;}}}" +
    "if(hit===0)process.stdout.write(JSON.stringify({decision:'allow'}))\""
  );
}

function resolveHooksPath(opts = {}) {
  if (opts.hooksPath) return path.resolve(opts.hooksPath);
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  return path.join(resolveGeminiConfigDir({ env, homeDir }), "hooks.json");
}

function readExistingHooksStrict(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(hooksPath, "utf8")));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `existing hooks file is not a JSON object: ${hooksPath}` };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return { ok: false, error: `existing hooks file is malformed JSON (${hooksPath}): ${String(err.message || err)}` };
  }
}

export function installGlobalHook(opts = {}) {
  const hooksPath = resolveHooksPath(opts);
  const existing = readExistingHooksStrict(hooksPath);
  if (!existing.ok) return { ok: false, hooksPath, error: existing.error };

  const next = {
    ...existing.data,
    [HOOK_NAME]: {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: buildGlobalHookCommand(),
              timeout: 5,
            },
          ],
        },
      ],
    },
  };
  if (opts.dryRun) {
    return {
      ok: true,
      status: "dry_run",
      hooksPath,
      hookName: HOOK_NAME,
      pluginVersion: PLUGIN_VERSION,
      wouldBackup: fs.existsSync(hooksPath),
    };
  }
  let backupPath = "";
  if (fs.existsSync(hooksPath)) {
    backupPath = `${hooksPath}.bak`;
    writeFileAtomic(backupPath, fs.readFileSync(hooksPath, "utf8"));
  }
  writeFileAtomic(hooksPath, `${JSON.stringify(next, null, 2)}\n`);
  return {
    ok: true,
    status: "installed",
    hooksPath,
    hookName: HOOK_NAME,
    pluginVersion: PLUGIN_VERSION,
    ...(backupPath ? { backupPath } : {}),
  };
}

export function uninstallGlobalHook(opts = {}) {
  const hooksPath = resolveHooksPath(opts);
  if (!fs.existsSync(hooksPath)) {
    return {
      ok: true,
      status: "not_installed",
      changed: false,
      hooksPath,
      hookName: HOOK_NAME,
      pluginVersion: PLUGIN_VERSION,
    };
  }
  const existing = readExistingHooksStrict(hooksPath);
  if (!existing.ok) return { ok: false, hooksPath, error: existing.error };

  if (!(HOOK_NAME in existing.data)) {
    return {
      ok: true,
      status: "not_installed",
      changed: false,
      hooksPath,
      hookName: HOOK_NAME,
      pluginVersion: PLUGIN_VERSION,
    };
  }
  if (opts.dryRun) {
    return {
      ok: true,
      status: "dry_run",
      changed: false,
      wouldRemove: true,
      hooksPath,
      hookName: HOOK_NAME,
      pluginVersion: PLUGIN_VERSION,
    };
  }
  const next = { ...existing.data };
  delete next[HOOK_NAME];
  writeFileAtomic(hooksPath, `${JSON.stringify(next, null, 2)}\n`);
  return {
    ok: true,
    status: "uninstalled",
    changed: true,
    hooksPath,
    hookName: HOOK_NAME,
    pluginVersion: PLUGIN_VERSION,
  };
}

export function getGlobalHookStatus(opts = {}) {
  const env = opts.env ?? process.env;
  const hooksPath = resolveHooksPath(opts);
  const existing = readExistingHooksStrict(hooksPath);
  const installed = existing.ok && Boolean(existing.data[HOOK_NAME]);
  const rtkOptIn = env.AGY_WORKFLOW_HYGIENE_RTK === "1";
  const checkRtk = typeof opts.isRtkAvailable === "function" ? opts.isRtkAvailable : defaultCheckRtk;
  return {
    ok: existing.ok,
    installed,
    hooksPath,
    hookName: HOOK_NAME,
    pluginVersion: PLUGIN_VERSION,
    rtkOptIn,
    rtkOnPath: rtkOptIn ? checkRtk() : false,
    ...(existing.ok ? {} : { error: existing.error }),
  };
}

export function parseManagerArgs(argv) {
  let hooksPath = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--hooks-path") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("-")) {
        return { hooksPath: null, dryRun, error: "Missing value for --hooks-path" };
      }
      hooksPath = argv[++i];
    } else {
      return { hooksPath: null, dryRun, error: `Unknown argument: ${arg}` };
    }
  }
  return { hooksPath, dryRun, error: "" };
}

export async function runCli(modeArg, restArgs = []) {
  const mode = modeArg || process.argv[2];
  const rest = modeArg ? restArgs : process.argv.slice(3);

  if (mode === "pre-tool-use") {
    const stopWatchdog = installHookWatchdog(4_500, `${JSON.stringify({ decision: "allow" })}\n`);
    try {
      const raw = (await readBoundedStdinAsync()).trim();
      const payload = raw ? JSON.parse(raw) : {};
      const out = handlePreToolUse(payload && typeof payload === "object" ? payload : {}, process.env);
      process.stdout.write(`${JSON.stringify(out)}\n`);
      return 0;
    } catch {
      process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
      return 0;
    } finally {
      stopWatchdog();
    }
  }

  if (mode === "install" || mode === "uninstall" || mode === "status") {
    const { hooksPath, dryRun, error } = parseManagerArgs(rest);
    if (error) {
      process.stderr.write(`${error}\n`);
      return 2;
    }
    const res =
      mode === "install"
        ? installGlobalHook({ hooksPath, dryRun, env: process.env })
        : mode === "uninstall"
          ? uninstallGlobalHook({ hooksPath, dryRun, env: process.env })
          : getGlobalHookStatus({ hooksPath, env: process.env });
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return res.ok ? 0 : 1;
  }

  process.stderr.write(
    "Usage: node scripts/run-command-guard.mjs <install|uninstall|status|pre-tool-use> [--hooks-path PATH] [--dry-run]\n",
  );
  return 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  runCli().then((code) => {
    process.exitCode = code;
  });
}
