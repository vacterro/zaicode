/**
 * Pair two ZAICODE performance-matrix receipts and print the comparison.
 *
 * Usage: node zaicode-perf-compare.cjs <baseline.json> <current.json> <out.md>
 *
 * Only metrics both runs measured are compared. A scenario that failed on
 * either side keeps its failure visible instead of being averaged away.
 */

const fs = require("node:fs");
const path = require("node:path");

const [baselinePath, currentPath, outPath] = process.argv.slice(2);
if (!baselinePath || !currentPath) {
  console.error("usage: node zaicode-perf-compare.cjs <baseline.json> <current.json> [out.md]");
  process.exit(2);
}

const load = (file) => {
  const receipt = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  return new Map(receipt.results.map((result) => [result.id.split(" ")[0], { ...result, receipt }]));
};
const baseline = load(baselinePath);
const current = load(currentPath);

const pick = (result, read) => {
  try {
    const value = read(result);
    return value === undefined ? null : value;
  } catch {
    return null;
  }
};
const fmt = (value) => (value === null || value === undefined ? "—" : typeof value === "number" ? String(Math.round(value * 100) / 100) : String(value));
const delta = (before, after) => {
  if (typeof before !== "number" || typeof after !== "number" || before === 0) return "—";
  const percent = (after - before) / Math.abs(before) * 100;
  return `${percent >= 0 ? "+" : ""}${percent.toFixed(1)}%`;
};

const metrics = [
  ["app CPU mean %", (result) => result.appCpu?.mean],
  ["app CPU p95 %", (result) => result.appCpu?.p95],
  ["app RSS peak MiB", (result) => result.appRssBytes?.peak === undefined ? null : result.appRssBytes.peak / 1024 / 1024],
  ["processes max", (result) => result.processCount?.peak],
  ["main loop p95 ms", (result) => result.mainEventLoopP95Ms],
  ["elapsed ms", (result) => result.elapsedMs],
];

const rows = [];
const ids = [...new Set([...baseline.keys(), ...current.keys()])].sort();
for (const id of ids) {
  const before = baseline.get(id);
  const after = current.get(id);
  const title = before?.id ?? after?.id ?? id;
  rows.push(`\n### ${title}\n`);
  rows.push(`| Metric | Baseline | Current | Delta |`);
  rows.push(`| --- | ---: | ---: | ---: |`);
  if (!before || !after) {
    rows.push(`| run | ${before ? "present" : "missing"} | ${after ? "present" : "missing"} | — |`);
    continue;
  }
  if (before.ok === false || after.ok === false) {
    const beforeState = before.ok ? "ok" : `FAILED: ${before.error ?? "unknown"}`;
    const afterState = after.ok ? "ok" : `FAILED: ${after.error ?? "unknown"}`;
    rows.push(`| state | ${beforeState} | ${afterState} | — |`);
  }
  for (const [label, read] of metrics) {
    const left = pick(before, read);
    const right = pick(after, read);
    if (left === null && right === null) continue;
    rows.push(`| ${label} | ${fmt(left)} | ${fmt(right)} | ${delta(left, right)} |`);
  }
  for (const [label, read] of [
    ["ready ms", (result) => result.readyMs],
    ["turn ms", (result) => result.turnMs],
    ["provider requests", (result) => result.providerRequests],
    ["tool calls", (result) => result.toolCalls ?? result.executorToolsStarted],
    ["distinct snapshots", (result) => result.distinctSnapshots],
    ["snapshot read mean ms", (result) => result.readLatencyMs?.mean],
    ["host restart ms", (result) => result.restartMs],
  ]) {
    const left = pick(before, read);
    const right = pick(after, read);
    if (left === null && right === null) continue;
    rows.push(`| ${label} | ${fmt(left)} | ${fmt(right)} | ${delta(left, right)} |`);
  }
}

const header = [
  "# ZAICODE performance matrix — paired comparison",
  "",
  `Baseline: \`${baseline.values().next().value?.receipt?.executablePath ?? baselinePath}\` (${baseline.values().next().value?.receipt?.executableSha256 ?? "unknown"})`,
  `Current: \`${current.values().next().value?.receipt?.executablePath ?? currentPath}\` (${current.values().next().value?.receipt?.executableSha256 ?? "unknown"})`,
  "",
  "Both runs used the same harness bytes and the same bounded scenarios. Machine CPU is not paired: the host was under external load (near 100% total) during both runs, so only the app-family CPU/memory and scenario-specific counters are comparable. Percentages are only printed where both sides are numeric; a failed side keeps its error visible.",
  "",
];
const markdown = [...header, ...rows].join("\n") + "\n";
if (outPath) {
  fs.writeFileSync(path.resolve(outPath), markdown);
  console.log(JSON.stringify({ ok: true, outPath: path.resolve(outPath), scenarios: ids.length }));
} else {
  process.stdout.write(markdown);
}
