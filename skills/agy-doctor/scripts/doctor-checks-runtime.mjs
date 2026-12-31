import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadSharedDecisionConfig, readJsonFileSafe, stripBom } from "../../../scripts/host-compat.mjs";

export const MCP_SERVERS_WARN = 6;
export const MCP_SCHEMAS_WARN = 60;
export const MCP_SCHEMA_BYTES_WARN = 50_000;
export const MCP_TOOL_NAME_MAX_CHARS = 64;
export const HUB_DB_BLOAT_BYTES = 50 * 1024 * 1024;
export const BG_TASK_LOG_BLOAT_BYTES = 50 * 1024 * 1024;

function pushFinding(findings, severity, code, target) {
  return (message) => findings.push({ severity, code, target, message });
}

function isObjectValue(val) {
  return Boolean(val && typeof val === "object");
}

function hasSchemaUnionKey(val, depth = 0) {
  if (!isObjectValue(val) || depth > 12) return false;
  if (Array.isArray(val)) return val.some((item) => hasSchemaUnionKey(item, depth + 1));
  for (const [k, v] of Object.entries(val)) {
    if (k === "anyOf" || k === "oneOf") return true;
    if (hasSchemaUnionKey(v, depth + 1)) return true;
  }
  return false;
}

function recordServerEntry(name, cfg, cfgPath, state) {
  state.configuredServers.add(name);
  if (!isObjectValue(cfg)) return;
  if (cfg.disabled === true) {
    state.disabledServers.add(name);
    if (!state.firstDisabledTarget) state.firstDisabledTarget = cfgPath;
    return;
  }
  state.enabledServerSet.add(name);
  if (state.collectPrimary) state.enabledServers.push(name);
}

function recordServerConfigMap(serversObj, cfgPath, state) {
  if (!isObjectValue(serversObj)) return;
  for (const [name, cfg] of Object.entries(serversObj)) {
    recordServerEntry(name, cfg, cfgPath, state);
  }
}

function registerPluginMcpSource(pluginName, src, state) {
  if (!isObjectValue(src)) return;
  for (const [srvName, cfg] of Object.entries(src)) {
    const combinedKey = `${pluginName}_${srvName}`;
    state.configuredServers.add(srvName);
    state.configuredServers.add(combinedKey);
    if (isObjectValue(cfg) && cfg.disabled === true) continue;
    state.enabledServerSet.add(srvName);
    state.enabledServerSet.add(combinedKey);
    state.pluginMcpPrefixes.set(combinedKey, `mcp_${combinedKey}_`);
  }
}

function collectPluginMcpSources(pl) {
  return [
    pl.manifest?.mcpServers,
    readJsonFileSafe(path.join(pl.dir, "mcp.json"))?.mcpServers,
    readJsonFileSafe(path.join(pl.dir, "mcp_config.json"))?.mcpServers,
    readJsonFileSafe(path.join(pl.dir, ".mcp.json"))?.mcpServers,
  ];
}

function registerPluginMcpServers(allPlugins, state) {
  for (const pl of allPlugins) {
    for (const src of collectPluginMcpSources(pl)) {
      registerPluginMcpSource(pl.name, src, state);
    }
  }
}

function collectMcpInventory(ctx, allPlugins) {
  const mcpCfgPath = path.join(ctx.configDir, "mcp_config.json");
  const mcpCfg = readJsonFileSafe(mcpCfgPath);
  const hasMcpConfig = isObjectValue(mcpCfg?.mcpServers);
  const state = {
    mcpCfgPath,
    hasMcpConfig,
    enabledServers: [],
    disabledServers: new Set(),
    firstDisabledTarget: "",
    configuredServers: new Set(),
    enabledServerSet: new Set(),
    pluginMcpPrefixes: new Map(),
    collectPrimary: true,
  };
  if (hasMcpConfig) recordServerConfigMap(mcpCfg.mcpServers, mcpCfgPath, state);

  state.collectPrimary = false;
  const extraConfigs = [path.join(ctx.geminiHome, "antigravity", "mcp_config.json")];
  if (ctx.workspace) extraConfigs.push(path.join(ctx.workspace, ".agents", "mcp_config.json"));
  for (const cfgPath of extraConfigs) {
    recordServerConfigMap(readJsonFileSafe(cfgPath)?.mcpServers, cfgPath, state);
  }
  registerPluginMcpServers(allPlugins, state);
  return state;
}

