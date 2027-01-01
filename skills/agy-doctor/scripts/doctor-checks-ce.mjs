/**
 * Compound Engineering (>= 3.43) and manifest-path diagnostics for `/agy-doctor`.
 * Zero dependencies; bounded offline checks that fail open on unreadable files.
 */

import fs from "node:fs";
import path from "node:path";
import { stripBom } from "../../../scripts/host-compat.mjs";

const MAX_SCAN_BYTES = 128 * 1024;
const MANIFEST_PATH_KEYS = ["logo", "hooks", "mcpServers", "skills", "agents", "commands"];
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]+:/i;
const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
const CE_WORK_DELEGATION_NOTE = "natural-language ce-work model request or agent instructions";

export const RETIRED_CE_SKILLS = Object.freeze({
  "ce-commit": "/ce-commit-push-pr (or plain git commit)",
  "ce-worktree": "native harness worktree isolation (or plain git worktree)",
  "ce-compound-refresh": "/ce-compound refresh",
  "ce-promote": "retired in compound-engineering 3.43.0",
  "ce-test-xcode": "retired in compound-engineering 3.43.0",
});

export const RETIRED_CE_CONFIG_KEYS = Object.freeze({
  brainstorm_use_fable: "brainstorm_model",
  ce_promote_spiral_optout: "retired with ce-promote in compound-engineering 3.43.0",
  fable_nudge: "removed in compound-engineering",
  packs: "root compound.yaml (uses:)",
  plan_use_fable: "plan_model",
  pr_branding: "per-run branding:on token",
  work_delegate: CE_WORK_DELEGATION_NOTE,
  work_delegate_consent: CE_WORK_DELEGATION_NOTE,
  work_delegate_decision: CE_WORK_DELEGATION_NOTE,
  work_delegate_effort: CE_WORK_DELEGATION_NOTE,
  work_delegate_model: CE_WORK_DELEGATION_NOTE,
  work_delegate_sandbox: "removed in compound-engineering",
  work_engine_effort: CE_WORK_DELEGATION_NOTE,
  work_engine_mode: CE_WORK_DELEGATION_NOTE,
  work_engine_model: CE_WORK_DELEGATION_NOTE,
  work_engine_preferences: CE_WORK_DELEGATION_NOTE,
  work_engine_target: CE_WORK_DELEGATION_NOTE,
});

const RETIRED_CE_SKILL_RE =
  /(?<![a-z0-9-])\/?(ce-(?:commit|worktree|compound-refresh|promote|test-xcode))(?![a-z0-9-])/gi;

function readBoundedTextSafe(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return "";
    if (stat.size === 0) return "";
    if (stat.size > MAX_SCAN_BYTES) return "";
    return stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return "";
  }
}

function listMdFilesSafe(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.toLowerCase().endsWith(".md"))
      .map((ent) => path.join(dir, ent.name))
      .sort();
  } catch {
    return [];
  }
}

function pushIfExists(list, filePath) {
  if (filePath && fs.existsSync(filePath)) list.push(filePath);
}

function collectInstructionCandidates(ctx) {
  const files = [];
  pushIfExists(files, path.join(ctx.configDir, "AGENTS.md"));
  files.push(...listMdFilesSafe(path.join(ctx.configDir, "rules")));
  if (ctx.workspace) {
    pushIfExists(files, path.join(ctx.workspace, "AGENTS.md"));
    pushIfExists(files, path.join(ctx.workspace, "CLAUDE.md"));
    files.push(...listMdFilesSafe(path.join(ctx.workspace, ".agents", "rules")));
  }
  const seen = new Set();
  const unique = [];
  for (const f of files) {
    const resolved = path.resolve(f);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    unique.push(resolved);
  }
  return unique;
}

function findRetiredSkillsInText(text) {
  const found = new Set();
  for (const m of text.matchAll(RETIRED_CE_SKILL_RE)) {
    const key = m[1].toLowerCase();
    if (Object.hasOwn(RETIRED_CE_SKILLS, key)) found.add(key);
  }
  return [...found].sort();
}

function isTopLevelYamlKeyLine(rawLine) {
  if (!rawLine) return false;
  if (/^\s/.test(rawLine)) return false;
  return !rawLine.startsWith("#");
}

