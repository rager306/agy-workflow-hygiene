#!/usr/bin/env node
/**
 * Cross-platform Antigravity `SessionStart` lightweight workspace snapshot hook.
 *
 * Emits a <= 1.5 KiB UTF-8 snapshot once at session start (git branch + compact
 * status, 2-level tree, detected build/task entrypoints) within a strict 250 ms
 * scan budget. Skips home/root/OS dirs, Windows WSL UNC paths, and subagents,
 * and always fails open with `{}`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyHcSelfLabels } from "./hc-self-labels.mjs";
import {
  findTranscriptPathForConv,
  installHookWatchdog,
  isPluginInstalled,
  isSubagentPayload,
  isSubagentTranscript,
  isWslUncPath,
  readBoundedStdinAsync,
  readJsonFileSafe,
  readPluginVersion,
  resolveConversationId,
  stripBom,
} from "./host-compat.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

export const MAX_SNAPSHOT_BYTES = 1536;
export const SCAN_BUDGET_MS = process.platform === "win32" ? 600 : 250;
export const GIT_TIMEOUT_MS = SCAN_BUDGET_MS;
export const SNAPSHOT_LIMITS = Object.freeze({
  maxDirtyLines: 12,
  maxTopEntries: 24,
  maxChildPreviews: 8,
  maxPkgScripts: 10,
  maxJustRecipes: 12,
});

const SKIP_DIR_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".jj",
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".cache",
  ".turbo",
  ".parcel-cache",
  "coverage",
  "vendor",
  ".idea",
  ".vs",
]);

function normDirKey(dirPath) {
  return String(dirPath || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function isUnsafeSnapshotRoot(cwd, homeDir = os.homedir(), env = process.env) {
  if (!cwd) return true;
  if (process.platform === "win32" && isWslUncPath(cwd)) return true;
  const resolved = path.resolve(cwd);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;

  const norm = normDirKey(resolved);
  const blocked = new Set([
    normDirKey(os.tmpdir()),
    "/tmp",
    "/var",
    "/etc",
    "/usr",
    "/opt",
    "/bin",
    "/sbin",
    "/proc",
    "/sys",
    "/dev",
    "/home",
    "/users",
  ]);
  if (homeDir) {
    const resolvedHome = path.resolve(homeDir);
    if (norm === normDirKey(resolvedHome)) return true;
    const homeParent = path.dirname(resolvedHome);
    if (homeParent && homeParent !== path.parse(homeParent).root) {
      const base = path.basename(homeParent).toLowerCase();
      if (base === "home" || base === "users") {
        blocked.add(normDirKey(homeParent));
      }
    }
  }
  for (const key of ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const val = (env?.[key] || "").trim();
    if (val) blocked.add(normDirKey(val));
  }
  return blocked.has(norm);
}

function collectGitSummary(cwd, deadlineMs) {
  try {
    const rem1 = Math.min(GIT_TIMEOUT_MS, Math.max(50, deadlineMs - Date.now()));
    const branchRes = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: rem1,
      windowsHide: true,
    });
    if (branchRes.status !== 0) return null;
    const branch = (branchRes.stdout || "").trim() || "HEAD";

    const rem2 = deadlineMs - Date.now();
    if (rem2 <= 25) {
      return { branch, status: "status skipped (budget)", dirtyCount: -1 };
    }
    const statusRes = spawnSync("git", ["-C", cwd, "status", "--short"], {
      encoding: "utf8",
      timeout: Math.min(GIT_TIMEOUT_MS, rem2),
      windowsHide: true,
    });
    if (statusRes.status !== 0 || statusRes.error || statusRes.signal) {
      return { branch, status: "status unavailable", dirtyCount: -1 };
    }
    const dirty = String(statusRes.stdout || "")
      .split(/\r?\n/)
      .filter((ln) => ln.trim().length > 0);
    if (dirty.length === 0) {
      return { branch, status: "clean", dirtyCount: 0 };
    }
    const shown = dirty.slice(0, SNAPSHOT_LIMITS.maxDirtyLines);
    const extra = dirty.length - shown.length;
    const summary = shown.join("; ") + (extra > 0 ? ` (+${extra} more)` : "");
    return { branch, status: summary, dirtyCount: dirty.length };
  } catch {
    return null;
  }
}

function cmpName(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function collectTree(cwd, budgetMs) {
  const lines = [];
  let topEntries;
  try {
    topEntries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return { lines, entryCount: 0 };
  }

  topEntries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return cmpName(a, b);
  });

  const visibleEntries = topEntries.filter((entry) => !SKIP_DIR_NAMES.has(entry.name));
  const deadlineMs = Date.now() + budgetMs;
  const maxTop = SNAPSHOT_LIMITS.maxTopEntries;
  let shownTop = 0;
  for (const entry of visibleEntries) {
    if (shownTop > 0 && Date.now() > deadlineMs) {
      lines.push("... (scan budget reached)");
      break;
    }
    if (shownTop >= maxTop) {
      lines.push(`... (+${visibleEntries.length - shownTop} more top-level entries)`);
      break;
    }
    shownTop += 1;

    if (entry.isDirectory()) {
      const subPath = path.join(cwd, entry.name);
      let children = [];
      try {
        children = fs
          .readdirSync(subPath, { withFileTypes: true })
          .filter((c) => !SKIP_DIR_NAMES.has(c.name))
          .sort(cmpName);
      } catch {
        // ignore unreadable dir
      }
      const preview = children
        .slice(0, SNAPSHOT_LIMITS.maxChildPreviews)
        .map((c) => (c.isDirectory() ? `${c.name}/` : c.name))
        .join(", ");
      const extra =
        children.length > SNAPSHOT_LIMITS.maxChildPreviews
          ? `, +${children.length - SNAPSHOT_LIMITS.maxChildPreviews}`
          : "";
      lines.push(preview ? `${entry.name}/ (${preview}${extra})` : `${entry.name}/`);
    } else {
      lines.push(entry.name);
    }
  }
  return { lines, entryCount: shownTop };
}

function collectEntrypoints(cwd) {
  const notes = [];

  const pkg = readJsonFileSafe(path.join(cwd, "package.json"));
  if (pkg && typeof pkg === "object") {
    const scripts =
      pkg?.scripts && typeof pkg.scripts === "object"
        ? Object.keys(pkg.scripts).slice(0, SNAPSHOT_LIMITS.maxPkgScripts)
        : [];
    if (scripts.length > 0) notes.push(`package.json scripts: ${scripts.join(", ")}`);
  }

  const cargoPath = path.join(cwd, "Cargo.toml");
  if (fs.existsSync(cargoPath)) {
    try {
      const cargo = fs.readFileSync(cargoPath, "utf8");
      const isWorkspace = /\[workspace\]/.test(cargo);
      notes.push(isWorkspace ? "Cargo.toml (Rust workspace)" : "Cargo.toml (Rust crate)");
    } catch {}
  }

  for (const jf of ["Justfile", "justfile"]) {
    const jpath = path.join(cwd, jf);
    if (fs.existsSync(jpath)) {
      try {
        const raw = stripBom(fs.readFileSync(jpath, "utf8"));
        const recipes = [];
        for (const ln of raw.split(/\r?\n/)) {
          const m = /^([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+[^:=]*)?:(?!=)/.exec(ln);
          if (m && !recipes.includes(m[1])) recipes.push(m[1]);
          if (recipes.length >= SNAPSHOT_LIMITS.maxJustRecipes) break;
        }
        if (recipes.length > 0) notes.push(`${jf} recipes: ${recipes.join(", ")}`);
      } catch {}
      break;
    }
  }

  if (fs.existsSync(path.join(cwd, "pyproject.toml"))) {
    notes.push("pyproject.toml");
  }
  return notes;
}

function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  const suffix = "\n... (truncated)";
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  return (
    buf
      .subarray(0, limit)
      .toString("utf8")
      .replace(/\uFFFD+$/, "") + suffix
  );
}

export function buildWorkspaceSnapshot(cwd, opts = {}) {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const maxBytes = opts.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const budgetMs = opts.budgetMs ?? SCAN_BUDGET_MS;

  if (isUnsafeSnapshotRoot(cwd, homeDir, env)) return null;
  try {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }

  const deadlineMs = Date.now() + budgetMs;
  const git = collectGitSummary(cwd, deadlineMs);
  const { lines: tree, entryCount } = collectTree(cwd, Math.max(25, deadlineMs - Date.now()));
  const entrypoints = collectEntrypoints(cwd);

  const parts = [`[Workspace Snapshot] root: ${path.basename(path.resolve(cwd))} (workflow-hygiene@${PLUGIN_VERSION})`];
  if (git) {
    parts.push(`git: branch \`${git.branch}\`, status: ${git.status}`);
  }
  if (entrypoints.length > 0) {
    parts.push(`entrypoints: ${entrypoints.join(" | ")}`);
  }
  if (tree.length > 0) {
    parts.push(`tree (2-level):\n- ${tree.join("\n- ")}`);
  }

  const text = truncateUtf8(parts.join("\n"), maxBytes);
  const gitBadgeState = !git
    ? ""
    : git.dirtyCount < 0
      ? git.status
      : git.dirtyCount === 0
        ? "clean"
        : `${git.dirtyCount} changed`;
  const badge = git
    ? `> **Workspace Snapshot:** \`${git.branch}\` (${gitBadgeState}) · ${entryCount} top entries · \`workflow-hygiene@${PLUGIN_VERSION}\``
    : `> **Workspace Snapshot:** ${entryCount} top entries · \`workflow-hygiene@${PLUGIN_VERSION}\``;

  return { text, badge };
}

function collectWorkspaceCandidates(payload) {
  const candidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === "string" && p.trim()) candidates.push(p.trim());
    }
  }
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) candidates.push(payload.cwd.trim());
  return candidates;
}

function shouldSkipWorkspaceSnapshot(payload, env, opts) {
  const mode = String(env.AGY_WORKFLOW_HYGIENE_SNAPSHOT || "")
    .trim()
    .toLowerCase();
  if (mode === "0" || mode === "off") return true;
  if (mode === "force") return false;
  return isPluginInstalled("agy-fast", {
    env,
    homeDir: opts.homeDir,
    workspacePaths: Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [],
  });
}

function findFirstWorkspaceSnapshot(candidates, env, homeDir) {
  for (const cand of candidates) {
    const snap = buildWorkspaceSnapshot(cand, { env, homeDir });
    if (snap) return snap;
  }
  return null;
}

function readPayloadConvId(payload, env) {
  const fromPayload = String(payload?.conversationId ?? payload?.conversation_id ?? "").trim();
  return fromPayload || resolveConversationId(env);
}

function resolveSessionStartTranscript(payload, env, opts) {
  const rawPath = String(payload?.transcriptPath ?? payload?.transcript_path ?? "").trim();
  if (rawPath) return rawPath;
  const convId = readPayloadConvId(payload, env);
  return convId ? findTranscriptPathForConv(convId, { env, homeDir: opts.homeDir }) : "";
}

function isSubagentSessionStart(payload, env, opts) {
  if (isSubagentPayload(payload, env)) return true;
  const tpath = resolveSessionStartTranscript(payload, env, opts);
  return Boolean(tpath) && isSubagentTranscript(tpath);
}

export function handleSessionStart(payload, env = process.env, opts = {}) {
  if (isSubagentSessionStart(payload, env, opts)) return {};
  applyHcSelfLabels(payload, env, opts);
  if (shouldSkipWorkspaceSnapshot(payload, env, opts)) return {};

  const snap = findFirstWorkspaceSnapshot(collectWorkspaceCandidates(payload), env, opts.homeDir);
  if (!snap) return {};

  // Omit `metadata` on systemMessage: agy >= 1.5.25 panics with Go protobuf
  // `type mismatch: cannot convert string to message` when `metadata.user_markdown` is set.
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: snap.text,
        },
      },
    ],
  };
}

export async function runCli() {
  const stopWatchdog = installHookWatchdog(4_500);
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    const out = handleSessionStart(payload && typeof payload === "object" ? payload : {}, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch {
    process.stdout.write("{}\n");
    return 0;
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
