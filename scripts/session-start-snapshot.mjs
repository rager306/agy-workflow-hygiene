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
import { isWslUncPath } from "./host-compat.mjs";

export const MAX_SNAPSHOT_BYTES = 1536;
export const SCAN_BUDGET_MS = process.platform === "win32" ? 600 : 250;
export const GIT_TIMEOUT_MS = 900;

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

export function isUnsafeSnapshotRoot(cwd, homeDir = os.homedir()) {
  if (!cwd) return true;
  if (process.platform === "win32" && isWslUncPath(cwd)) return true;
  const resolved = path.resolve(cwd);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;

  const norm = resolved.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const normHome = path.resolve(homeDir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (norm === normHome) return true;

  const blocked = [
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
    "c:/windows",
    "c:/program files",
    "c:/program files (x86)",
    "c:/users",
  ];
  return blocked.includes(norm);
}

function isSubagentPayload(payload) {
  if (payload?.isSubagent === true) return true;
  return typeof payload?.parentConversationId === "string" && payload.parentConversationId.trim().length > 0;
}

function collectGitSummary(cwd) {
  try {
    const branchRes = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    if (branchRes.status !== 0) return null;
    const branch = (branchRes.stdout || "").trim() || "HEAD";

    const statusRes = spawnSync("git", ["-C", cwd, "status", "--short"], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    const dirty = String(statusRes.stdout || "")
      .split(/\r?\n/)
      .filter((ln) => ln.trim().length > 0);
    if (dirty.length === 0) {
      return { branch, status: "clean", dirtyCount: 0 };
    }
    const shown = dirty.slice(0, 12);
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
    return lines;
  }

  topEntries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return cmpName(a, b);
  });

  const deadlineMs = Date.now() + budgetMs;
  const maxTop = 24;
  let shownTop = 0;
  for (const entry of topEntries) {
    if (shownTop > 0 && Date.now() > deadlineMs) {
      lines.push("... (scan budget reached)");
      break;
    }
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    if (shownTop >= maxTop) {
      lines.push(`... (+${topEntries.length - shownTop} more top-level entries)`);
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
        .slice(0, 8)
        .map((c) => (c.isDirectory() ? `${c.name}/` : c.name))
        .join(", ");
      const extra = children.length > 8 ? `, +${children.length - 8}` : "";
      lines.push(preview ? `${entry.name}/ (${preview}${extra})` : `${entry.name}/`);
    } else {
      lines.push(entry.name);
    }
  }
  return lines;
}

function collectEntrypoints(cwd) {
  const notes = [];

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts).slice(0, 10) : [];
      if (scripts.length > 0) notes.push(`package.json scripts: ${scripts.join(", ")}`);
    } catch {}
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
        const raw = fs.readFileSync(jpath, "utf8");
        const recipes = [];
        for (const ln of raw.split(/\r?\n/)) {
          const m = /^([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+[^:=]*)?:(?!=)/.exec(ln);
          if (m && !recipes.includes(m[1])) recipes.push(m[1]);
          if (recipes.length >= 12) break;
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
  const homeDir = opts.homeDir ?? os.homedir();
  const maxBytes = opts.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const budgetMs = opts.budgetMs ?? SCAN_BUDGET_MS;

  if (isUnsafeSnapshotRoot(cwd, homeDir)) return null;
  try {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }

  const git = collectGitSummary(cwd);
  const tree = collectTree(cwd, budgetMs);
  const entrypoints = collectEntrypoints(cwd);

  const parts = [`[Workspace Snapshot] root: ${path.basename(path.resolve(cwd))}`];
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
  const badge = git
    ? `> **Workspace Snapshot:** \`${git.branch}\` (${git.dirtyCount === 0 ? "clean" : `${git.dirtyCount} changed`}) · ${tree.length} top entries`
    : `> **Workspace Snapshot:** ${tree.length} top entries`;

  return { text, badge };
}

export function handleSessionStart(payload, env = process.env) {
  if (env.AGY_WORKFLOW_HYGIENE_SNAPSHOT === "0" || env.AGY_WORKFLOW_HYGIENE_SNAPSHOT === "off") {
    return {};
  }
  if (isSubagentPayload(payload)) return {};

  const cwd = String(payload?.cwd || payload?.workspacePaths?.[0] || "").trim();
  const snap = buildWorkspaceSnapshot(cwd);
  if (!snap) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: snap.text,
          metadata: { user_markdown: snap.badge },
        },
      },
    ],
  };
}

export function runCli() {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    const payload = raw ? JSON.parse(raw) : {};
    const out = handleSessionStart(payload && typeof payload === "object" ? payload : {}, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch {
    process.stdout.write("{}\n");
    return 0;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runCli();
}
