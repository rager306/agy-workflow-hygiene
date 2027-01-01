import fs from "node:fs";
import path from "node:path";
import { readDisabledPluginNames, readJsonFileSafe, stripBom } from "../../../scripts/host-compat.mjs";
import { auditPluginManifestPaths } from "./doctor-checks-ce.mjs";

export const RULES_BUDGET_TOKENS = 20_000;
export const RULES_WARN_TOKENS = 15_000;
export const RULE_FILE_MAX_BYTES = 24_000;
export const SKILLS_WARN_ACTIVE = 40;
export const SKILLS_WARN_CHARS = 16_000;

const ALLOWED_PLUGIN_DOTDIRS = new Set([".git", ".github", ".agents", ".claude", ".vscode"]);
const SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".py", ".sh", ".ps1", ".rb"]);
const FLAT_LIFECYCLE_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop", "UserPromptSubmit"]);
const GROUPED_TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
const PRETOOLUSE_EMPTY_RE =
  /(?:stdout\.write|console\.log)\(\s*(?:['"]\{\}\\?n?['"]|JSON\.stringify\(\s*\{\s*\}\s*\))\s*\)/;
const UNTRUSTED_FALLBACK_RE =
  /(?:\b(?:p|path)\.join\(\s*['"]\.agents['"]\s*,\s*['"]plugins['"]|['"]\.agents[\\/]plugins(?:['"\\/]|$)|,\s*['"]\.['"]\s*\])/;
const SNAPSHOT_CMD_RE = /(?:session[-_]start[-_]snapshot|workspace[-_]?snapshot|agy[-_]fast)/i;

function readDirEntriesSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function hasScriptInDir(dirPath) {
  try {
    return fs.readdirSync(dirPath).some((f) => SCRIPT_EXTS.has(path.extname(f).toLowerCase()));
  } catch {
    return false;
  }
}

function isScannableSubdir(ent) {
  if (ent.isSymbolicLink() || !ent.isDirectory()) return false;
  return ent.name !== "node_modules";
}

function visitPluginSubdir(scan, full, entName, depth) {
  const rel = path.relative(scan.pluginDir, full).replace(/\\/g, "/");
  if (entName === "__pycache__") {
    scan.hits.push(rel);
    return;
  }
  if (!entName.startsWith(".")) {
    walkPluginDotdirs(scan, full, depth + 1);
    return;
  }
  if (!ALLOWED_PLUGIN_DOTDIRS.has(entName) && hasScriptInDir(full)) {
    scan.hits.push(rel);
  }
}

function walkPluginDotdirs(scan, dir, depth) {
  if (depth > 3 || scan.hits.length >= 5) return;
  for (const ent of readDirEntriesSafe(dir)) {
    if (scan.hits.length >= 5) return;
    if (!isScannableSubdir(ent)) continue;
    visitPluginSubdir(scan, path.join(dir, ent.name), ent.name, depth);
  }
}

function findDotdirOrPycacheArtifacts(pluginDir) {
  const scan = { pluginDir, hits: [] };
  walkPluginDotdirs(scan, pluginDir, 0);
  return scan.hits;
}

function listMdFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of readDirEntriesSafe(dir)) {
    if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out.sort();
}

function isManifestDisabled(manifest) {
  return manifest.disabled === true || manifest.enabled === false;
}

function resolveManifestField(val, fallback) {
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function parseActivePluginEntry(rootDir, ent, disabledNames) {
  if (!ent.isDirectory() && !ent.isSymbolicLink()) return null;
  const full = path.join(rootDir, ent.name);
  const manifest = readJsonFileSafe(path.join(full, "plugin.json"));
  if (!manifest || typeof manifest !== "object") return null;
  if (isManifestDisabled(manifest)) return null;
  const name = resolveManifestField(manifest.name, ent.name);
  if (disabledNames.has(name) || disabledNames.has(ent.name)) return null;
  return {
    name,
    version: resolveManifestField(manifest.version, "unknown"),
    dir: full,
    isSymbolicLink: ent.isSymbolicLink(),
    manifest,
  };
}

function listPluginDirs(rootDir, disabledNames = new Set()) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const out = [];
  for (const ent of readDirEntriesSafe(rootDir)) {
    const entry = parseActivePluginEntry(rootDir, ent, disabledNames);
    if (entry) out.push(entry);
  }
  return out;
}

function collectPluginRoots(ctx) {
  const roots = [
    path.join(ctx.configDir, "plugins"),
    path.join(ctx.geminiHome, "antigravity-cli", "plugins"),
    path.join(ctx.geminiHome, "antigravity-ide", "plugins"),
    path.join(ctx.geminiHome, "antigravity", "plugins"),
  ];
  if (ctx.workspace) roots.push(path.join(ctx.workspace, ".agents", "plugins"));
  return roots;
}

function auditSinglePlugin(pl, platform, findings) {
  auditPluginManifestPaths(pl, findings);
  if (platform === "win32" && pl.isSymbolicLink) {
    findings.push({
      severity: "WARN",
      code: "windows-plugin-junction",
      target: pl.dir,
      message: `Plugin "${pl.name}" is a symlink/NTFS junction on Windows (agy 1.5.25 runtime silently skips directory junctions even though plugin validate passes; install with \`agy plugin install\`).`,
    });
  }
  const dotHits = findDotdirOrPycacheArtifacts(pl.dir);
  if (dotHits.length > 0) {
    findings.push({
      severity: "WARN",
      code: "plugin-dotdir-or-pycache",
      target: pl.dir,
      message: `Plugin "${pl.name}" contains hidden dot-dir script(s) or __pycache__ (${dotHits.join(", ")}), which triggers \`agy plugin validate\` warnings on agy >= 1.5.28.`,
    });
  }
}

function reportDuplicatePlugins(pluginsByName, findings) {
  for (const [name, dirs] of pluginsByName.entries()) {
    if (dirs.length <= 1) continue;
    findings.push({
      severity: "WARN",
      code: "duplicate-plugin",
      target: name,
      message: `Plugin "${name}" installed in ${dirs.length} roots: ${dirs.join(", ")}`,
    });
  }
}

export function auditPlugins(ctx, findings) {
  const disabledNames = readDisabledPluginNames({ env: ctx.env, homeDir: ctx.homeDir });
  const pluginsByName = new Map();
  const allPlugins = [];
  for (const root of collectPluginRoots(ctx)) {
    for (const pl of listPluginDirs(root, disabledNames)) {
      allPlugins.push(pl);
      const list = pluginsByName.get(pl.name) || [];
      list.push(pl.dir);
      pluginsByName.set(pl.name, list);
    }
  }
  reportDuplicatePlugins(pluginsByName, findings);
  for (const pl of allPlugins) auditSinglePlugin(pl, ctx.platform, findings);
  return { allPlugins, pluginsByName };
}

export function auditCustomAgents(ctx, allPlugins, findings) {
  const agentRoots = [path.join(ctx.homeDir, ".agents", "agents")];
  if (ctx.workspace) agentRoots.push(path.join(ctx.workspace, ".agents", "agents"));
  for (const pl of allPlugins) agentRoots.push(path.join(pl.dir, "agents"));

  const customAgents = [];
  for (const aDir of agentRoots) customAgents.push(...listMdFiles(aDir));
  if (customAgents.length > 0) {
    const sample = customAgents
      .slice(0, 5)
      .map((f) => path.basename(f))
      .join(", ");
    findings.push({
      severity: "WARN",
      code: "custom-agent-4x-quota",
      target: customAgents[0],
      message: `Found ${customAgents.length} custom agent file(s) (4x Gemini quota on agy 1.5.17-1.5.31; reverted to 1x in 1.5.32 [#1890], but frontmatter \`model:\` still overrides invoke_subagent Model [#2716]): ${sample}`,
    });
  }
  return customAgents;
}

function isAlwaysOnRuleFile(filePath, content) {
  if (path.basename(filePath).toUpperCase() === "AGENTS.MD") return true;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!fm) return true;
  return /^trigger:\s*always_on\b/m.test(fm[1]) || !/^trigger:/m.test(fm[1]);
}

function collectRuleCandidates(ctx, allPlugins) {
  const ruleFiles = [];
  const globalAgents = path.join(ctx.configDir, "AGENTS.md");
  if (fs.existsSync(globalAgents)) ruleFiles.push(globalAgents);
  ruleFiles.push(...listMdFiles(path.join(ctx.configDir, "rules")));
  for (const pl of allPlugins) ruleFiles.push(...listMdFiles(path.join(pl.dir, "rules")));
  if (ctx.workspace) {
    const wsAgents = path.join(ctx.workspace, "AGENTS.md");
    if (fs.existsSync(wsAgents)) ruleFiles.push(wsAgents);
    ruleFiles.push(...listMdFiles(path.join(ctx.workspace, ".agents", "rules")));
  }
  return ruleFiles;
}

function readActiveRuleEntry(resolved) {
  try {
    const content = stripBom(fs.readFileSync(resolved, "utf8"));
    if (!isAlwaysOnRuleFile(resolved, content)) return null;
    const bytes = Buffer.byteLength(content, "utf8");
    return { path: resolved, bytes, estTokens: Math.ceil(bytes / 4) };
  } catch {
    return null;
  }
}

function reportRulesBudget(estRuleTokens, fileCount, findings) {
  if (estRuleTokens >= RULES_BUDGET_TOKENS) {
    findings.push({
      severity: "ERROR",
      code: "rules-budget-exceeded",
      target: "rules",
      message: `Estimated always_on rules footprint (~${estRuleTokens.toLocaleString()} tokens across ${fileCount} files) exceeds the 20,000-token defaultRulesBudget; rules risk silent demotion.`,
    });
  } else if (estRuleTokens >= RULES_WARN_TOKENS) {
    findings.push({
      severity: "WARN",
      code: "rules-budget-high",
      target: "rules",
      message: `Estimated always_on rules footprint (~${estRuleTokens.toLocaleString()} / 20,000 tokens across ${fileCount} files) is above 75% of defaultRulesBudget.`,
    });
  }
}

export function auditAlwaysOnRules(ctx, allPlugins, findings) {
  let totalRuleBytes = 0;
  const activeRuleFiles = [];
  const seen = new Set();

  for (const rf of collectRuleCandidates(ctx, allPlugins)) {
    const resolved = path.resolve(rf);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const entry = readActiveRuleEntry(resolved);
    if (!entry) continue;
    totalRuleBytes += entry.bytes;
    activeRuleFiles.push(entry);
    if (entry.bytes > RULE_FILE_MAX_BYTES) {
      findings.push({
        severity: "WARN",
        code: "rule-file-size-cap",
        target: resolved,
        message: `Always-on rule file ${path.basename(resolved)} is ${entry.bytes.toLocaleString()} bytes (> ${RULE_FILE_MAX_BYTES.toLocaleString()}-byte per-file cap) and risks truncation.`,
      });
    }
  }

  const estRuleTokens = Math.ceil(totalRuleBytes / 4);
  reportRulesBudget(estRuleTokens, activeRuleFiles.length, findings);
  return { activeRuleFiles, totalRuleBytes, estRuleTokens };
}

function readBlockScalarLength(fmLines, startIndex) {
  const parts = [];
  for (let j = startIndex; j < fmLines.length; j += 1) {
    if (!/^\s+/.test(fmLines[j]) && fmLines[j].trim() !== "") break;
    const t = fmLines[j].trim();
    if (t) parts.push(t);
  }
  return parts.join(" ").length;
}

function measureFrontmatterDescription(fmBody) {
  const fmLines = fmBody.split(/\r?\n/);
  for (let i = 0; i < fmLines.length; i += 1) {
    const dm = /^description:\s*(.*)$/.exec(fmLines[i]);
    if (!dm) continue;
    const v = dm[1].trim();
    const isBlockScalar = v === "" || /^[>|](?:[+-]|\d)*$/.test(v);
    return isBlockScalar ? readBlockScalarLength(fmLines, i + 1) : v.replace(/^["']|["']$/g, "").trim().length;
  }
  return 0;
}

function extractFrontmatterName(fmBody, fallback) {
  const nm = /^name:\s*(.+)$/m.exec(fmBody);
  if (!nm?.[1]) return fallback;
  return (
    nm[1]
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim() || fallback
  );
}

function parseSkillMetadata(smPath, fallbackName) {
  try {
    const raw = stripBom(fs.readFileSync(smPath, "utf8"));
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    if (!fm) return { name: fallbackName, descLen: 0, manualOnly: false };
    return {
      name: extractFrontmatterName(fm[1], fallbackName),
      descLen: measureFrontmatterDescription(fm[1]),
      manualOnly: /^disable-model-invocation:\s*["']?true["']?\s*$/im.test(fm[1]),
    };
  } catch {
    return { name: fallbackName, descLen: 0, manualOnly: false };
  }
}

function resolveRegularSkillPath(dir, entryName) {
  const sm = path.join(dir, entryName, "SKILL.md");
  try {
    if (!fs.statSync(sm).isFile()) return null;
  } catch {
    return null;
  }
  try {
    return { sm, resolved: fs.realpathSync(sm) };
  } catch {
    return { sm, resolved: sm };
  }
}

function recordScannedSkill(found, entName, sourceLabel, state) {
  state.seen.add(found.resolved);
  const meta = parseSkillMetadata(found.sm, entName);
  const sources = state.byName.get(meta.name) || [];
  if (!sources.includes(sourceLabel)) sources.push(sourceLabel);
  state.byName.set(meta.name, sources);
  if (!meta.manualOnly) {
    state.activeCount += 1;
    state.promptChars += meta.name.length + found.sm.length + meta.descLen;
  }
}

function scanDoctorSkillDir(dir, sourceLabel, state) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const ent of readDirEntriesSafe(dir)) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const found = resolveRegularSkillPath(dir, ent.name);
    if (!found || state.seen.has(found.resolved)) continue;
    recordScannedSkill(found, ent.name, sourceLabel, state);
  }
}

function reportDuplicateSkills(duplicateSkills, homeDir, findings) {
  if (duplicateSkills.length === 0) return;
  const sample = duplicateSkills
    .slice(0, 5)
    .map((d) => `${d.name} (${d.sources.join(" + ")})`)
    .join(", ");
  findings.push({
    severity: "WARN",
    code: "duplicate-skill",
    target: path.join(homeDir, ".agents", "skills"),
    message: `Found ${duplicateSkills.length} duplicate skill name(s) across skill roots: ${sample}.`,
  });
}

function reportSkillsBloat(skillState, homeDir, findings) {
  if (skillState.activeCount < SKILLS_WARN_ACTIVE && skillState.promptChars < SKILLS_WARN_CHARS) return;
  findings.push({
    severity: "INFO",
    code: "skills-turn1-bloat",
    target: path.join(homeDir, ".agents", "skills"),
    message: `${skillState.activeCount} active skills (~${Math.ceil(skillState.promptChars / 4).toLocaleString()} tok metadata) inflate Turn-1 prompt; set \`disable-model-invocation: true\` on unused skills.`,
  });
}

export function auditSkills(ctx, allPlugins, findings) {
  const skillState = { seen: new Set(), byName: new Map(), activeCount: 0, promptChars: 0 };
  scanDoctorSkillDir(path.join(ctx.homeDir, ".agents", "skills"), "~/.agents/skills", skillState);
  scanDoctorSkillDir(path.join(ctx.configDir, "skills"), "~/.gemini/config/skills", skillState);
  scanDoctorSkillDir(path.join(ctx.geminiHome, "skills"), "~/.gemini/skills", skillState);
  if (ctx.workspace) {
    scanDoctorSkillDir(path.join(ctx.workspace, ".agents", "skills"), ".agents/skills", skillState);
  }
  for (const pl of allPlugins) {
    scanDoctorSkillDir(path.join(pl.dir, "skills"), `plugin:${pl.name}`, skillState);
  }

  const duplicateSkills = [...skillState.byName.entries()]
    .filter(([, sources]) => sources.length > 1)
    .map(([name, sources]) => ({ name, sources }));
  reportDuplicateSkills(duplicateSkills, ctx.homeDir, findings);
  reportSkillsBloat(skillState, ctx.homeDir, findings);
  return { skillState, duplicateSkills };
}

function isSnapshotSessionCommand(eventName, cmd) {
  if (eventName !== "SessionStart") return false;
  return SNAPSHOT_CMD_RE.test(cmd) && !/dream-hook/i.test(cmd);
}

function checkHookCommandSafety(meta, cmd, findings) {
  const { filePath, groupName, eventName } = meta;
  if (/\$\{?PLUGIN_ROOT\}?/.test(cmd)) {
    findings.push({
      severity: "WARN",
      code: "hook-plugin-root-var",
      target: filePath,
      message: `${groupName}.${eventName} shell-expands $PLUGIN_ROOT (breaks strict validation / Windows cmd).`,
    });
  }
  if (/\bpython3\b|\b(?:bash|sh)\s+-c\b|\.sh\b/i.test(cmd)) {
    findings.push({
      severity: "WARN",
      code: "hook-nonportable-shell",
      target: filePath,
      message: `${groupName}.${eventName} invokes python3 or POSIX shell (breaks Windows cmd /c).`,
    });
  }
  if (eventName === "PreToolUse" && PRETOOLUSE_EMPTY_RE.test(cmd)) {
    findings.push({
      severity: "ERROR",
      code: "pretooluse-empty-object-deny",
      target: filePath,
      message: `${groupName}.PreToolUse fails open with {} without an explicit "decision" (fixed in CLI 1.5.30 / App 2.41.1 [#2427], but keep explicit "allow" for older CLI/org hooks compatibility).`,
    });
  }
  if (UNTRUSTED_FALLBACK_RE.test(cmd)) {
    findings.push({
      severity: "WARN",
      code: "hooks-untrusted-workspace-fallback",
      target: filePath,
      message: `${groupName}.${eventName} falls back to workspace-relative .agents/plugins or '.' (untrusted repos could hijack hook execution when PLUGIN_ROOT is unset).`,
    });
  }
}

function inspectHookCommand(meta, cmd, findings) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  checkHookCommandSafety(meta, cmd, findings);
  return isSnapshotSessionCommand(meta.eventName, cmd);
}

function isInvalidGroupedLifecycle(eventName, hasHooks, hasCmd) {
  if (!FLAT_LIFECYCLE_EVENTS.has(eventName)) return false;
  return hasHooks && !hasCmd;
}

function isInvalidFlatToolEvent(eventName, hasHooks, hasCmd) {
  if (!GROUPED_TOOL_EVENTS.has(eventName)) return false;
  return hasCmd && !hasHooks;
}

function validateHookShape(meta, entry, findings) {
  const hasHooks = Array.isArray(entry.hooks);
  const hasCmd = typeof entry.command === "string";
  if (isInvalidGroupedLifecycle(meta.eventName, hasHooks, hasCmd)) {
    findings.push({
      severity: "ERROR",
      code: "hooks-grouped-lifecycle-error",
      target: meta.filePath,
      message: `${meta.groupName}.${meta.eventName} uses grouped {"hooks":[...]} syntax; Antigravity requires flat command handlers for ${meta.eventName} and drops the entire hooks.json on parse error.`,
    });
  }
  if (isInvalidFlatToolEvent(meta.eventName, hasHooks, hasCmd)) {
    findings.push({
      severity: "ERROR",
      code: "hooks-flat-tool-event-error",
      target: meta.filePath,
      message: `${meta.groupName}.${meta.eventName} uses flat command syntax; Antigravity requires grouped {"matcher":...,"hooks":[...]} handlers for ${meta.eventName}.`,
    });
  }
}

function collectEntryCommands(entry) {
  const cmds = [];
  if (typeof entry.command === "string") cmds.push(entry.command);
  if (Array.isArray(entry.hooks)) {
    for (const sub of entry.hooks) {
      if (typeof sub?.command === "string") cmds.push(sub.command);
    }
  }
  return cmds;
}

function inspectHookEntry(meta, entry, findings) {
  if (!entry || typeof entry !== "object") return false;
  validateHookShape(meta, entry, findings);
  let snapshot = false;
  for (const cmd of collectEntryCommands(entry)) {
    if (inspectHookCommand(meta, cmd, findings)) snapshot = true;
  }
  return snapshot;
}

function auditHookEventEntries(meta, entries, findings) {
  if (!Array.isArray(entries)) return false;
  let hasSnapshot = false;
  for (const entry of entries) {
    if (inspectHookEntry(meta, entry, findings)) hasSnapshot = true;
  }
  return hasSnapshot;
}

function auditHookGroup(filePath, groupName, group, findings) {
  if (!group || typeof group !== "object") return false;
  if (group.enabled === false) return false;
  let hasSnapshot = false;
  for (const [eventName, entries] of Object.entries(group)) {
    if (auditHookEventEntries({ filePath, groupName, eventName }, entries, findings)) {
      hasSnapshot = true;
    }
  }
  return hasSnapshot;
}

function auditHooksFile(filePath, findings) {
  const raw = readJsonFileSafe(filePath);
  if (!raw || typeof raw !== "object") return false;
  let hasSnapshot = false;
  for (const [groupName, group] of Object.entries(raw)) {
    if (auditHookGroup(filePath, groupName, group, findings)) hasSnapshot = true;
  }
  return hasSnapshot;
}

function pushIfExists(list, filePath) {
  if (fs.existsSync(filePath)) list.push(filePath);
}

function collectHookFilePaths(ctx, allPlugins) {
  const hookFiles = [];
  pushIfExists(hookFiles, path.join(ctx.configDir, "hooks.json"));
  if (ctx.workspace) pushIfExists(hookFiles, path.join(ctx.workspace, ".agents", "hooks.json"));
  for (const pl of allPlugins) pushIfExists(hookFiles, path.join(pl.dir, "hooks.json"));
  return hookFiles;
}

function isPluginHookFile(hf, globalHooksPath, workspaceHooksPath) {
  if (hf === globalHooksPath) return false;
  return !workspaceHooksPath || hf !== workspaceHooksPath;
}

function reportSwarmPluginHookNote(ctx, pluginHookFiles, hasGlobalHooks, findings) {
  if (pluginHookFiles <= 0 || hasGlobalHooks) return;
  findings.push({
    severity: "INFO",
    code: "swarm-skips-plugin-hooks",
    target: path.join(ctx.configDir, "plugins"),
    message: `${pluginHookFiles} installed plugin hooks.json file(s) detected; note upstream #2739: native /swarm workers skip plugin hooks/rules and only run standalone ~/.gemini/config/hooks.json or workspace .agents/hooks.json.`,
  });
}

export function auditHooks(ctx, allPlugins, pluginsByName, findings) {
  let snapshotHookCount = 0;
  let pluginHookFiles = 0;
  const globalHooksPath = path.join(ctx.configDir, "hooks.json");
  const wsHooksPath = ctx.workspace ? path.join(ctx.workspace, ".agents", "hooks.json") : "";
  for (const hf of collectHookFilePaths(ctx, allPlugins)) {
    if (auditHooksFile(hf, findings)) snapshotHookCount += 1;
    if (isPluginHookFile(hf, globalHooksPath, wsHooksPath)) pluginHookFiles += 1;
  }
  const hasDedupedFastPair = pluginsByName.has("workflow-hygiene") && pluginsByName.has("agy-fast");
  const effectiveSnapshotHooks = hasDedupedFastPair ? snapshotHookCount - 1 : snapshotHookCount;
  if (effectiveSnapshotHooks > 1) {
    findings.push({
      severity: "INFO",
      code: "multiple-session-start-snapshots",
      target: "hooks",
      message: `Detected ${snapshotHookCount} hooks.json files registering SessionStart snapshot handlers.`,
    });
  }
  reportSwarmPluginHookNote(ctx, pluginHookFiles, fs.existsSync(globalHooksPath), findings);
}