function readSchemaSizeAndUnion(fullPath) {
  try {
    const size = fs.statSync(fullPath).size;
    if (size <= 0 || size > 512 * 1024) return { size, hasUnion: false };
    const parsed = readJsonFileSafe(fullPath);
    return { size, hasUnion: Boolean(parsed && hasSchemaUnionKey(parsed)) };
  } catch {
    return { size: 0, hasUnion: false };
  }
}

function inspectMcpSchemaFile(srvName, srvPath, fileName, scanState) {
  const key = `${srvName}/${fileName}`;
  if (scanState.uniqueSchemas.has(key)) return;
  const { size, hasUnion } = readSchemaSizeAndUnion(path.join(srvPath, fileName));
  if (hasUnion) scanState.anyOfSchemaTools.push(key.replace(/\.json$/i, ""));
  scanState.uniqueSchemas.set(key, size);

  const pluginPrefix = scanState.inv.pluginMcpPrefixes.get(srvName);
  if (!pluginPrefix) return;
  const fullToolName = `${pluginPrefix}${fileName.replace(/\.json$/i, "")}`;
  if (fullToolName.length > MCP_TOOL_NAME_MAX_CHARS) {
    scanState.overlongPluginTools.push(fullToolName);
  }
}

function recordStaleCacheDir(srvName, srvPath, scanState) {
  if (scanState.seenStaleNames.has(srvName)) return;
  scanState.seenStaleNames.add(srvName);
  scanState.staleCacheDirs.push({ name: srvName, path: srvPath });
}

