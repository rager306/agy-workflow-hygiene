/**
 * Long-lived `agy` CLI worker RSS / swap / uptime diagnostics for `/agy-doctor`.
 * Zero dependencies; uses `ps` + optional Linux `/proc/<pid>` enrichment and fails open.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const WORKER_RSS_WARN_MIB_DEFAULT = 2560; // 2.5 GiB
export const WORKER_UPTIME_INFO_HOURS = 48;

const DISABLED_VALUES = new Set(["0", "off", "false", "disabled", "none", "no"]);
const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;
const AGY_BIN_RE = /(?:^|[\\/])agy(?:\.exe)?$/i;

export function resolveWorkerRssWarnMiB(env = process.env) {
  const raw = env.AGY_DOCTOR_RSS_WARN_MIB;
  const lower = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!lower) return WORKER_RSS_WARN_MIB_DEFAULT;
  if (DISABLED_VALUES.has(lower)) return 0;
  const n = Number.parseInt(lower, 10);
  return Number.isFinite(n) ? Math.max(256, Math.min(65_536, n)) : WORKER_RSS_WARN_MIB_DEFAULT;
}

function isAgyCliArgs(argsText) {
  const firstToken = String(argsText || "")
    .trim()
    .split(/\s+/)[0];
  return Boolean(firstToken) && AGY_BIN_RE.test(firstToken);
}

export function parsePsWorkerLine(line) {
  const match = PS_LINE_RE.exec(String(line || ""));
  if (!match) return null;
  const args = match[5].trim();
  if (!isAgyCliArgs(args)) return null;
  return {
    pid: Number.parseInt(match[1], 10),
    ppid: Number.parseInt(match[2], 10),
    uptimeSec: Number.parseInt(match[3], 10),
    rssMiB: Math.round(Number.parseInt(match[4], 10) / 1024),
    swapMiB: 0,
    workspace: "",
    cmd: args.slice(0, 80),
  };
}

function readProcSwapMiB(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmSwap:\s*(\d+)\s*kB/im.exec(status);
    return m ? Math.round(Number.parseInt(m[1], 10) / 1024) : 0;
  } catch {
    return 0;
  }
}

function readProcWorkspaceBase(pid) {
  try {
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    return cwd ? path.basename(cwd) : "";
  } catch {
    return "";
  }
}

function enrichLinuxWorker(proc, platform) {
  if (platform !== "linux") return proc;
  return { ...proc, swapMiB: readProcSwapMiB(proc.pid), workspace: readProcWorkspaceBase(proc.pid) };
}

function isValidPsResult(res) {
  return !res?.error && res?.status === 0 && Boolean(res?.stdout);
}

function parsePsOutputWorkers(stdout, platform) {
  const out = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const parsed = parsePsWorkerLine(line);
    if (parsed) out.push(enrichLinuxWorker(parsed, platform));
  }
  return out;
}

export function collectWorkerProcesses(opts = {}) {
  if (typeof opts.listProcesses === "function") {
    const custom = opts.listProcesses();
    return Array.isArray(custom) ? custom : [];
  }
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return [];
  try {
    const res = spawnSync("ps", ["-eo", "pid=,ppid=,etimes=,rss=,args="], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    });
    return isValidPsResult(res) ? parsePsOutputWorkers(res.stdout, platform) : [];
  } catch {
    return [];
  }
}

function formatGiB(mib) {
  return mib >= 1024 ? `${(mib / 1024).toFixed(2)} GiB` : `${mib} MiB`;
}

function formatUptimeHours(sec) {
  return `${Math.round((Number(sec || 0) / 3600) * 10) / 10}h`;
}

function describeWorkerLabel(w) {
  const ws = w.workspace ? ` (${w.workspace})` : "";
  const swapPart = w.swapMiB > 0 ? ` + ${w.swapMiB} MiB swap` : "";
  return `pid ${w.pid}${ws}: ${formatGiB(w.rssMiB)}${swapPart}, uptime ${formatUptimeHours(w.uptimeSec)}`;
}

function mapWorkerSummaryRow(w) {
  return {
    pid: w.pid,
    workspace: w.workspace || "",
    rssMiB: w.rssMiB,
    swapMiB: w.swapMiB || 0,
    uptimeSec: w.uptimeSec || 0,
  };
}

function summarizeWorkerMetrics(workers, warnMiB) {
  let maxRssMiB = 0;
  let totalRssMiB = 0;
  let totalSwapMiB = 0;
  const highRss = [];
  for (const w of workers) {
    const rss = Number(w.rssMiB || 0);
    totalRssMiB += rss;
    totalSwapMiB += Number(w.swapMiB || 0);
    if (rss > maxRssMiB) maxRssMiB = rss;
    if (warnMiB > 0 && rss >= warnMiB) highRss.push(w);
  }
  return { maxRssMiB, totalRssMiB, totalSwapMiB, highRss };
}

function emitHighRssFinding(highRss, warnMiB, findings) {
  if (highRss.length === 0) return;
  const sorted = [...highRss].sort((a, b) => Number(b.rssMiB || 0) - Number(a.rssMiB || 0));
  const sample = sorted.slice(0, 5).map(describeWorkerLabel).join("; ");
  findings.push({
    severity: "WARN",
    code: "worker-high-rss",
    target: "agy-cli-workers",
    message: `${sorted.length} long-lived \`agy\` CLI worker(s) exceed ${formatGiB(warnMiB)} RSS (${sample}); recycle at an idle milestone boundary (\`conv-status.mjs recycle --workspace <name> --apply\` or \`/exit\` + \`agy -c\`).`,
  });
}

export function auditWorkerProcesses(ctx, findings) {
  const warnMiB = resolveWorkerRssWarnMiB(ctx.env);
  const workers = collectWorkerProcesses({ platform: ctx.platform, listProcesses: ctx.opts?.listProcesses });
  const stats = summarizeWorkerMetrics(workers, warnMiB);
  emitHighRssFinding(stats.highRss, warnMiB, findings);
  return {
    count: workers.length,
    maxRssMiB: stats.maxRssMiB,
    totalRssMiB: stats.totalRssMiB,
    totalSwapMiB: stats.totalSwapMiB,
    highRssCount: stats.highRss.length,
    warnThresholdMiB: warnMiB,
    workers: workers.map(mapWorkerSummaryRow),
  };
}
