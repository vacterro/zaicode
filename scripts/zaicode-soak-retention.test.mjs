// Bounded soak-run retention (T-692): the plan and the deletion receipt.
//
// Run: node --test scripts/zaicode-soak-retention.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  activeRunNamesFromCommandLines,
  applySoakRetention,
  planSoakRetention,
  retainSoakRuns,
  scanSoakRuns,
} from "./zaicode-soak-retention.mjs";

const NEWEST = "2026-12-03T10-00-00-000Z";
const MIDDLE = "2026-12-02T10-00-00-000Z";
const OLDEST = "2026-12-01T10-00-00-000Z";

function run(name, complete = true, sizeBytes = 100) {
  return { name, complete, sizeBytes };
}

test("R1: the newest finished run is kept and older finished runs are pruned", () => {
  const plan = planSoakRetention({ runs: [run(OLDEST), run(MIDDLE), run(NEWEST)] });
  assert.deepEqual(plan.keep.map((entry) => entry.name), [NEWEST]);
  assert.deepEqual(plan.keep.map((entry) => entry.reason), ["newest"]);
  assert.deepEqual(plan.prune.map((entry) => entry.name), [MIDDLE, OLDEST]);
});

test("R2: keepNewest retains more than one run when asked", () => {
  const plan = planSoakRetention({ runs: [run(OLDEST), run(MIDDLE), run(NEWEST)], keepNewest: 2 });
  assert.deepEqual(plan.keep.map((entry) => entry.name), [NEWEST, MIDDLE]);
  assert.deepEqual(plan.prune.map((entry) => entry.name), [OLDEST]);
});

test("R3: a run referenced by an active process is never pruned", () => {
  const plan = planSoakRetention({
    runs: [run(OLDEST), run(MIDDLE), run(NEWEST)],
    activeNames: [OLDEST],
  });
  assert.deepEqual(plan.keep.map((entry) => entry.name).sort(), [NEWEST, OLDEST].sort());
  assert.equal(plan.keep.find((entry) => entry.name === OLDEST).reason, "active-process");
  assert.deepEqual(plan.prune.map((entry) => entry.name), [MIDDLE]);
});

test("R4: an unfinished run without a verdict is live evidence, never pruned", () => {
  const plan = planSoakRetention({ runs: [run(OLDEST, false), run(MIDDLE), run(NEWEST)] });
  assert.equal(plan.keep.find((entry) => entry.name === OLDEST).reason, "unfinished");
  assert.deepEqual(plan.prune.map((entry) => entry.name), [MIDDLE]);
});

test("R5: manually named evidence directories are kept as not-a-soak-run", () => {
  const plan = planSoakRetention({ runs: [run("baseline-packaged"), run(NEWEST)] });
  assert.equal(plan.keep.find((entry) => entry.name === "baseline-packaged").reason, "not-a-soak-run");
  assert.deepEqual(plan.prune, []);
});

test("R6: active run names are read from the process command lines", () => {
  const names = activeRunNamesFromCommandLines([
    `"ZAICODE.exe" --user-data-dir=V:\\tmp\\soak\\${NEWEST}\\profile`,
    `powershell -Command Get-Process`,
    `node scripts/zaicode-soak.mjs --out .soak/${MIDDLE}`,
  ]);
  assert.deepEqual(names.sort(), [MIDDLE, NEWEST].sort());
});

async function makeSoakRoot(runs) {
  const root = await mkdtemp(path.join(os.tmpdir(), "soak-retention-"));
  for (const entry of runs) {
    const dir = path.join(root, entry.name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "timeline.jsonl"), "{\"sample\":1}\n");
    await writeFile(path.join(dir, "payload.bin"), "x".repeat(entry.bytes ?? 10));
    if (entry.complete !== false) {
      await writeFile(path.join(dir, "verdict.json"), "{\"verdict\":\"PASS\"}\n");
    }
  }
  return root;
}

test("R7: apply prunes the older finished run and writes a receipt with bytes and kept names", async () => {
  const root = await makeSoakRoot([
    { name: OLDEST, bytes: 40 },
    { name: NEWEST, bytes: 10 },
  ]);
  try {
    const outcome = await applySoakRetention(root, planSoakRetention({
      runs: await scanSoakRuns(root),
    }), { at: "2026-12-03T11-00-00-000Z" });
    assert.equal(outcome.pruned.length, 1);
    assert.equal(outcome.pruned[0].name, OLDEST);
    assert.ok(outcome.pruned[0].sizeBytes > 0);
    assert.equal(outcome.kept[0].name, NEWEST);
    assert.ok(outcome.receiptPath.endsWith("retention-2026-12-03T11-00-00-000Z.json"));
    const receipt = JSON.parse(await (await import("node:fs/promises")).readFile(outcome.receiptPath, "utf8"));
    assert.equal(receipt.schema, "zaicode-soak-retention/1");
    assert.equal(receipt.pruned[0].name, OLDEST);
    assert.ok(receipt.prunedBytes > 0);
    const remaining = await scanSoakRuns(root);
    assert.deepEqual(remaining.map((entry) => entry.name), [NEWEST]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R8: nothing is pruned and no receipt is written when only the newest run exists", async () => {
  const root = await makeSoakRoot([{ name: NEWEST }]);
  try {
    const outcome = await applySoakRetention(root, planSoakRetention({ runs: await scanSoakRuns(root) }));
    assert.equal(outcome.pruned.length, 0);
    assert.equal(outcome.receiptPath, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("R9: retainSoakRuns protects an active older run end to end", async () => {
  const root = await makeSoakRoot([
    { name: OLDEST },
    { name: MIDDLE },
    { name: NEWEST },
  ]);
  try {
    const outcome = await retainSoakRuns(root, {
      activeNames: [OLDEST],
      processLines: [],
    });
    assert.deepEqual(outcome.pruned.map((entry) => entry.name), [MIDDLE]);
    const remaining = (await scanSoakRuns(root)).map((entry) => entry.name).sort();
    assert.deepEqual(remaining, [NEWEST, OLDEST].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
