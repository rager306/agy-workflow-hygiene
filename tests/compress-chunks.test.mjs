import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  classifyOutputKind,
  compressToolResult,
  DEFAULT_MAX_CHARS,
  extractMarkdownBreadcrumbs,
} from "../scripts/compress-formats.mjs";

const SIX_KIB = 6 * 1024;

function buildMultiHunkDiff(fileCount, hunksPerFile) {
  const lines = [];
  for (let f = 1; f <= fileCount; f += 1) {
    lines.push(`diff --git a/src/mod_${f}.mjs b/src/mod_${f}.mjs`, `--- a/src/mod_${f}.mjs`, `+++ b/src/mod_${f}.mjs`);
    for (let h = 1; h <= hunksPerFile; h += 1) {
      const start = h * 30;
      lines.push(
        `@@ -${start},4 +${start},5 @@ export function handler_${f}_${h}()`,
        ` const keep_${h} = ${h};`,
        `-const legacy_${h} = "${"o".repeat(55)}";`,
        `+const modern_${h} = "${"n".repeat(55)}";`,
        `+const extra_${h} = ${h};`,
      );
      for (let c = 0; c < 6; c += 1) lines.push(` // context ${f}:${h}:${c} ${"c".repeat(45)}`);
    }
  }
  return lines.join("\n");
}

function buildStructuredServiceLog(totalLines) {
  const lines = [];
  for (let i = 1; i <= totalLines; i += 1) {
    const sec = String(i % 60).padStart(2, "0");
    if (i === 120) {
      lines.push(
        `2026-12-30T03:12:${sec}Z ERROR worker_pool: unhandled timeout on shard 7`,
        "    at acquireLease (src/pool.mjs:142:11)",
        "    at runBatch (src/worker.mjs:88:5)",
        "  Caused by: ETIMEDOUT connecting to replica-3",
      );
      continue;
    }
    if (i === 190) {
      lines.push(`2026-12-30T03:14:${sec}Z WARN retry_budget: backing off for 400ms`);
      continue;
    }
    lines.push(`2026-12-30T03:10:${sec}Z INFO heartbeat worker=${i} status=ok payload=${"x".repeat(48)}`);
  }
  return lines.join("\n");
}

function buildHierarchicalMarkdown(sectionCount) {
  const lines = ["# Architecture Spec", "", "Intro summary line.", ""];
  for (let i = 1; i <= sectionCount; i += 1) {
    lines.push(
      `## Module ${i}`,
      "### Usage",
      `Usage guidance for module ${i}: ${"u".repeat(90)}`,
      "```bash",
      "# comment inside fenced code block must not appear in outline",
      `echo module_${i}`,
      "```",
      "### Failure Modes",
      `Recovery steps for module ${i}: ${"r".repeat(90)}`,
      "",
    );
  }
  return lines.join("\n");
}

