/**
 * Markdown and JSON report formatters for `token-audit`.
 */

import { readPluginVersion } from "../../../scripts/host-compat.mjs";
import { CHARS_PER_TOKEN } from "./audit-env.mjs";
import { BILLABLE_CACHE_WEIGHT, BILLABLE_OUT_WEIGHT, median, topEntries } from "./audit-transcript.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

function fmt(n) {
  return Math.round(n).toLocaleString("en-US");
}

function pctStr(part, whole) {
  return whole > 0 ? ((100 * part) / whole).toFixed(1) : "0.0";
}

function formatMapTop(map, limit, sep = "=") {
  return topEntries(map, limit)
    .map(([k, v]) => `${k}${sep}${v}`)
    .join(", ");
}

function formatObjTop(obj, limit) {
  return Object.entries(obj || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
}

function appendHeaderAndTokens(lines, r, opts) {
  const version = opts.pluginVersion || PLUGIN_VERSION;
  const truncNote = opts.truncated
    ? ` [truncated: showing ${r.sessionsCount} of ${opts.totalMatched}; pass --max-sessions 0 for all]`
    : "";
  lines.push(
    `# AGY Token Audit (${r.sessionsCount} sessions, ${r.totalTurns} LLM turns) [workflow-hygiene@${version}]${truncNote}`,
  );
  lines.push(`- Sessions scanned: ${r.sessionsLabels.join(", ")}`);

  const cacheHitPct = pctStr(r.cacheRead, r.uncachedIn + r.cacheRead);
  const billableEq = Math.round(r.uncachedIn + r.cacheRead * BILLABLE_CACHE_WEIGHT + r.outTok * BILLABLE_OUT_WEIGHT);
  lines.push(
    `- Tokens: uncached_in=${fmt(r.uncachedIn)} | cache_read=${fmt(r.cacheRead)} (${cacheHitPct}% cache hit) | ` +
      `output=${fmt(r.outTok)} | est. billable_eq(1:0.1:5)=${fmt(billableEq)}`,
  );
}

function appendSubagentModelLines(lines, r) {
  if (r.subagentModels.size === 0) return;
  lines.push(`  - Subagent models: ${formatMapTop(r.subagentModels, 6)}`);
  const xhighCount = [...r.subagentModels.entries()]
    .filter(([k]) => /xhigh/i.test(k))
    .reduce((acc, [, v]) => acc + v, 0);
  if (xhighCount <= 0 || r.subagentStats.sessions <= 0) return;
  const pct = Math.round((100 * xhighCount) / r.subagentStats.sessions);
  lines.push(
    `  - Subagent xhigh risk: ${xhighCount}/${r.subagentStats.sessions} (${pct}%) ran on xhigh (prefer flash/high for routine subagents/swarm workers to avoid mid-turn cache collapses)`,
  );
}

function appendRoleAndTurn1Lines(lines, r) {
  const rootHit = pctStr(r.rootStats.cacheRead, r.rootStats.uncachedIn + r.rootStats.cacheRead);
  const subHit = pctStr(r.subagentStats.cacheRead, r.subagentStats.uncachedIn + r.subagentStats.cacheRead);
  lines.push(
    `- Root vs Subagent: root=${r.rootStats.sessions} (${r.rootStats.turns} turns, ${rootHit}% hit, billable_eq=${fmt(r.rootStats.billableEq)}) | ` +
      `subagents=${r.subagentStats.sessions} (${r.subagentStats.turns} turns, ${subHit}% hit, billable_eq=${fmt(r.subagentStats.billableEq)})`,
  );
  appendSubagentModelLines(lines, r);
  if (r.rootTurn1Tokens.length === 0) return;
  const maxT1 = r.rootTurn1Tokens.reduce((m, v) => Math.max(m, v), 0);
  lines.push(
    `- Turn-1 root baseline: median=${fmt(median(r.rootTurn1Tokens))}, max=${fmt(maxT1)} (${r.rootTurn1Tokens.length} root sessions)`,
  );
}

function formatCacheOffender(o) {
  const gap = o.gapSec == null ? "?s" : `${o.gapSec}s`;
  const prev = o.prevTools?.length ? ` prev=[${o.prevTools.join(",")}]` : "";
  const cur = o.curTools?.length ? ` cur=[${o.curTools.join(",")}]` : "";
  return `${o.convId}:${o.step}(${fmt(o.uncachedIn)}t,${gap},${o.cause}${prev}${cur})`;
}

function formatDropBucketSuffix(label, bucket) {
  if (!bucket?.count) return "";
  return ` | ${label}=${bucket.count}(${fmt(bucket.uncachedIn)}t)`;
}

function appendCacheDropLines(lines, r) {
  const cause = r.cacheDrops.byCause || { system_wakeup: 0, user_input: 0, tool_step: 0, other: 0 };
  const idleSuffix = formatDropBucketSuffix("idle_wakeup(>=25m)", r.cacheDrops.idleWakeupDrains);
  const planSuffix = formatDropBucketSuffix("plan_mode", r.cacheDrops.planModeDrops);
  const switchSuffix = r.modelSwitches ? ` | mid_session_model_switches=${r.modelSwitches}` : "";
  lines.push(
    `- Non-checkpoint cache drops: ${r.cacheDrops.count} (${fmt(r.cacheDrops.uncachedIn)} uncached_in | ` +
      `<120s=${r.cacheDrops.under120s.count}, >=120s=${r.cacheDrops.over120s.count}, unknown=${r.cacheDrops.unknown.count} | ` +
      `causes: wakeup=${cause.system_wakeup}, user=${cause.user_input}, tool=${cause.tool_step}, other=${cause.other}${idleSuffix}${planSuffix}${switchSuffix})`,
  );
  if (Array.isArray(r.cacheDrops.offenders) && r.cacheDrops.offenders.length > 0) {
    lines.push(
      `  - Top cache-break culprits: ${r.cacheDrops.offenders.slice(0, 5).map(formatCacheOffender).join("; ")}`,
    );
  }
}

function appendCompactionLine(lines, compactions) {
  if (!compactions || compactions.total <= 0) return;
  if (compactions.measured <= 0) return;
  const avgBefore = Math.round(compactions.totalBefore / compactions.measured);
  const avgAfter = Math.round(compactions.totalAfter / compactions.measured);
  const savedPct = pctStr(avgBefore - avgAfter, avgBefore);
  lines.push(
    `  - Compaction quality: measured=${compactions.measured}/${compactions.total} ` +
      `(avg ${fmt(avgBefore)} -> ${fmt(avgAfter)}, -${savedPct}%) | ` +
      `low_saving(>50%)=${compactions.lowSaving}, premature(<=300s)=${compactions.premature}, dormant(>=24h)=${compactions.dormant}`,
  );
}

function appendQuartileLine(lines, r) {
  if (r.sessionsCount !== 1 || r.turnCacheReads.length < 8) return;
  const q = Math.floor(r.turnCacheReads.length / 4);
  const qs = [
    ["Q1", r.turnCacheReads.slice(0, q)],
    ["Q2", r.turnCacheReads.slice(q, 2 * q)],
    ["Q3", r.turnCacheReads.slice(2 * q, 3 * q)],
    ["Q4", r.turnCacheReads.slice(3 * q)],
  ].map(([label, chunk]) => `${label}=${fmt(chunk.reduce((a, b) => a + b, 0) / Math.max(1, chunk.length))}`);
  lines.push(`  - Cache-read quartiles: ${qs.join(", ")}`);
}

function appendContextLines(lines, r) {
  if (r.totalTurns <= 0) return;
  const avgCr = r.cacheRead / r.totalTurns;
  const peakCr = r.turnCacheReads.reduce((m, v) => Math.max(m, v), 0);
  lines.push(
    `- Context pressure: avg cache_read/turn=${fmt(avgCr)}, peak=${fmt(peakCr)}, checkpoints=${r.checkpoints} | ` +
      `zero-tool turns=${r.zeroToolTurns}/${r.totalTurns} (${pctStr(r.zeroToolTurns, r.totalTurns)}%, cache_read=${fmt(r.zeroToolCacheRead)})`,
  );
  appendCompactionLine(lines, r.compactions);
  appendQuartileLine(lines, r);
}

function appendSingleToolLines(lines, r) {
  lines.push(
    `- Single-tool turns: genuine unbatched=${r.genuineSingleToolTurns}/${r.toolTurns} (${pctStr(r.genuineSingleToolTurns, r.toolTurns)}%) | ` +
      `chained run_command(R5)=${r.singleChainedCmdTurns}/${r.toolTurns} (${pctStr(r.singleChainedCmdTurns, r.toolTurns)}%) | ` +
      `total=${r.singleToolTurns}/${r.toolTurns} (${pctStr(r.singleToolTurns, r.toolTurns)}%) | ` +
      `streaks(>=3)=${r.singleStreaksGe3}, max=${r.maxSingleStreak} | ` +
      `uncached=${fmt(r.singleUncachedIn)}, cache_read=${fmt(r.singleCacheRead)}`,
  );
  if (r.genuineSingleToolKinds.size > 0) {
    lines.push(`  - Top genuine single-tool tools: ${formatMapTop(r.genuineSingleToolKinds, 6)}`);
  }
  if (r.singleCmdKinds.size > 0) {
    lines.push(`  - Top genuine single-tool commands: ${formatMapTop(r.singleCmdKinds, 6)}`);
  }
}

function appendReadLines(lines, r) {
  lines.push(
    `- read_file: total=${r.readTotal}, small(<=150L)=${r.readSmall}, redundant_unchanged=${r.redundantUnchangedReads || 0}, high_ctx(>150K)_images=${r.highCtxImageReads}`,
  );
  if (r.readPerFile.size > 0) {
    lines.push(
      `  - Hottest repeated files: ${topEntries(r.readPerFile, 5)
        .map(([k, v]) => `${k}:${v}x`)
        .join(", ")}`,
    );
  }
  if (r.redundantReadFiles?.size > 0) {
    lines.push(
      `  - Top redundant unchanged reads: ${topEntries(r.redundantReadFiles, 5)
        .map(([k, v]) => `${k}:${v}x`)
        .join(", ")}`,
    );
  }
}

function appendCommandAndLoopLines(lines, r) {
  const gateFailPct = pctStr(r.justGateFail, r.justGateTotal);
  const redundantNote =
    r.redundantVerifyCmds?.size > 0 ? ` [redundant: ${formatMapTop(r.redundantVerifyCmds, 5)}]` : "";
  lines.push(
    `- run_command: total=${r.cmdTotal}, nonzero=${r.cmdNonzero}, redundant_verify=${r.redundantVerifyReruns || 0} | ` +
      `just gate: ${r.justGateFail}/${r.justGateTotal} failed (${gateFailPct}%)${redundantNote}`,
  );
  lines.push(
    `- Polling signals: manage_task(status)=${r.manageStatusPolls} (standalone=${r.manageStatusStandaloneTurns}), ` +
      `standalone schedule=${r.scheduleStandaloneTurns}, mcp index_status=${r.mcpIndexStatusPolls}`,
  );
  if (!r.loopSignals) return;
  const sigs = r.loopSignals.topSignatures?.size > 0 ? ` [${formatMapTop(r.loopSignals.topSignatures, 5)}]` : "";
  lines.push(
    `- Loop signals (bounded-autonomy): streaks(>=3)=${r.loopSignals.streaksGe3}, ` +
      `critical(>=6)=${r.loopSignals.streaksGe6}, max_repeat=${r.loopSignals.maxRepeat}${sigs}`,
  );
}

function formatSurfacePart([surf, b]) {
  return `${surf}(${b.sessions}s, switches=${b.modelSwitches}, edit_err=${pctStr(b.editErrors, b.editTotal)}%, single=${pctStr(b.genuineSingleToolTurns, b.toolTurns)}%)`;
}

function appendEditAndSurfaceLines(lines, r) {
  lines.push(`- edit_file: total=${r.editTotal}, errors=${r.editErrors} (${pctStr(r.editErrors, r.editTotal)}%)`);
  if (!(r.bySurface instanceof Map) || r.bySurface.size <= 1) return;
  const parts = [...r.bySurface.entries()].sort(([a], [b]) => a.localeCompare(b)).map(formatSurfacePart);
  lines.push(`- Surface breakdown: ${parts.join(" | ")}`);
}

function appendSubagentAndSpillLines(lines, r) {
  const customSubTotal = [...r.subagentCustomCalls.values()].reduce((a, b) => a + b, 0);
  const customSuffix = r.subagentCustomCalls.size > 0 ? ` [${formatMapTop(r.subagentCustomCalls, 5)}]` : "";
  const reqSuffix =
    r.subagentRequestedModels.size > 0 ? ` | requested models: ${formatMapTop(r.subagentRequestedModels, 5)}` : "";
  lines.push(
    `- Subagents (R8 4x quota guard): builtin(1x)=${r.subagentBuiltinCalls}, ` +
      `custom(4x-risk)=${customSubTotal}, define_subagent=${r.defineSubagentCalls}${customSuffix}${reqSuffix}`,
  );
  lines.push(`- Code lookup: shell grep/rg=${r.grepCmds} vs codebase-memory-mcp=${r.cbmCalls}`);

  const compSuffix = r.compressorHits
    ? ` | PostToolUse compressed=${r.compressorHits} (saved ${(r.compressorSavedChars / 1024).toFixed(1)} KiB / ~${fmt(r.compressorSavedChars / CHARS_PER_TOKEN)} tok)`
    : "";
  lines.push(
    `- Oversized step outputs (>10 KiB): ${r.oversizedStepFiles} files (${(r.oversizedStepBytes / 1024).toFixed(1)} KiB) | ` +
      `spill_rereads=${r.spillRereads || 0} (extra turns reading output.txt)${compSuffix}`,
  );
  if (r.oversizedByKind.size === 0) return;
  const ov = topEntries(r.oversizedByKind, 8)
    .map(([k, b]) => `${k}=${r.oversizedCountByKind.get(k) || 0} (${(b / 1024).toFixed(1)} KiB)`)
    .join(", ");
  lines.push(`  - By command kind: ${ov}`);
}

function resolveDuplicateSkillsList(opts) {
  if (Array.isArray(opts.duplicateSkills)) return opts.duplicateSkills;
  return Array.isArray(opts.skillInventory?.duplicates) ? opts.skillInventory.duplicates : null;
}

function isUserSkillUnused(skill, skillReads) {
  const byDir = skillReads?.get(skill.dirName.toLowerCase()) || 0;
  const byName = skillReads?.get(skill.name.toLowerCase()) || 0;
  return byDir === 0 && byName === 0;
}

function sortUnusedSkills(a, b) {
  if (b.promptChars !== a.promptChars) return b.promptChars - a.promptChars;
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

function appendUnusedSkillsLine(lines, inv, skillReads) {
  if (inv.activeUserSkills.length === 0) return;
  const unusedUser = inv.activeUserSkills.filter((s) => isUserSkillUnused(s, skillReads)).sort(sortUnusedSkills);
  if (unusedUser.length === 0) return;
  const topUnused = unusedUser.slice(0, 5).map((s) => `${s.name}(~${Math.round(s.promptChars / CHARS_PER_TOKEN)}t)`);
  const suffix = unusedUser.length > 5 ? ", ..." : "";
  lines.push(
    `  - Unused active user skills (0 reads in window): ${unusedUser.length}/${inv.activeUserSkills.length} ` +
      `[${topUnused.join(", ")}${suffix}] (tip: set disable-model-invocation: true to keep /skill-name at 0 Turn-1 tokens)`,
  );
}

function appendSkillLines(lines, r, opts) {
  const dupSkills = resolveDuplicateSkillsList(opts);
  if (Array.isArray(dupSkills)) {
    const detail =
      dupSkills.length === 0
        ? "0"
        : `${dupSkills.length} [${dupSkills.map((d) => `${d.name} (${d.sources.join(" + ")})`).join(", ")}]`;
    lines.push(`- Duplicate skills (user vs plugins): ${detail}`);
  }
  const inv = opts.skillInventory;
  if (!inv) return;
  lines.push(
    `- Turn-1 skill footprint: ${inv.activeCount} active (~${fmt(inv.estTokens)} tok; ` +
      `user=${inv.bySource.user}, plugins=${inv.bySource.plugins}, builtin=${inv.bySource.builtin}), ` +
      `${inv.manualOnlyCount} manual-only`,
  );
  appendUnusedSkillsLine(lines, inv, r.skillReads);
}

function formatMotifEntry([k, v]) {
  return `"${k}"=${v}x`;
}

function collectRepeatedMotifs(motifs) {
  if (!(motifs instanceof Map)) return [];
  return [...motifs.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
}

function appendCodeSceneRatioTip(lines, r) {
  const cs = r.mcpServerCalls?.get("codescene") || 0;
  const cbm = r.cbmCalls || 0;
  if (cs < 25 || cs <= cbm) return;
  const rw = r.mcpServerCalls?.get("repowise") || 0;
  lines.push(
    `  - CodeScene over-polling: codescene=${cs} vs codebase-memory-mcp=${cbm}, repowise=${rw} (tip: use repowise get_health for mid-wave triage and reserve codescene for commit/PR boundaries)`,
  );
}

function appendPromptMotifLines(lines, r) {
  const repeated = collectRepeatedMotifs(r.promptMotifs);
  if (repeated.length === 0) return;
  lines.push(`- Repeated root prompt motifs (>=2x): ${repeated.map(formatMotifEntry).join(", ")}`);
}

function appendMcpLines(lines, r, mcp) {
  if (!mcp) return;
  lines.push(`- Global MCP servers: ${mcp.enabled.length} enabled, ${mcp.disabled.length} disabled`);
  if (r.mcpServerCalls?.size > 0) lines.push(`  - MCP calls in window: ${formatMapTop(r.mcpServerCalls, 8)}`);
  appendCodeSceneRatioTip(lines, r);
  const eagerTools = r.eagerMcpToolNames ? [...r.eagerMcpToolNames] : [];
  const unusedMcp = mcp.enabled.filter(
    (srv) => (r.mcpServerCalls?.get(srv) || 0) === 0 && !eagerTools.some((t) => t.startsWith(`mcp_${srv}_`)),
  );
  if (unusedMcp.length > 0) {
    lines.push(
      `  - Unused enabled MCP servers (0 calls in window): ${unusedMcp.join(", ")} (tip: agy mcp remove <name>; avoid disable in headless -p per #2614)`,
    );
  }
}

function appendGuardrailsLines(lines, gt) {
  if (!gt) return;
  const surfs = Object.entries(gt.activeSurfaces || {})
    .map(([s, info]) => `${s}:${info.mode}@${info.version}`)
    .join(", ");
  const topRules = formatObjTop(gt.byRule, 5);
  const gateParts = formatObjTop(gt.byDecisionGate, 4);
  lines.push(
    `- Guardrails telemetry (agy-guardrails): events=${gt.totalEvents}` +
      `${surfs ? ` | active=[${surfs}]` : ""}` +
      `${topRules ? ` | rules=[${topRules}]` : ""}` +
      `${gateParts ? ` | decision2=[${gateParts}]` : ""}`,
  );
}

export function formatReport(r, opts = {}) {
  const lines = [];
  appendHeaderAndTokens(lines, r, opts);
  appendRoleAndTurn1Lines(lines, r);
  appendCacheDropLines(lines, r);
  appendContextLines(lines, r);
  appendSingleToolLines(lines, r);
  appendReadLines(lines, r);
  appendCommandAndLoopLines(lines, r);
  appendEditAndSurfaceLines(lines, r);
  appendSubagentAndSpillLines(lines, r);
  appendSkillLines(lines, r, opts);
  appendMcpLines(lines, r, opts.mcpConfig);
  appendGuardrailsLines(lines, opts.guardrailsTelemetry);
  appendPromptMotifLines(lines, r);
  return lines.join("\n");
}

export function toJsonSafe(val) {
  if (val instanceof Map) return Object.fromEntries([...val.entries()].map(([k, v]) => [k, toJsonSafe(v)]));
  if (val instanceof Set) return [...val].map(toJsonSafe);
  if (Array.isArray(val)) return val.map(toJsonSafe);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = toJsonSafe(v);
    return out;
  }
  return val;
}