function readServerSchemaFiles(srvPath) {
  try {
    return fs.readdirSync(srvPath).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
}

function scanMcpServerDir(srvName, srvPath, scanState) {
  if (scanState.inv.hasMcpConfig && !scanState.inv.configuredServers.has(srvName)) {
    recordStaleCacheDir(srvName, srvPath, scanState);
    return;
  }
  if (scanState.inv.hasMcpConfig && !scanState.inv.enabledServerSet.has(srvName)) return;
  for (const f of readServerSchemaFiles(srvPath)) {
    inspectMcpSchemaFile(srvName, srvPath, f, scanState);
  }
}

function scanMcpCacheDir(mcpDir, scanState) {
  if (!fs.existsSync(mcpDir)) return;
  let servers;
  try {
    servers = fs.readdirSync(mcpDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const srv of servers) {
    if (srv.isDirectory()) scanMcpServerDir(srv.name, path.join(mcpDir, srv.name), scanState);
  }
}

function emitDisabledMcpFinding(inv, findings) {
  if (inv.disabledServers.size === 0) return;
  const list = [...inv.disabledServers].sort();
  pushFinding(
    findings,
    "WARN",
    "mcp-disabled-acp-bug",
    inv.firstDisabledTarget || inv.mcpCfgPath,
  )(
    `${list.length} MCP server(s) marked "disabled": true (${list.slice(0, 6).join(", ")}); \`agy acp\` (#2446) and headless \`agy -p\` (#1088/#2614/#2608) still spawn disabled entries and refresh OAuth — remove unused entries via \`agy mcp remove <name>\`.`,
  );
}

function emitLongPluginToolFinding(ctx, inv, scanState, findings) {
  const longPrefixes = [...inv.pluginMcpPrefixes.values()].filter((p) => p.length >= 52);
  if (scanState.overlongPluginTools.length === 0 && longPrefixes.length === 0) return;
  const src = scanState.overlongPluginTools.length > 0 ? scanState.overlongPluginTools : longPrefixes;
  pushFinding(
    findings,
    "WARN",
    "mcp-plugin-tool-name-64char",
    path.join(ctx.configDir, "plugins"),
  )(
    `Plugin-bundled MCP tool name(s)/prefix exceed or threaten Antigravity's 64-char \`mcp_<plugin>_<server>_<tool>\` limit (agy >= 1.5.25): ${src.slice(0, 3).join(", ")}.`,
  );
}

function emitMcpConfigFindings(ctx, inv, scanState, findings) {
  emitDisabledMcpFinding(inv, findings);
  emitLongPluginToolFinding(ctx, inv, scanState, findings);
  if (scanState.staleCacheDirs.length > 0) {
    pushFinding(
      findings,
      "WARN",
      "mcp-stale-cache-dir",
      scanState.staleCacheDirs[0].path,
    )(
      `Found ${scanState.staleCacheDirs.length} orphaned MCP schema cache dir(s) not present in mcp_config.json: ${scanState.staleCacheDirs.map((d) => d.name).join(", ")}.`,
    );
  }
}

function emitAnyOfSchemaFinding(inv, anyOfSchemaTools, findings) {
  if (anyOfSchemaTools.length === 0) return;
  const sample = anyOfSchemaTools.slice(0, 5).join(", ");
  const more = anyOfSchemaTools.length > 5 ? ` (+${anyOfSchemaTools.length - 5} more)` : "";
  pushFinding(
    findings,
    "INFO",
    "mcp-schema-anyof-oneof",
    inv.mcpCfgPath,
  )(
    `${anyOfSchemaTools.length} enabled MCP tool schema(s) use anyOf/oneOf (${sample}${more}), which can cause schema-coercion issues on Gemini/Antigravity.`,
  );
}

function emitMcpSchemaFindings(inv, scanState, cachedSchemaBytes, findings) {
  const cachedToolSchemas = scanState.uniqueSchemas.size;
  if (cachedSchemaBytes >= MCP_SCHEMA_BYTES_WARN) {
    pushFinding(
      findings,
      "WARN",
      "mcp-eager-budget-risk",
      inv.mcpCfgPath,
    )(
      `Enabled MCP tool schemas total ${(cachedSchemaBytes / 1024).toFixed(1)} KiB (~${Math.ceil(cachedSchemaBytes / 4).toLocaleString()} tok); agy >= 1.5.26 defaults ACP to lazy MCP loading, but eager servers or older CLI releases risk silent tool eviction (~53 KiB cap).`,
    );
  }
  if (inv.enabledServers.length >= MCP_SERVERS_WARN || cachedToolSchemas >= MCP_SCHEMAS_WARN) {
    pushFinding(
      findings,
      "WARN",
      "mcp-turn1-footprint",
      inv.mcpCfgPath,
    )(
      `${inv.enabledServers.length} enabled MCP server(s) (${cachedToolSchemas} cached tool schemas) inflate Turn-1 baseline; remove unused global servers with \`agy mcp remove <name>\` (preferred over \`disable\` per #2614).`,
    );
  }
  emitAnyOfSchemaFinding(inv, scanState.anyOfSchemaTools, findings);
}

function collectMcpCacheRoots(ctx) {
  const mcpRoots = new Set();
  if (ctx.env.ANTIGRAVITY_APP_DATA_DIR) {
    mcpRoots.add(path.join(path.resolve(ctx.env.ANTIGRAVITY_APP_DATA_DIR), "mcp"));
  }
  for (const surf of ["antigravity-cli", "antigravity-ide", "antigravity"]) {
    mcpRoots.add(path.join(ctx.geminiHome, surf, "mcp"));
  }
  return mcpRoots;
}

export function auditMcpFootprint(ctx, allPlugins, findings) {
  const inv = collectMcpInventory(ctx, allPlugins);
  const scanState = {
    inv,
    uniqueSchemas: new Map(),
    anyOfSchemaTools: [],
    overlongPluginTools: [],
    staleCacheDirs: [],
    seenStaleNames: new Set(),
  };
  for (const mcpDir of collectMcpCacheRoots(ctx)) scanMcpCacheDir(mcpDir, scanState);

  let cachedSchemaBytes = 0;
  for (const sz of scanState.uniqueSchemas.values()) cachedSchemaBytes += sz;
  emitMcpConfigFindings(ctx, inv, scanState, findings);
  emitMcpSchemaFindings(inv, scanState, cachedSchemaBytes, findings);

  return {
    enabledMcpServers: inv.enabledServers.length,
    disabledMcpServers: inv.disabledServers.size,
    cachedMcpToolSchemas: scanState.uniqueSchemas.size,
    cachedMcpSchemaBytes: cachedSchemaBytes,
    mcpAnyOfSchemas: scanState.anyOfSchemaTools.length,
    staleMcpCacheDirs: scanState.staleCacheDirs.length,
  };
}

function hasHighSkillFootprint(skillState) {
  return (skillState?.activeCount || 0) >= 40 || (skillState?.promptChars || 0) >= 16_000;
}

function hasHighMcpFootprint(mcp) {
  return (mcp?.cachedMcpSchemaBytes || 0) >= MCP_SCHEMA_BYTES_WARN || (mcp?.enabledMcpServers || 0) >= MCP_SERVERS_WARN;
}

export function auditCustomizationBudgetRisk(ctx, skillState, mcp, findings) {
  if (!hasHighSkillFootprint(skillState) || !hasHighMcpFootprint(mcp)) return;
  const estSkillTok = Math.ceil(skillState.promptChars / 4);
  const schemaKiB = (mcp.cachedMcpSchemaBytes / 1024).toFixed(1);
  pushFinding(
    findings,
    "WARN",
    "skills-eviction-before-mcp-risk",
    path.join(ctx.configDir, "mcp_config.json"),
  )(
    `Combined Turn-1 footprint (${skillState.activeCount} active skills ~${estSkillTok.toLocaleString()} tok + ${mcp.enabledMcpServers} MCP servers / ${schemaKiB} KiB schemas) risks silent skill eviction on agy >= 1.6.4 (skills/workflows/subagents are evicted BEFORE MCP tools); set \`disable-model-invocation: true\` on unused skills and run \`agy mcp remove <name>\` on unused global MCP servers.`,
  );
}

function recordBadHubFile(fpath, fname, result) {
  result.badHubFiles.push(fname);
  if (!result.firstBadHubTarget) result.firstBadHubTarget = fpath;
}

function recordBloatedHubFile(fpath, fname, size, result) {
  result.bloatedHubFiles.push(`${fname} (${(size / (1024 * 1024)).toFixed(1)} MiB)`);
  if (!result.firstBloatedHubTarget) result.firstBloatedHubTarget = fpath;
}

function checkHubStoreFile(fpath, fname, result) {
  if (!fs.existsSync(fpath)) return;
  try {
    const st = fs.statSync(fpath);
    if (!st.isFile()) return;
    if (st.size === 0) recordBadHubFile(fpath, fname, result);
    else if (st.size >= HUB_DB_BLOAT_BYTES) recordBloatedHubFile(fpath, fname, st.size, result);
  } catch {
    recordBadHubFile(fpath, fname, result);
  }
}

export function auditHubDb(ctx, findings) {
  const hubDirs = new Set([path.join(ctx.geminiHome, "antigravity")]);
  if (ctx.env.ANTIGRAVITY_APP_DATA_DIR) hubDirs.add(path.resolve(ctx.env.ANTIGRAVITY_APP_DATA_DIR));

  const res = { badHubFiles: [], bloatedHubFiles: [], firstBadHubTarget: "", firstBloatedHubTarget: "" };
  for (const hubDir of hubDirs) {
    for (const fname of ["agyhub_summaries_proto.pb", "conversation_summaries.db"]) {
      checkHubStoreFile(path.join(hubDir, fname), fname, res);
    }
  }
  if (res.badHubFiles.length > 0) {
    findings.push({
      severity: "WARN",
      code: "hub-db-corrupt-or-empty",
      target: res.firstBadHubTarget,
      message: `Antigravity Hub summary store file(s) are empty/unreadable (${[...new Set(res.badHubFiles)].join(", ")}); deleting them lets Hub rebuild cleanly if experiencing exit-code-2 crash loops.`,
    });
  }
  if (res.bloatedHubFiles.length > 0) {
    findings.push({
      severity: "WARN",
      code: "hub-db-bloat",
      target: res.firstBloatedHubTarget,
      message: `Antigravity Hub summary store file(s) are bloated: ${res.bloatedHubFiles.join(", ")} (long-lived sessions/subagents can grow SQLite/memory [#2430]; prune old conversations).`,
    });
  }
}

function readTailChunk(cliLogPath, size) {
  const readLen = Math.min(size, 64 * 1024);
  const fd = fs.openSync(cliLogPath, "r");
  try {
    const buf = Buffer.alloc(readLen);
    const n = fs.readSync(fd, buf, 0, readLen, size - readLen);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function countRecentOauth429(cliLogPath) {
  if (!cliLogPath || !fs.existsSync(cliLogPath)) return 0;
  try {
    const st = fs.statSync(cliLogPath);
    if (!st.isFile() || st.size === 0) return 0;
    const tail = readTailChunk(cliLogPath, st.size);
    const matches = tail.match(/(?:oauth|token)[^\r\n]{0,120}(?:\b429\b|too many requests)/gi);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

function defaultAdminSettingsPath(ctx) {
  if (ctx.platform === "win32") {
    return path.join(ctx.env.ProgramData || "C:\\ProgramData", "Antigravity", "admin_settings.json");
  }
  return "/etc/antigravity/admin_settings.json";
}

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function findNewestCliLog(logDir) {
  const logs = listDirSafe(logDir)
    .filter((f) => /^cli-.*\.log$/i.test(f))
    .sort();
  return logs.length > 0 ? path.join(logDir, logs[logs.length - 1]) : "";
}

function resolveCliLogPath(ctx) {
  if (ctx.opts.cliLogPath) return ctx.opts.cliLogPath;
  const newestDated = findNewestCliLog(path.join(ctx.geminiHome, "antigravity-cli", "log"));
  if (newestDated) return newestDated;
  const primary = path.join(ctx.geminiHome, "antigravity-cli", "cli.log");
  return fs.existsSync(primary) ? primary : path.join(ctx.geminiHome, "antigravity-cli", "logs", "cli.log");
}

function readLogTailSafe(cliLogPath) {
  const st = statFileSafe(cliLogPath);
  if (!st?.isFile() || st.size === 0) return "";
  try {
    return readTailChunk(cliLogPath, st.size);
  } catch {
    return "";
  }
}

const OAUTH_DCR_FAIL_RE =
  /OAuth setup failed for ([a-zA-Z0-9._-]+):[^\r\n]*(?:client ID|dynamic client registration)/gi;

function findOauthDcrFailures(cliLogPath) {
  const tail = readLogTailSafe(cliLogPath);
  const servers = new Set();
  for (const m of tail.matchAll(OAUTH_DCR_FAIL_RE)) servers.add(m[1]);
  return [...servers].sort();
}

function recordIfBloatedLog(full, thresholdBytes, hits) {
  const st = statFileSafe(full);
  if (st?.isFile() && st.size >= thresholdBytes) {
    hits.push({ path: full, sizeMiB: Number((st.size / (1024 * 1024)).toFixed(1)) });
  }
}

function scanLargeFilesInDir(dir, thresholdBytes, hits, limit = 100) {
  for (const name of listDirSafe(dir).slice(0, limit)) {
    if (name.endsWith(".log")) recordIfBloatedLog(path.join(dir, name), thresholdBytes, hits);
  }
}

function collectBloatedTaskLogs(ctx) {
  const hits = [];
  const cliRoot = path.join(ctx.geminiHome, "antigravity-cli");
  scanLargeFilesInDir(path.join(cliRoot, "log"), BG_TASK_LOG_BLOAT_BYTES, hits, 80);
  const brainDir = path.join(cliRoot, "brain");
  for (const conv of listDirSafe(brainDir).slice(0, 60)) {
    scanLargeFilesInDir(path.join(brainDir, conv, ".system_generated", "tasks"), BG_TASK_LOG_BLOAT_BYTES, hits, 20);
  }
  return hits;
}

function isFsmonitorConfig(cfgPath) {
  return /^\s*fsmonitor\s*=\s*true\b/im.test(readUtf8IfExists(cfgPath));
}

function hasGitFsmonitorEnabled(ctx) {
  const candidates = [path.join(ctx.homeDir, ".gitconfig")];
  if (ctx.workspace) candidates.push(path.join(ctx.workspace, ".git", "config"));
  return candidates.find(isFsmonitorConfig) || "";
}

function emitOauthDcrFinding(cliLogPath, findings) {
  const dcrFailed = findOauthDcrFailures(cliLogPath);
  if (dcrFailed.length === 0) return;
  pushFinding(
    findings,
    "WARN",
    "cli-mcp-oauth-dcr-failed",
    cliLogPath,
  )(
    `Recent CLI log shows OAuth client-ID/DCR startup failure for MCP server(s): ${dcrFailed.join(", ")} — configure explicit OAuth credentials or remove via \`agy mcp remove <name>\`.`,
  );
}

function emitBloatedLogsFinding(ctx, findings) {
  const bloatedLogs = collectBloatedTaskLogs(ctx);
  if (bloatedLogs.length === 0) return;
  const sample = bloatedLogs
    .slice(0, 3)
    .map((b) => `${path.basename(b.path)} (${b.sizeMiB} MiB)`)
    .join(", ");
  pushFinding(
    findings,
    "WARN",
    "bg-task-log-bloat",
    bloatedLogs[0].path,
  )(
    `Detected ${bloatedLogs.length} oversized Antigravity CLI/task log file(s) (>= 50 MiB): ${sample} — check for runaway background task output writes and prune stale logs.`,
  );
}

function emitFsmonitorFinding(ctx, findings) {
  const fsmonitorCfg = hasGitFsmonitorEnabled(ctx);
  if (!fsmonitorCfg) return;
  pushFinding(
    findings,
    "INFO",
    "git-fsmonitor-plugin-install",
    fsmonitorCfg,
  )(
    `Git \`core.fsmonitor = true\` is enabled — note upstream #2973: \`agy plugin install\` can fail if a local clone creates \`.git/fsmonitor--daemon.ipc\`.`,
  );
}

function readUtf8IfExists(filePath) {
  if (!fs.existsSync(filePath)) return "";
  try {
    return stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return "";
  }
}

function isRepowiseExcludedInGit(ws) {
  const gitignore = readUtf8IfExists(path.join(ws, ".gitignore"));
  const exclude = readUtf8IfExists(path.join(ws, ".git", "info", "exclude"));
  return /(?:^|\r?\n)\s*\/?\.repowise\/?(?:\s|$)/.test(`${gitignore}\n${exclude}`);
}

function hasRepowiseDistillHook(ws) {
  for (const rel of [".claude/settings.json", ".claude/settings.local.json"]) {
    const raw = readUtf8IfExists(path.join(ws, rel));
    if (raw && /\brepowise\s+distill\b/i.test(raw)) return path.join(ws, rel);
  }
  return "";
}

export function auditRepowiseIntegration(ctx, findings) {
  if (!ctx.workspace) return;
  const ws = ctx.workspace;
  const distillConflictPath = hasRepowiseDistillHook(ws);
  if (distillConflictPath) {
    findings.push({
      severity: "WARN",
      code: "repowise-distill-hook-conflict",
      target: distillConflictPath,
      message: `Workspace hook config references \`repowise distill\`, which overlaps with workflow-hygiene PostToolUse compression; initialize repowise with \`--no-prose --no-editor-setup --no-distill-hook\`.`,
    });
  }
  const repowiseDir = path.join(ws, ".repowise");
  if (!fs.existsSync(repowiseDir)) return;
  if (fs.existsSync(path.join(ws, ".git")) && !isRepowiseExcludedInGit(ws)) {
    findings.push({
      severity: "WARN",
      code: "repowise-unignored-dir",
      target: repowiseDir,
      message: `Workspace contains \`.repowise/\` without a \`.gitignore\` or \`.git/info/exclude\` rule — add \`.repowise/\` to \`.git/info/exclude\` so local index state is never committed.`,
    });
  }
  const copilotFile = path.join(ws, ".github", "copilot-instructions.md");
  if (fs.existsSync(copilotFile)) {
    findings.push({
      severity: "INFO",
      code: "repowise-copilot-instructions-present",
      target: copilotFile,
      message: `Workspace has both \`.repowise/\` and \`.github/copilot-instructions.md\` (often generated by bare \`repowise init --yes\`); prefer \`repowise init --yes --no-prose --no-editor-setup --no-distill-hook\`.`,
    });
  }
}

export function auditHostSignals(ctx, findings) {
  const adminSettingsPath = ctx.opts.adminSettingsPath || defaultAdminSettingsPath(ctx);
  const adminCfg = readJsonFileSafe(adminSettingsPath);
  if (isObjectValue(adminCfg)) {
    const keys = Object.keys(adminCfg).slice(0, 6).join(", ");
    findings.push({
      severity: "INFO",
      code: "mdm-admin-settings",
      target: adminSettingsPath,
      message: `Enterprise MDM admin_settings.json detected (agy >= 1.5.32; keys: ${keys || "present"}) — features or MCPs marked "disabled by admin" are enforced by host policy.`,
    });
  }

  const cliLogPath = resolveCliLogPath(ctx);
  const oauth429Count = countRecentOauth429(cliLogPath);
  if (oauth429Count >= 3) {
    findings.push({
      severity: "WARN",
      code: "cli-oauth-429-noise",
      target: cliLogPath,
      message: `Detected ${oauth429Count} recent OAuth 429 rate-limit entries in cli.log tail — remove unused OAuth MCP servers (\`agy mcp remove <name>\`, #1088/#2608/#2614) to stop background refresh churn.`,
    });
  }

  emitOauthDcrFinding(cliLogPath, findings);
  emitBloatedLogsFinding(ctx, findings);
  emitFsmonitorFinding(ctx, findings);
}

function isDecisionAnyEnabled(cfg) {
  if (cfg.enabled) return true;
  const blocks = [
    cfg.seamDecision,
    cfg.postToolFilter,
    cfg.dreamTriage,
    cfg.guardrailsGrayZone,
    cfg.mailWatcher,
    cfg.mediaGate,
  ];
  return blocks.some((b) => b?.enabled === true);
}

function statFileSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function isUnreadableEnvFile(stat, status) {
  if (!stat?.isFile()) return true;
  if (stat.size > 64 * 1024) return true;
  return status === "unreadable";
}

function auditDecisionEnvFile(ctx, cfg, findings) {
  if (!cfg.rawApiKeyEnvFile) return;
  if (!cfg.apiKeyEnvFile) {
    findings.push({
      severity: "WARN",
      code: "decision-config-envfile-invalid",
      target: cfg.sourcePath || path.join(ctx.configDir, "decision.json"),
      message: `decision.json "apiKeyEnvFile" must be an absolute or ~/... path (relative paths are ignored for safety).`,
    });
    return;
  }
  const stat = statFileSafe(cfg.apiKeyEnvFile);
  if (isUnreadableEnvFile(stat, cfg.apiKeyEnvFileStatus)) {
    findings.push({
      severity: "WARN",
      code: "decision-config-envfile-missing",
      target: cfg.apiKeyEnvFile,
      message: `decision.json "apiKeyEnvFile" does not point to a readable regular file (<= 64 KiB): ${cfg.apiKeyEnvFile}.`,
    });
    return;
  }
  if (ctx.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    const octal = `0${(stat.mode & 0o777).toString(8)}`;
    findings.push({
      severity: "WARN",
      code: "decision-config-envfile-perms",
      target: cfg.apiKeyEnvFile,
      message: `decision.json "apiKeyEnvFile" has group/world permissions (${octal}); tighten to 0600 (chmod 600).`,
    });
  }
}

function buildMissingEnvNote(cfg) {
  if (cfg.apiKeyEnvFileStatus === "not_found_in_file") {
    return ` and "${cfg.apiKeyEnv}" was not found in apiKeyEnvFile`;
  }
  if (cfg.apiKeyEnvFileStatus === "unreadable") {
    return ` and apiKeyEnvFile could not be read`;
  }
  return "";
}

export function auditDecisionConfig(ctx, findings) {
  const cfg = loadSharedDecisionConfig({ env: ctx.env, homeDir: ctx.homeDir });
  if (cfg.literalApiKeyIgnored) {
    findings.push({
      severity: "ERROR",
      code: "decision-config-literal-key",
      target: cfg.sourcePath || path.join(ctx.configDir, "decision.json"),
      message: `decision.json contains a literal "apiKey" field (ignored for safety); remove it and reference an env variable via "apiKeyEnv" (default "GEMINI_API_KEY").`,
    });
    return;
  }
  auditDecisionEnvFile(ctx, cfg, findings);
  if (!cfg.sourcePath || cfg.hasApiKey) return;
  if (!isDecisionAnyEnabled(cfg)) return;

  const envFileNote = buildMissingEnvNote(cfg);
  findings.push({
    severity: "INFO",
    code: "decision-config-missing-env",
    target: cfg.sourcePath,
    message: `decision.json enables ${cfg.model}, but env var "${cfg.apiKeyEnv}" is unset in this process${envFileNote} (export it in the launcher environment or set "apiKeyEnvFile": "~/.config/env/secrets.env" in decision.json).`,
  });
}

function mapUsageBuckets(buckets) {
  if (!Array.isArray(buckets)) return [];
  return buckets.map((b) => ({
    id: String(b.id || ""),
    window: String(b.window || ""),
    remainingPct: typeof b.remaining_fraction === "number" ? Math.round(b.remaining_fraction * 100) : null,
  }));
}

export function collectUsageSummary(withUsage) {
  if (!withUsage) return null;
  try {
    const res = spawnSync("agy", ["usage", "--json"], {
      encoding: "utf8",
      timeout: 12_000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const parsed = JSON.parse(stripBom(res.stdout).trim());
    const groups = parsed?.command?.data?.groups;
    if (!Array.isArray(groups)) return null;
    return groups.map((g) => ({
      name: String(g.name || ""),
      buckets: mapUsageBuckets(g.buckets),
    }));
  } catch {
    // agy < 1.5.22 or offline — fail open
    return null;
  }
}
