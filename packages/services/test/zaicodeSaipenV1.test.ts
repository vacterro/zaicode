import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decideSaipenV1,
  parseSaipenV1,
  readSaipenV1,
  resolveSaipen0Executable,
  SAIPEN_V1_SCHEMA,
  saipenV1Next,
  type SaipenV1Snapshot,
} from "../src/zaicode/zaicodeSaipenV1.js";

/**
 * The SAIPEN 0.0.1 snapshot reader (`saipen json`, schema saipen.v1).
 *
 * The dangerous direction is treating another goal's checkpoint as this
 * goal's next step, and guessing when the binary is missing or the document
 * is not saipen.v1. Both must answer `absent`/`no-goal` with the raw reason.
 */

const OPEN = {
  id: "g1",
  status: "open",
  auto: true,
  created: "2026-12-15T16:00:00Z",
  updated: "2026-12-15T16:00:00Z",
  objective: "\n## Port the parser\nkeep flags",
  constraints: [],
  acceptance: [],
  blocked: null,
  closed: null,
  closed_by: null,
  evidence: null,
};

function snapshotJson(goal: unknown = OPEN, checkpointGoal = "g1"): string {
  return JSON.stringify({
    schema: SAIPEN_V1_SCHEMA,
    version: "0.0.1",
    present: true,
    root: "C:\\p",
    goal,
    checkpoint: {
      goal: checkpointGoal,
      updated: "2026-12-15T16:30:00Z",
      head: "abc1234",
      next: "wire the lexer",
      done: [],
      notes: [],
    },
    memory: [{ id: "trap-1", title: "never write with set-content", kind: "trap", status: "fact", tags: ["windows"], updated: "2026-12-15T16:00:00Z" }],
    tree: { fingerprint: null, error: null },
    checks_configured: ["cargo test"],
    checks_recent: [],
    evidence: { proof: ["cargo test PASS"], problems: [] },
    inbox: { pending: ["20261215-201500-saihandoff-xxiv"], taken: ["20261215-181758-x"] },
    tasks: [
      {
        id: "T1",
        title: "Parser",
        status: "todo",
        priority: 1,
        after: [],
        waiting_on: [],
        accept: ["fixtures 1-30 green"],
        progress: null,
        blocked: null,
        evidence: null,
        session: null,
        created: "2026-12-15T16:00:00Z",
        updated: "2026-12-15T16:00:00Z",
        closed: null,
        body: "the task's own words",
      },
      {
        id: "T2",
        title: "Wire the lexer",
        status: "done",
        priority: null,
        after: ["T1"],
        waiting_on: [],
        accept: [],
        progress: "shipped",
        blocked: null,
        evidence: "tests green",
        session: "sess-1",
        created: "2026-12-15T16:00:00Z",
        updated: "2026-12-15T16:10:00Z",
        closed: "2026-12-15T16:10:00Z",
        body: "",
      },
    ],
    task_order: ["T1"],
    field_from_the_future: 1,
  });
}

function mustParse(text: string): SaipenV1Snapshot {
  const result = parseSaipenV1(text);
  assert.equal(result.ok, true, "expected a valid saipen.v1 snapshot");
  return result.ok ? result.snapshot : (undefined as never);
}

test("1. an open autonomous goal is continuable with its own next step", () => {
  const decision = decideSaipenV1(mustParse(snapshotJson()));
  assert.deepEqual(decision, {
    kind: "continuable",
    goal: "g1",
    next: "wire the lexer",
    objective: "## Port the parser",
  });
});

test("2. another goal's checkpoint is never the next step", () => {
  const snapshot = mustParse(snapshotJson(OPEN, "g0"));
  assert.equal(saipenV1Next(snapshot), "");
  const decision = decideSaipenV1(snapshot);
  assert.equal(decision.kind, "continuable");
  assert.equal(decision.kind === "continuable" ? decision.next : "unexpected", "");
});

test("3. paused, waiting, done, no-goal and absent map to their own decisions", () => {
  assert.deepEqual(decideSaipenV1(mustParse(snapshotJson({ ...OPEN, auto: false }))), {
    kind: "paused",
    goal: "g1",
  });
  assert.deepEqual(
    decideSaipenV1(mustParse(snapshotJson({ ...OPEN, status: "blocked", blocked: "API key from the owner" }))),
    { kind: "waiting", goal: "g1", reason: "API key from the owner" },
  );
  assert.deepEqual(decideSaipenV1(mustParse(snapshotJson({ ...OPEN, status: "done" }))), {
    kind: "done",
    goal: "g1",
  });
  assert.deepEqual(decideSaipenV1(mustParse(snapshotJson(null))), { kind: "no-goal" });
  const absent = mustParse(JSON.stringify({ schema: SAIPEN_V1_SCHEMA, version: "0.0.1", present: false }));
  assert.deepEqual(decideSaipenV1(absent), { kind: "absent" });
});

test("4. an unknown status is not driven, and the default auto is true", () => {
  const unknown = decideSaipenV1(mustParse(snapshotJson({ ...OPEN, status: "something-new" })));
  assert.deepEqual(unknown, { kind: "paused", goal: "g1" });

  const noAutoField = { ...OPEN } as Record<string, unknown>;
  delete noAutoField.auto;
  const decision = decideSaipenV1(mustParse(snapshotJson(noAutoField)));
  assert.equal(decision.kind, "continuable");
});

test("5. other schemas and garbage are refused by name", () => {
  const v2 = parseSaipenV1(JSON.stringify({ schema: "saipen.v2", present: true }));
  assert.equal(v2.ok, false);
  assert.match(v2.ok ? "" : v2.reason, /saipen\.v2/);

  const version = parseSaipenV1("saipen 0.0.1");
  assert.equal(version.ok, false);
  assert.equal(parseSaipenV1("").ok, false);
  assert.equal(parseSaipenV1("[]").ok, false);
});

