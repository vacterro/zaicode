import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZaicodeAuditInteractionRecord } from "@zcode/shared";
import { createZaicodAuditInteractionJournal } from "../src/zaicode/zaicodeAuditInteractionJournal.js";

const NOW = "2026-10-25T00:00:00.000Z";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "zaicode-audit-interactions-"));
  return {
    root,
    file: join(root, "interactions.jsonl"),
    open: () => createZaicodAuditInteractionJournal({ rootDir: () => root }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function record(interactionId: string, over: Partial<ZaicodAuditInteractionRecord> = {}) {
  return {
    interactionId,
    jobId: "job-1",
    campaignId: "ap-1",
    waveId: "wave-core",
    classification: "ROUTINE_WORKFLOW_CONFIRMATION",
    decisionSource: "workflow_policy",
    resolution: "continued_without_human_answer",
    timestamp: NOW,
    nextTransition: "await the wave artifact; the scheduler decides the next wave",
    ...over,
  } as ZaicodeAuditInteractionRecord;
}

test("a resolution written by one process is visible to the next one", async () => {
  const { root, open, cleanup } = await workspace();
  try {
    const first = open();
    assert.equal(first.wasResolved("perm_1"), false);
    first.record(record("perm_1"));

    // A cold restart builds a fresh journal over the same root. The runtime
    // replays the interaction, and the new process has to know it was answered
    // or it would resolve it a second time.
    const second = open();
    assert.equal(second.wasResolved("perm_1"), true);
    assert.equal(second.wasResolved("perm_2"), false);
    assert.deepEqual(
      second.read().map((entry) => entry.interactionId),
      ["perm_1"],
    );
    void root;
  } finally {
    await cleanup();
  }
});

test("a stored record names the workflow policy as the decider, never a human", async () => {
  const { open, cleanup } = await workspace();
  try {
    const journal = open();
    journal.record(record("perm_1"));
    journal.record(record("perm_2", { classification: "RESOLVABLE_TECHNICAL_CHOICE" }));

    const entries = journal.read();
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.equal(entry.decisionSource, "workflow_policy");
      assert.equal(entry.resolution, "continued_without_human_answer");
      assert.equal(entry.campaignId, "ap-1");
      assert.equal(entry.jobId, "job-1");
      assert.equal(entry.waveId, "wave-core");
      assert.equal(entry.timestamp, NOW);
    }
  } finally {
    await cleanup();
  }
});

test("appending after a torn tail keeps both the old and the new entry", async () => {
  const { file, open, cleanup } = await workspace();
  try {
    // A process killed mid-append leaves a partial line with no terminator.
    await writeFile(file, '{"interactionId":"torn","jobId":"job-0', "utf8");

    const journal = open();
    journal.record(record("perm_1"));

    const text = await readFile(file, "utf8");
    assert.equal(text.endsWith("\n"), true, "the append terminates its own line");
    const lines = text.split("\n");
    assert.equal(
      lines.filter((line) => line.trim().length > 0).length,
      2,
      "the torn fragment stays on its own line instead of swallowing the new record",
    );
    assert.deepEqual(
      journal.read().map((entry) => entry.interactionId),
      ["perm_1"],
    );
    assert.equal(journal.wasResolved("torn"), false, "an unparseable fragment is not an entry");
  } finally {
    await cleanup();
  }
});

test("an unreadable line is skipped and the rest of the journal still reads", async () => {
  const { file, open, cleanup } = await workspace();
  try {
    const good = JSON.stringify(record("perm_1"));
    const wrongShape = JSON.stringify({ interactionId: "perm_2", jobId: "job-1" });
    await writeFile(file, `${good}\nnot json at all\n${wrongShape}\n`, "utf8");

    const journal = open();
    assert.deepEqual(
      journal.read().map((entry) => entry.interactionId),
      ["perm_1"],
    );
    assert.equal(journal.wasResolved("perm_1"), true);
    assert.equal(
      journal.wasResolved("perm_2"),
      false,
      "a record missing required fields is not treated as a resolution",
    );
  } finally {
    await cleanup();
  }
});
