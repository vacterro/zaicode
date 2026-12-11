// ZAICODE bounded soak-run retention (T-692 / FFS T-157).
//
// `scripts/zaicode-soak.mjs` writes every run into its own `.soak/<ISO stamp>`
// directory. Nothing ever removed them, so the evidence directory grew without
// a bound: one long-horizon run per investigation is useful, months of finished
// runs are not. This module prunes finished older runs while it keeps the
// newest run, any run an active process still references, and every unfinished
// run -- a live run's timeline.jsonl is evidence, never garbage.
//
// The plan is pure and testable; only `applySoakRetention` touches the disk, and
// it writes a receipt naming what it kept (with the reason) and what it pruned
// (with its bytes) before the directories are gone.

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const SOAK_RETENTION_SCHEMA = "zaicode-soak-retention/1";

/** The harness's own run names: an ISO stamp with `:` and `.` replaced. */
const SOAK_RUN_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

export function isSoakRunName(name) {
  return typeof name === "string" && SOAK_RUN_NAME.test(name);
}

/**
 * Keep the newest run(s), every active-process run and every unfinished run.
 * Only stamp-shaped, finished, inactive, non-newest runs are pruned.
 *
 * `runs` entries: `{ name, complete, sizeBytes }`, where `complete` means the
 * run wrote its verdict (`verdict.json`). Legacy/manual directory names are
 * kept as `not-a-soak-run`: they are operator evidence, not harness output.
 */
export function planSoakRetention({ runs, activeNames = [], keepNewest = 1 } = {}) {
  const newestCount = Number.isFinite(keepNewest) && keepNewest > 0 ? Math.floor(keepNewest) : 1;
  const ordered = [...(runs ?? [])].filter((run) => isSoakRunName(run?.name))
    .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  // Legacy/manual directories never compete for the newest slot: their names
  // are arbitrary and would sort ahead of an ISO stamp.
  const newest = new Set(ordered.slice(0, newestCount).map((run) => run.name));
  const active = new Set(activeNames ?? []);
  const keep = [];
  const prune = [];
  // Stamp runs first, newest to oldest, so the receipt reads in recency order.
  for (const run of ordered) {
    const sizeBytes = Number(run.sizeBytes) || 0;
    if (active.has(run.name)) {
      keep.push({ name: run.name, reason: "active-process", sizeBytes });
    } else if (newest.has(run.name)) {
      keep.push({ name: run.name, reason: "newest", sizeBytes });
    } else if (!run.complete) {
      keep.push({ name: run.name, reason: "unfinished", sizeBytes });
    } else {
      prune.push({ name: run.name, sizeBytes });
    }
  }
  for (const run of runs ?? []) {
    if (isSoakRunName(run?.name)) continue;
    keep.push({ name: run.name, reason: "not-a-soak-run", sizeBytes: Number(run.sizeBytes) || 0 });
  }
  return { keep, prune };
}

/**
 * Which soak run names do the given process command lines reference?
 *
 * The harness passes the run directory as `--user-data-dir` and as the app's
 * profile path, so an active run is visible as its own directory name inside a
 * live process command line. Injecting the lines keeps this testable without
 * inspecting the machine.
 */
export function activeRunNamesFromCommandLines(lines) {
  const names = new Set();
  for (const line of lines ?? []) {
    for (const name of String(line).matchAll(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/g)) {
      names.add(name[1]);
    }
  }
  return [...names];
}

async function directoryBytes(target) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) {
      total += await directoryBytes(child);
    } else if (entry.isFile()) {
      try {
        total += (await stat(child)).size;
      } catch {
        // A file that vanished between listing and stat contributes nothing.
      }
    }
  }
  return total;
}

/** Inspect every directory under `root` that looks like a soak run. */
export async function scanSoakRuns(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSoakRunName(entry.name)) continue;
    const dir = path.join(root, entry.name);
    runs.push({
      name: entry.name,
      complete: existsSync(path.join(dir, "verdict.json")),
      sizeBytes: await directoryBytes(dir),
    });
  }
  return runs;
}

/**
 * Command lines of live processes, used only to protect active runs.
 *
 * Windows is the packaged target; elsewhere this returns an empty list and the
 * newest/unfinished protections still hold.
 */
export async function listProcessCommandLines() {
  if (process.platform !== "win32") return [];
  const { execFile } = await import("node:child_process");
  return await new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine"],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error ? [] : String(stdout ?? "").split(/\r?\n/).filter(Boolean));
      },
    );
  });
}

/**
 * Prune older finished runs and write the retention receipt.
 *
 * No receipt is written when nothing is pruned: an empty cleanup is not
 * evidence, and writing one would make every soak start dirty the tree.
 */
export async function applySoakRetention(root, plan, { at = new Date().toISOString() } = {}) {
  const pruned = [];
  for (const run of plan.prune ?? []) {
    const dir = path.join(root, run.name);
    const sizeBytes = (await directoryBytes(dir)) || run.sizeBytes || 0;
    await rm(dir, { recursive: true, force: true });
    pruned.push({ name: run.name, sizeBytes });
  }
  if (pruned.length === 0) {
    return { schema: SOAK_RETENTION_SCHEMA, at, kept: plan.keep ?? [], pruned: [], prunedBytes: 0, receiptPath: null };
  }
  const receipt = {
    schema: SOAK_RETENTION_SCHEMA,
    at,
    kept: plan.keep ?? [],
    pruned,
    prunedBytes: pruned.reduce((sum, run) => sum + (Number(run.sizeBytes) || 0), 0),
  };
  await mkdir(root, { recursive: true });
  const receiptPath = path.join(root, `retention-${at.replace(/[:.]/g, "-")}.json`);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return { ...receipt, receiptPath };
}

/** Full retention pass: scan, protect active runs, plan, apply. */
export async function retainSoakRuns(root, { keepNewest = 1, activeNames, processLines } = {}) {
  const runs = await scanSoakRuns(root);
  const lines = processLines ?? (await listProcessCommandLines());
  const active = activeNames ?? activeRunNamesFromCommandLines(lines);
  const plan = planSoakRetention({ runs, activeNames: active, keepNewest });
  return applySoakRetention(root, plan);
}

/** The newest recorded receipt, for readers that report the last cleanup. */
export async function readLatestRetentionReceipt(root) {
  let entries;
  try {
    entries = await readdir(root);
  } catch {
    return null;
  }
  const receipts = entries
    .filter((name) => name.startsWith("retention-") && name.endsWith(".json"))
    .sort()
    .reverse();
  if (receipts.length === 0) return null;
  try {
    return JSON.parse(await readFile(path.join(root, receipts[0]), "utf8"));
  } catch {
    return null;
  }
}