test("6. the snapshot keeps the inbox names and memory titles the UI reads", () => {
  const snapshot = mustParse(snapshotJson());
  assert.deepEqual(snapshot.inbox.pending, ["20261215-201500-saihandoff-xxiv"]);
  assert.deepEqual(snapshot.inbox.taken, ["20261215-181758-x"]);
  assert.equal(snapshot.memory[0]?.title, "never write with set-content");
  assert.deepEqual(snapshot.evidence.proof, ["cargo test PASS"]);
});

test("6b. tasks and task_order are read; done tasks stay listed, order is SAIPEN's", () => {
  const snapshot = mustParse(snapshotJson());
  assert.equal(snapshot.tasks.length, 2);
  assert.deepEqual(snapshot.taskOrder, ["T1"]);
  assert.equal(snapshot.tasks[0]?.id, "T1");
  assert.equal(snapshot.tasks[0]?.priority, 1);
  assert.deepEqual(snapshot.tasks[0]?.accept, ["fixtures 1-30 green"]);
  assert.equal(snapshot.tasks[1]?.status, "done");
  assert.equal(snapshot.tasks[1]?.priority, null);
  assert.equal(snapshot.tasks[1]?.evidence, "tests green");
  assert.deepEqual(snapshot.tasks[1]?.after, ["T1"]);
});

test("6c. a snapshot without tasks/task_order reads as none instead of failing", () => {
  const raw = JSON.parse(snapshotJson()) as Record<string, unknown>;
  delete raw.tasks;
  delete raw.task_order;
  const snapshot = mustParse(JSON.stringify(raw));
  assert.deepEqual(snapshot.tasks, []);
  assert.deepEqual(snapshot.taskOrder, []);
});

test("7. a missing binary is a plain project, not an error", async () => {
  const result = await readSaipenV1("C:\\projects\\plain", { exe: null });
  assert.equal(result.decision.kind, "absent");
  assert.match(result.reason ?? "", /not found/);
  assert.equal(result.snapshot, null);
});

test("8. a failing binary is absent with the reason", async () => {
  const result = await readSaipenV1("C:\\projects\\plain", {
    exe: "saipen.exe",
    run: async () => {
      throw new Error("exit 2");
    },
  });
  assert.equal(result.decision.kind, "absent");
  assert.match(result.reason ?? "", /saipen json failed: exit 2/);
});

test("9. read runs `json` in the project and decides from the answer", async () => {
  const calls: Array<{ exe: string; args: string[]; cwd: string }> = [];
  const result = await readSaipenV1("C:\\projects\\p", {
    exe: "C:\\Users\\u\\.saipen0\\bin\\saipen.exe",
    run: async (exe, args, cwd) => {
      calls.push({ exe, args, cwd });
      return snapshotJson();
    },
  });
  assert.deepEqual(calls, [
    { exe: "C:\\Users\\u\\.saipen0\\bin\\saipen.exe", args: ["json"], cwd: "C:\\projects\\p" },
  ]);
  assert.equal(result.decision.kind, "continuable");
  assert.equal(result.reason, null);
  assert.equal(result.snapshot?.goal?.id, "g1");
});

test("10. the 0.x executable is selected by its own path, never the 8.x saipen.cmd", () => {
  const exists = (paths: string[]) => (candidate: string) => paths.includes(candidate);
  const fromHome = resolveSaipen0Executable({
    platform: "win32",
    env: { SAIPEN0_HOME: "C:\\Users\\u\\.saipen0", PATH: "" },
    exists: exists(["C:\\Users\\u\\.saipen0\\bin\\saipen.exe"]),
  });
  assert.equal(fromHome, "C:\\Users\\u\\.saipen0\\bin\\saipen.exe");

  const onlyLegacy = resolveSaipen0Executable({
    platform: "win32",
    env: { HOME: "C:\\Users\\u", PATH: "C:\\ProgramData\\SAI\\SAIPEN\\bin" },
    exists: exists(["C:\\ProgramData\\SAI\\SAIPEN\\bin\\saipen.cmd"]),
  });
  assert.equal(onlyLegacy, null, "an 8.x saipen.cmd is not the 0.0.1 binary");
});

test("11. a binary that does not see the store this folder has is named, never read as a plain project", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zaicode-saipenv1-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonical = join(root, "canonical");
  mkdirSync(join(canonical, ".saipen"), { recursive: true });
  writeFileSync(join(canonical, ".saipen", "format"), "saipen-rebirth 1\n");
  const plain = join(root, "plain");
  mkdirSync(plain);
  // What the earlier 0.0.1 build (sha256 ae9ed871...) prints for a canonical store.
  const outdated = async () => JSON.stringify({ schema: SAIPEN_V1_SCHEMA, version: "0.0.1", present: false });

  const stale = await readSaipenV1(canonical, { exe: "C:\\old\\saipen.exe", run: outdated });
  assert.equal(stale.decision.kind, "absent");
  assert.equal(stale.snapshot, null);
  assert.match(stale.reason ?? "", /saipen\.exe does not see the 0\.x store in .*canonical: an outdated or incompatible build/);

  const nested = await readSaipenV1(join(canonical, "src"), { exe: "saipen.exe", run: outdated });
  assert.equal(nested.snapshot, null, "a folder below the store is governed by it too");

  const plainRead = await readSaipenV1(plain, { exe: "saipen.exe", run: outdated });
  assert.equal(plainRead.decision.kind, "absent");
  assert.equal(plainRead.reason, null, "present:false in a plain folder is just a plain project");
  assert.equal(plainRead.snapshot?.present, false);
});
