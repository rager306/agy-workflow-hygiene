#!/usr/bin/env node
/**
 * Cross-platform Antigravity transcript.jsonl auditor for token, latency,
 * and 4x custom-agent quota hygiene (R1-R8).
 *
 * Automatically scans Antigravity CLI, IDE, and Desktop 2.0 brain directories
 * across Ubuntu/Linux, Windows, and Ubuntu WSL.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverBrainDirs } from "../../../scripts/host-compat.mjs";

const BUILTIN_SUBAGENTS = new Set(["self", "research", "image-generator"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const HIGH_CONTEXT_IMAGE_THRESHOLD = 150_000;

function unwrapArg(val) {
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function parseArgsObj(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = unwrapArg(v);
  }
  return out;
}

export function classifyCmd(cmd) {
  const c = String(cmd || "").trim();
  if (c.includes("codex exec") || c.includes("codex review")) return "codex";
  if (c.includes("gh run watch")) return "gh_run_watch";
  if (c.includes("gh run ") || c.includes("gh pr ")) return "gh_other";
  if (c.includes("gitnexus")) return "gitnexus";
  if (/\b(preflight|governor|harness)\b/i.test(c)) return "harness_reports";
  if (c.includes("just gate")) return "just_gate";
  if (c.includes("cargo deny")) return "cargo_deny";
  if (c.includes("cargo clippy")) return "cargo_clippy";
  if (c.includes("cargo check")) return "cargo_check";
  if (c.includes("cargo test") || c.includes("cargo nextest")) return "cargo_test";
  if (/\b(rg|grep|Select-String)\b/i.test(c)) return "grep_rg";
  if (/^git\s+/i.test(c)) return "git";
  if (/^(ls|dir|Get-ChildItem)\b/i.test(c)) return "ls";
  return "other";
}

function inc(map, key, by = 1) {
  map.set(key, (map.get(key) || 0) + by);
}

function topEntries(map, limit) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

export function findTranscripts({ brainDir = null, surface = "all", sessions = 10, conversation = null, env = process.env, homeDir } = {}) {
  const roots = discoverBrainDirs({ brainDir, surface, env, homeDir });
  if (conversation) {
    for (const root of roots) {
      const candidate = path.join(root.dir, conversation, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return [{ surface: root.surface, path: candidate, mtimeMs: fs.statSync(candidate).mtimeMs }];
      }
    }
    return [];
  }

  const found = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const tpath = path.join(root.dir, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(tpath);
        if (st.isFile()) {
          found.push({ surface: root.surface, path: tpath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // skip
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, sessions);
}

export function auditTranscriptFiles(transcriptEntries) {
  let totalTurns = 0;
  let toolTurns = 0;
  let zeroToolTurns = 0;
  let singleToolTurns = 0;
  const singleToolKinds = new Map();
  const singleCmdKinds = new Map();

  let uncachedIn = 0;
  let cacheRead = 0;
  let outTok = 0;
  let singleUncachedIn = 0;
  let singleCacheRead = 0;
  let zeroToolCacheRead = 0;
  const turnCacheReads = [];
  let checkpoints = 0;

  let readTotal = 0;
  let readSmall = 0;
  let highCtxImageReads = 0;
  const readPerFile = new Map();

  let cmdTotal = 0;
  let cmdNonzero = 0;
  let justGateTotal = 0;
  let justGateFail = 0;
  let grepCmds = 0;
  let cbmCalls = 0;

  let manageStatusPolls = 0;
  let manageStatusStandaloneTurns = 0;
  let scheduleStandaloneTurns = 0;
  let mcpIndexStatusPolls = 0;
  let editTotal = 0;
  let editErrors = 0;

  let defineSubagentCalls = 0;
  let subagentBuiltinCalls = 0;
  const subagentCustomCalls = new Map();

  let oversizedStepFiles = 0;
  let oversizedStepBytes = 0;
  const oversizedByKind = new Map();
  const oversizedCountByKind = new Map();

  for (const item of transcriptEntries) {
    const tpath = item.path;
    const convId = path.basename(path.dirname(path.dirname(path.dirname(tpath))));
    const stepsDir = path.join(path.dirname(path.dirname(tpath)), "steps");
    const pending = [];

    const lines = fs.readFileSync(tpath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const evType = ev.type || "";
      if (evType === "CHECKPOINT") {
        checkpoints += 1;
      } else if (evType === "PLANNER_RESPONSE") {
        totalTurns += 1;
        const uIn = Number(ev.input_tokens || 0);
        const uCr = Number(ev.cache_read_tokens || 0);
        const uOut = Number(ev.output_tokens || 0);
        uncachedIn += uIn;
        cacheRead += uCr;
        outTok += uOut;
        turnCacheReads.push(uCr);

        pending.length = 0;
        const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : [];
        if (toolCalls.length === 0) {
          zeroToolTurns += 1;
          zeroToolCacheRead += uCr;
          continue;
        }

        toolTurns += 1;
        if (toolCalls.length === 1) {
          singleToolTurns += 1;
          singleUncachedIn += uIn;
          singleCacheRead += uCr;
          const tc0 = toolCalls[0];
          const name0 = tc0.name || "unknown";
          inc(singleToolKinds, name0);
          const args0 = parseArgsObj(tc0.args);
          if (name0 === "run_command") {
            inc(singleCmdKinds, classifyCmd(args0.CommandLine || ""));
          } else if (name0 === "manage_task" && args0.Action === "status") {
            manageStatusStandaloneTurns += 1;
          } else if (name0 === "schedule") {
            scheduleStandaloneTurns += 1;
          }
        }

        for (const tc of toolCalls) {
          const name = tc.name || "";
          const targs = parseArgsObj(tc.args);
          let kind = name;
          if (name === "read_file") {
            readTotal += 1;
            const filePath = String(targs.Path || "");
            inc(readPerFile, `${path.basename(filePath)}(${convId.slice(0, 8)})`);
            const ext = path.extname(filePath).toLowerCase();
            if (IMAGE_EXTS.has(ext) && uIn + uCr >= HIGH_CONTEXT_IMAGE_THRESHOLD) {
              highCtxImageReads += 1;
            }
            const s = targs.StartLine;
            const e = targs.EndLine;
            if (Number.isInteger(s) && Number.isInteger(e) && e - s + 1 <= 150) {
              readSmall += 1;
            }
          } else if (name === "run_command") {
            cmdTotal += 1;
            kind = classifyCmd(targs.CommandLine || "");
            if (kind === "just_gate") justGateTotal += 1;
            if (kind === "grep_rg") grepCmds += 1;
          } else if (name === "manage_task" && targs.Action === "status") {
            manageStatusPolls += 1;
          } else if (name === "edit_file") {
            editTotal += 1;
          } else if (name === "define_subagent") {
            defineSubagentCalls += 1;
          } else if (name === "invoke_subagent") {
            const subType = String(targs.TypeName || "").trim();
            if (BUILTIN_SUBAGENTS.has(subType)) {
              subagentBuiltinCalls += 1;
            } else {
              inc(subagentCustomCalls, subType || "<empty>");
            }
          } else if (name === "call_mcp_tool" && targs.ServerName === "codebase-memory-mcp") {
            cbmCalls += 1;
            if (targs.ToolName === "index_repository" && targs.Arguments?.status === true) {
              mcpIndexStatusPolls += 1;
            }
          }
          pending.push([name, kind]);
        }
      } else if (evType === "GENERIC" && pending.length > 0) {
        const [tname, kind] = pending.shift();
        const content = String(ev.content || "");
        const status = String(ev.status || "");
        const errStr = String(ev.error || "");
        const stepIdx = ev.step_index;

        if (tname === "run_command") {
          const m = /Command exited with code (\d+)/.exec(content);
          if (status === "ERROR" || errStr || (m && m[1] !== "0")) {
            cmdNonzero += 1;
            if (kind === "just_gate") justGateFail += 1;
          }
          if (stepIdx != null) {
            const outTxt = path.join(stepsDir, String(stepIdx), "output.txt");
            try {
              const sz = fs.statSync(outTxt).size;
              if (sz > 10_240) {
                inc(oversizedByKind, kind, sz);
                inc(oversizedCountByKind, kind, 1);
              }
            } catch {
              // ignore
            }
          }
        } else if (tname === "edit_file") {
          if (
            status === "ERROR" ||
            errStr ||
            (content.toLowerCase().includes("target") && content.toLowerCase().includes("not found"))
          ) {
            editErrors += 1;
          }
        }
      }
    }

    if (fs.existsSync(stepsDir) && fs.statSync(stepsDir).isDirectory()) {
      for (const entry of fs.readdirSync(stepsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const outFile = path.join(stepsDir, entry.name, "output.txt");
        try {
          const sz = fs.statSync(outFile).size;
          if (sz > 10_240) {
            oversizedStepFiles += 1;
            oversizedStepBytes += sz;
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    sessionsCount: transcriptEntries.length,
    sessionsLabels: transcriptEntries.map((e) => {
      const cid = path.basename(path.dirname(path.dirname(path.dirname(e.path)))).slice(0, 8);
      return `${cid}(${e.surface})`;
    }),
    totalTurns,
    toolTurns,
    zeroToolTurns,
    singleToolTurns,
    singleToolKinds,
    singleCmdKinds,
    uncachedIn,
    cacheRead,
    outTok,
    singleUncachedIn,
    singleCacheRead,
    zeroToolCacheRead,
    turnCacheReads,
    checkpoints,
    readTotal,
    readSmall,
    highCtxImageReads,
    readPerFile,
    cmdTotal,
    cmdNonzero,
    justGateTotal,
    justGateFail,
    grepCmds,
    cbmCalls,
    manageStatusPolls,
    manageStatusStandaloneTurns,
    scheduleStandaloneTurns,
    mcpIndexStatusPolls,
    editTotal,
    editErrors,
    defineSubagentCalls,
    subagentBuiltinCalls,
    subagentCustomCalls,
    oversizedStepFiles,
    oversizedStepBytes,
    oversizedByKind,
    oversizedCountByKind,
  };
}

export function formatReport(r) {
  const fmt = (n) => Math.round(n).toLocaleString("en-US");
  const lines = [];
  lines.push(`# AGY Token Audit (${r.sessionsCount} sessions, ${r.totalTurns} LLM turns)`);
  lines.push(`- Sessions scanned: ${r.sessionsLabels.join(", ")}`);
  const totalInput = r.uncachedIn + r.cacheRead;
  const cacheHitPct = totalInput > 0 ? ((100 * r.cacheRead) / totalInput).toFixed(1) : "0.0";
  const billableEq = Math.round(r.uncachedIn + r.cacheRead * 0.1 + r.outTok * 5);
  lines.push(
    `- Tokens: uncached_in=${fmt(r.uncachedIn)} | cache_read=${fmt(r.cacheRead)} (${cacheHitPct}% cache hit) | ` +
      `output=${fmt(r.outTok)} | est. billable_eq(1:0.1:5)=${fmt(billableEq)}`,
  );

  if (r.totalTurns > 0) {
    const avgCr = r.cacheRead / r.totalTurns;
    const peakCr = r.turnCacheReads.reduce((m, v) => (v > m ? v : m), 0);
    const zeroPct = ((100 * r.zeroToolTurns) / r.totalTurns).toFixed(1);
    lines.push(
      `- Context pressure: avg cache_read/turn=${fmt(avgCr)}, peak=${fmt(peakCr)}, checkpoints=${r.checkpoints} | ` +
        `zero-tool turns=${r.zeroToolTurns}/${r.totalTurns} (${zeroPct}%, cache_read=${fmt(r.zeroToolCacheRead)})`,
    );
    if (r.sessionsCount === 1 && r.turnCacheReads.length >= 8) {
      const q = Math.floor(r.turnCacheReads.length / 4);
      const qs = [
        ["Q1", r.turnCacheReads.slice(0, q)],
        ["Q2", r.turnCacheReads.slice(q, 2 * q)],
        ["Q3", r.turnCacheReads.slice(2 * q, 3 * q)],
        ["Q4", r.turnCacheReads.slice(3 * q)],
      ].map(([label, chunk]) => {
        const sum = chunk.reduce((a, b) => a + b, 0);
        return `${label}=${fmt(sum / Math.max(1, chunk.length))}`;
      });
      lines.push(`  - Cache-read quartiles: ${qs.join(", ")}`);
    }
  }

  const pctSingle = r.toolTurns ? ((100 * r.singleToolTurns) / r.toolTurns).toFixed(1) : "0.0";
  lines.push(
    `- Single-tool turns: ${r.singleToolTurns}/${r.toolTurns} (${pctSingle}%) | ` +
      `uncached=${fmt(r.singleUncachedIn)}, cache_read=${fmt(r.singleCacheRead)}`,
  );
  if (r.singleToolKinds.size > 0) {
    lines.push(
      `  - Top single-tool tools: ${topEntries(r.singleToolKinds, 6).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
  }
  if (r.singleCmdKinds.size > 0) {
    lines.push(
      `  - Top single-tool commands: ${topEntries(r.singleCmdKinds, 6).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
  }

  lines.push(
    `- read_file: total=${r.readTotal}, small(<=150L)=${r.readSmall}, high_ctx(>150K)_images=${r.highCtxImageReads}`,
  );
  if (r.readPerFile.size > 0) {
    lines.push(
      `  - Hottest repeated files: ${topEntries(r.readPerFile, 5).map(([k, v]) => `${k}:${v}x`).join(", ")}`,
    );
  }

  const gateFailPct = r.justGateTotal ? ((100 * r.justGateFail) / r.justGateTotal).toFixed(1) : "0.0";
  lines.push(
    `- run_command: total=${r.cmdTotal}, nonzero=${r.cmdNonzero} | just gate: ${r.justGateFail}/${r.justGateTotal} failed (${gateFailPct}%)`,
  );
  lines.push(
    `- Polling signals: manage_task(status)=${r.manageStatusPolls} (standalone=${r.manageStatusStandaloneTurns}), ` +
      `standalone schedule=${r.scheduleStandaloneTurns}, mcp index_status=${r.mcpIndexStatusPolls}`,
  );

  const editErrPct = r.editTotal ? ((100 * r.editErrors) / r.editTotal).toFixed(1) : "0.0";
  lines.push(`- edit_file: total=${r.editTotal}, errors=${r.editErrors} (${editErrPct}%)`);

  const customSubTotal = [...r.subagentCustomCalls.values()].reduce((a, b) => a + b, 0);
  let subMsg =
    `- Subagents (R8 4x quota guard): builtin(1x)=${r.subagentBuiltinCalls}, ` +
    `custom(4x-risk)=${customSubTotal}, define_subagent=${r.defineSubagentCalls}`;
  if (r.subagentCustomCalls.size > 0) {
    subMsg += ` [${topEntries(r.subagentCustomCalls, 5).map(([k, v]) => `${k}=${v}`).join(", ")}]`;
  }
  lines.push(subMsg);
  lines.push(`- Code lookup: shell grep/rg=${r.grepCmds} vs codebase-memory-mcp=${r.cbmCalls}`);
  lines.push(
    `- Oversized step outputs (>10 KiB): ${r.oversizedStepFiles} files (${(r.oversizedStepBytes / 1024).toFixed(1)} KiB)`,
  );
  if (r.oversizedByKind.size > 0) {
    const ov = topEntries(r.oversizedByKind, 8)
      .map(([k, b]) => `${k}=${r.oversizedCountByKind.get(k) || 0} (${(b / 1024).toFixed(1)} KiB)`)
      .join(", ");
    lines.push(`  - By command kind: ${ov}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = { brainDir: null, surface: "all", sessions: 10, conversation: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--brain-dir" && i + 1 < argv.length) {
      opts.brainDir = argv[++i];
    } else if (a === "--surface" && i + 1 < argv.length) {
      opts.surface = argv[++i];
    } else if (a === "--sessions" && i + 1 < argv.length) {
      opts.sessions = Math.max(1, Number.parseInt(argv[++i], 10) || 10);
    } else if (a === "--conversation" && i + 1 < argv.length) {
      opts.conversation = argv[++i];
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const transcripts = findTranscripts(opts);
  if (transcripts.length === 0) {
    process.stderr.write("No Antigravity transcripts found.\n");
    process.exitCode = 1;
  } else {
    const report = auditTranscriptFiles(transcripts);
    process.stdout.write(`${formatReport(report)}\n`);
  }
}