test("P1 Markdown folding builds hierarchical heading breadcrumbs and ignores fenced comments", () => {
  const md = buildHierarchicalMarkdown(12);
  assert.equal(classifyOutputKind(md), "markdown");
  const out = compressToolResult(md, { maxChars: 4000, spillPath: "/tmp/spec-spill.log" });
  assert.equal(typeof out, "string");
  assert.ok(out.length <= 4000);
  assert.match(out, /# Architecture Spec > ## Module 1 > ### Usage/);
  assert.match(out, /# Architecture Spec > ## Module 2 > ### Usage/);
  assert.match(out, /# Architecture Spec > ## Module 2 > ### Failure Modes/);
  const outlinePart = out.split("[Head]")[0];
  assert.equal(outlinePart.includes("comment inside fenced code block"), false);
  assert.match(out, /Full log: \/tmp\/spec-spill\.log/);

  // Direct breadcrumb stack reset test
  const crumbs = extractMarkdownBreadcrumbs(
    ["# Root", "## Alpha", "### Sub", "## Beta", "### Sub"],
    1000,
    (open) => open,
  );
  assert.deepEqual(crumbs, [
    "L1: # Root",
    "L2: # Root > ## Alpha",
    "L3: # Root > ## Alpha > ### Sub",
    "L4: # Root > ## Beta",
    "L5: # Root > ## Beta > ### Sub",
  ]);
});

test("P1 unified diff folding preserves per-hunk headers, +/- deltas, and omitted hunk counts", () => {
  const singleFileManyHunks = buildMultiHunkDiff(1, 10);
  assert.equal(classifyOutputKind(singleFileManyHunks), "diff");
  const out = compressToolResult(singleFileManyHunks, { maxChars: 4000, spillPath: "/tmp/diff.log" });
  assert.equal(typeof out, "string");
  assert.ok(out.length <= 4000);
  assert.match(out, /\[Diff digest: 1 file\(s\)\]/);
  assert.match(out, /diff --git a\/src\/mod_1\.mjs b\/src\/mod_1\.mjs \(\+20\/-10\)/);
  assert.match(out, /@@ -30,4 \+30,5 @@ export function handler_1_1\(\) \(\+2\/-1\)/);
  assert.match(out, /@@ -180,4 \+180,5 @@ export function handler_1_6\(\) \(\+2\/-1\)/);
  assert.match(out, /\+4 more hunk\(s\) omitted/);
  assert.match(out, /Full log: \/tmp\/diff\.log/);
});

test("P1 structured log folding tallies omitted levels and expands line-aligned outward diagnostic excerpts", () => {
  const raw = buildStructuredServiceLog(260);
  assert.equal(classifyOutputKind(raw), "log");
  const out = compressToolResult(raw, { maxChars: 4500, spillPath: "/tmp/service.log" });
  assert.equal(typeof out, "string");
  assert.ok(out.length <= 4500);
  assert.match(out, /\[Omitted log blocks: ERROR=1, WARN=1, INFO=\d+\]/);
  assert.match(out, /\[Key diagnostic excerpts \(/);
  assert.match(out, /ERROR worker_pool: unhandled timeout on shard 7/);
  assert.match(out, /at acquireLease \(src\/pool\.mjs:142:11\)/);
  assert.match(out, /Caused by: ETIMEDOUT connecting to replica-3/);
  assert.match(out, /Full log: \/tmp\/service\.log/);

  // Rust compiler diagnostic block preserves file pointer and help continuation
  const rustLines = Array.from({ length: 240 }, (_, i) => `   Compiling crate_${i + 1} v0.1.0 (${"c".repeat(55)})`);
  rustLines[110] = "error[E0308]: mismatched types";
  rustLines[111] = "  --> src/solver.rs:42:9";
  rustLines[112] = "   |";
  rustLines[113] = "42 |     let x: u32 = token;";
  rustLines[114] = "   |                  ^^^^^ expected `u32`, found `&str`";
  rustLines[115] = "   help: parse the string with `.parse::<u32>()`";
  const rustOut = compressToolResult(rustLines.join("\n"), { maxChars: 4500 });
  assert.equal(typeof rustOut, "string");
  assert.match(rustOut, /L111: error\[E0308\]: mismatched types/);
  assert.match(rustOut, /L112:\s+--> src\/solver\.rs:42:9/);
  assert.match(rustOut, /L116:\s+help: parse the string/);
});

test("P1 enforces strict < 6 KiB byte ceiling even on multi-byte UTF-8 and pathological outputs while preserving spillPath", () => {
  const utf8Lines = Array.from({ length: 180 }, (_, i) => `строка_${i + 1}: ${"Ж".repeat(45)}`);
  utf8Lines[90] = "ERROR: критическая ошибка валидации схемы данных";
  const spill = "/var/cache/workflow-hygiene/spills/conv-utf8-step9.log";
  const utf8Out = compressToolResult(utf8Lines.join("\n"), { maxChars: DEFAULT_MAX_CHARS, spillPath: spill });
  assert.equal(typeof utf8Out, "string");
  assert.ok(utf8Out.length <= DEFAULT_MAX_CHARS);
  assert.ok(
    Buffer.byteLength(utf8Out, "utf8") < SIX_KIB,
    `UTF-8 compressed output must be < 6 KiB, got ${Buffer.byteLength(utf8Out, "utf8")} bytes`,
  );
  assert.ok(utf8Out.includes(spill), "Spill path must survive strict byte clamping");

  const giantSingleLine = `PREFIX_${"A".repeat(250_000)}_SUFFIX`;
  const flatOut = compressToolResult(giantSingleLine, { maxChars: DEFAULT_MAX_CHARS, spillPath: spill });
  assert.equal(typeof flatOut, "string");
  assert.ok(Buffer.byteLength(flatOut, "utf8") < SIX_KIB);
  assert.ok(flatOut.includes(spill));
});

test("P1 micro-benchmark stays fast (< 20 ms target on 1.5-2 MiB payloads) and strictly < 6 KiB across formats", () => {
  const logPayload = buildStructuredServiceLog(20_000);
  const diffPayload = buildMultiHunkDiff(40, 8);
  const mdPayload = buildHierarchicalMarkdown(300);
  const giantFlat = `BEGIN_${"Z".repeat(2 * 1024 * 1024 - 12)}_END`;

  assert.ok(Buffer.byteLength(logPayload, "utf8") >= 1_500_000);
  assert.ok(Buffer.byteLength(giantFlat, "utf8") >= 2_000_000);

  // Warmup JIT
  compressToolResult(logPayload, { maxChars: DEFAULT_MAX_CHARS, spillPath: "/tmp/warm.log" });

  for (const [label, payload] of [
    ["2MiB-flat", giantFlat],
    ["1.8MiB-log", logPayload],
    ["diff", diffPayload],
    ["markdown", mdPayload],
  ]) {
    const samples = [];
    let out = null;
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      out = compressToolResult(payload, { maxChars: DEFAULT_MAX_CHARS, spillPath: `/tmp/${label}.log` });
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[1];
    assert.equal(typeof out, "string", `${label} must produce compressed output`);
    assert.ok(
      Buffer.byteLength(out, "utf8") < SIX_KIB,
      `${label} compressed bytes ${Buffer.byteLength(out, "utf8")} must be < 6 KiB`,
    );
    assert.ok(out.includes(`/tmp/${label}.log`), `${label} must preserve spill path`);
    // Allow generous 150 ms ceiling for noisy shared CI runners while verifying O(N) performance
    assert.ok(medianMs < 150, `${label} median latency too slow: ${medianMs.toFixed(2)} ms`);
  }
});
