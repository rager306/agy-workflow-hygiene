#!/usr/bin/env node
/**
 * Cross-platform Antigravity transcript.jsonl auditor for token, latency,
 * and 4x custom-agent quota hygiene (R1-R8).
 *
 * Automatically scans Antigravity CLI, IDE, and Desktop 2.0 brain directories
 * across Ubuntu/Linux, Windows, and Ubuntu WSL.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPluginVersion } from "../../../scripts/host-compat.mjs";
import {
  findDuplicateSkills,
  findTranscripts,
  findTranscriptsWithMeta,
  scanGuardrailsAudit,
  scanMcpConfig,
  scanSkillInventory,
} from "./audit-env.mjs";
import { formatReport, toJsonSafe } from "./audit-report.mjs";
import {
  auditTranscriptFiles,
  classifyCmd,
  isChainedShellCmd,
  isPotentiallyMutatingShellCmd,
} from "./audit-transcript.mjs";

export {
  auditTranscriptFiles,
  classifyCmd,
  findDuplicateSkills,
  findTranscripts,
  findTranscriptsWithMeta,
  formatReport,
  isChainedShellCmd,
  isPotentiallyMutatingShellCmd,
  scanGuardrailsAudit,
  scanMcpConfig,
  scanSkillInventory,
};

const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const DEFAULT_DAYS_SESSION_CAP = 5_000;
const USAGE =
  "Usage: node audit-sessions.mjs [--sessions|--max-sessions|--limit|--top N] [--days N] [--surface cli|ide|app|all] [--brain-dir PATH] [--conversation ID] [--root-only] [--json] [--no-skill-check] [--no-mcp-check]\n";

const BOOL_FLAG_MAP = new Map([
  ["--help", ["help", true]],
  ["-h", ["help", true]],
  ["--json", ["json", true]],
  ["--root-only", ["rootOnly", true]],
  ["--no-skill-check", ["checkSkills", false]],
  ["--no-mcp-check", ["checkMcp", false]],
]);

const STRING_FLAG_MAP = new Map([
  ["--brain-dir", "brainDir"],
  ["--surface", "surface"],
  ["--conversation", "conversation"],
]);

const SESSION_LIMIT_FLAGS = new Set(["--sessions", "--max-sessions", "--limit", "--top"]);

function parseSessionLimitValue(flag, raw) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${flag} value: ${raw}`);
  return parsed === 0 ? Number.POSITIVE_INFINITY : parsed;
}

function parseDaysValue(raw) {
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Invalid --days value: ${raw}`);
  return parsed;
}

function takeNextArg(argv, idx, flag) {
  if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
  return argv[idx + 1];
}

export function parseCliArgs(argv) {
  const opts = {
    brainDir: null,
    surface: "all",
    sessions: null,
    days: null,
    conversation: null,
    rootOnly: false,
    json: false,
    help: false,
    checkSkills: true,
    checkMcp: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const boolEntry = BOOL_FLAG_MAP.get(a);
    if (boolEntry) {
      opts[boolEntry[0]] = boolEntry[1];
      continue;
    }
    const strKey = STRING_FLAG_MAP.get(a);
    if (strKey) {
      opts[strKey] = takeNextArg(argv, i, a);
      i += 1;
      continue;
    }
    if (SESSION_LIMIT_FLAGS.has(a)) {
      opts.sessions = parseSessionLimitValue(a, takeNextArg(argv, i, a));
      i += 1;
      continue;
    }
    if (a === "--days") {
      opts.days = parseDaysValue(takeNextArg(argv, i, a));
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.sessions === null) {
    opts.sessions = opts.days !== null ? DEFAULT_DAYS_SESSION_CAP : 10;
  }
  return opts;
}

function runCli(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { entries: transcripts, totalMatched, truncated } = findTranscriptsWithMeta(opts);
  if (transcripts.length === 0) {
    process.stderr.write("No Antigravity transcripts found.\n");
    return 1;
  }
  const report = auditTranscriptFiles(transcripts);
  const skillInventory = opts.checkSkills ? scanSkillInventory({ env: process.env }) : null;
  const mcpConfig = opts.checkMcp ? scanMcpConfig({ env: process.env }) : null;
  const guardrailsTelemetry = scanGuardrailsAudit({ env: process.env, days: opts.days });
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        toJsonSafe({
          pluginVersion: PLUGIN_VERSION,
          totalMatched,
          truncated,
          report,
          skillInventory,
          mcpConfig,
          guardrailsTelemetry,
        }),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  process.stdout.write(
    `${formatReport(report, { skillInventory, mcpConfig, guardrailsTelemetry, totalMatched, truncated })}\n`,
  );
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  process.exitCode = runCli(process.argv.slice(2));
}