function findRetiredConfigKeysInYaml(text) {
  const found = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    if (!isTopLevelYamlKeyLine(rawLine)) continue;
    const m = /^([a-z0-9_]+)\s*:/i.exec(rawLine);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (Object.hasOwn(RETIRED_CE_CONFIG_KEYS, key)) found.add(key);
  }
  return [...found].sort();
}

function formatRetiredSkillReplacements(skills) {
  return skills.map((s) => `${s} -> ${RETIRED_CE_SKILLS[s]}`).join("; ");
}

function auditRetiredSkillReferences(ctx, findings) {
  for (const filePath of collectInstructionCandidates(ctx)) {
    const text = readBoundedTextSafe(filePath);
    if (!text) continue;
    const retired = findRetiredSkillsInText(text);
    if (retired.length === 0) continue;
    findings.push({
      severity: "WARN",
      code: "ce-retired-skill-ref",
      target: filePath,
      message: `${path.basename(filePath)} references retired Compound Engineering 3.43 skill(s): ${formatRetiredSkillReplacements(retired)}.`,
    });
  }
}

function auditRetiredCeConfigFiles(ctx, findings) {
  if (!ctx.workspace) return;
  for (const rel of ["config.yaml", "config.local.yaml"]) {
    const cfgPath = path.join(ctx.workspace, ".compound-engineering", rel);
    const text = readBoundedTextSafe(cfgPath);
    if (!text) continue;
    const keys = findRetiredConfigKeysInYaml(text);
    if (keys.length === 0) continue;
    const details = keys.map((k) => `${k} (${RETIRED_CE_CONFIG_KEYS[k]})`).join("; ");
    findings.push({
      severity: "WARN",
      code: "ce-retired-config-keys",
      target: cfgPath,
      message: `.compound-engineering/${rel} contains active retired Compound Engineering key(s): ${details}; run /ce-setup to refresh.`,
    });
  }
}

export function auditCompoundEngineering(ctx, findings) {
  auditRetiredSkillReferences(ctx, findings);
  auditRetiredCeConfigFiles(ctx, findings);
}

function extractManifestPathStrings(val) {
  if (typeof val === "string") return [val];
  if (!Array.isArray(val)) return [];
  return val.filter((item) => typeof item === "string");
}

function isUrlManifestEntry(trimmed) {
  return URL_SCHEME_RE.test(trimmed);
}

function isAbsoluteManifestPath(trimmed) {
  if (path.isAbsolute(trimmed)) return true;
  return WIN_DRIVE_PATH_RE.test(trimmed);
}

function isWithinResolvedRoot(root, target) {
  const rel = path.relative(root, target);
  if (!rel) return false;
  if (rel.startsWith("..")) return false;
  return !path.isAbsolute(rel);
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return "";
  }
}

function resolvesInsidePluginDir(pluginDir, trimmed) {
  if (isAbsoluteManifestPath(trimmed)) return false;
  const root = path.resolve(pluginDir);
  const target = path.resolve(root, trimmed);
  if (!isWithinResolvedRoot(root, target)) return false;
  if (!fs.existsSync(target)) return false;
  const realRoot = realpathSafe(root);
  const realTarget = realpathSafe(target);
  if (!realRoot || !realTarget) return false;
  return isWithinResolvedRoot(realRoot, realTarget);
}

function collectMissingPathsForKey(pluginDir, key, val, missing) {
  for (const raw of extractManifestPathStrings(val)) {
    const trimmed = raw.trim();
    if (!trimmed || isUrlManifestEntry(trimmed)) continue;
    if (!resolvesInsidePluginDir(pluginDir, trimmed)) missing.push(`${key}:${trimmed}`);
  }
}

export function auditPluginManifestPaths(pl, findings) {
  if (!pl?.manifest || typeof pl.manifest !== "object") return;
  const missing = [];
  for (const key of MANIFEST_PATH_KEYS) {
    collectMissingPathsForKey(pl.dir, key, pl.manifest[key], missing);
  }
  if (missing.length === 0) return;
  findings.push({
    severity: "WARN",
    code: "plugin-manifest-missing-path",
    target: path.join(pl.dir, "plugin.json"),
    message: `Plugin "${pl.name}" plugin.json references missing component path(s): ${missing.slice(0, 6).join(", ")}.`,
  });
}
