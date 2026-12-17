import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { decideSaipenV1, parseSaipenV1 } from "@zcode/shared";
import type { SaipenV1ReadResult } from "@zcode/shared/node";
import {
  isHumanOnlyBlocker,
  isSaipenContinuationObjective,
  resetSaipenGoalVerdictMemory,
  saipenGoalVerdict,
} from "../src/runtime/methods/saipen-goal-verdict.js";
import { saipenProgressStamp } from "../src/runtime/methods/goal-stall-saipen.js";

// Every temp folder a test makes is removed when the file's tests end.
const scratchDirs: string[] = [];
function scratch(dir: string): string {
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const AT = "2026-12-17T00:00:00Z";

/** A folder a SAIPEN 0.x store governs. */
function governed(): string {
  const root = scratch(mkdtempSync(join(tmpdir(), "saipen-goal-")));
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "format"), "saipen-rebirth 1\n");
  return root;
}

interface TaskSpec {
  id: string;
  status: "todo" | "active" | "blocked" | "done";
  title?: string;
  blocked?: string | null;
  waitingOn?: string[];
}

/** SAIPEN's answer to `saipen json`, parsed and decided the way the real reader does. */
function snapshot(spec: {
  goal?: { id?: string; status: string; auto?: boolean; blocked?: string | null } | null;
  next?: string;
  done?: string[];
  head?: string;
  tasks?: TaskSpec[];
}): (root: string) => Promise<SaipenV1ReadResult> {
  const goalId = spec.goal?.id ?? "g1";
  const tasks = spec.tasks ?? [];
  const json = JSON.stringify({
    schema: "saipen.v1",
    version: "0.0.1",
    present: true,
    root: "C:\\p",
    goal: spec.goal
      ? {
          id: goalId,
          status: spec.goal.status,
          auto: spec.goal.auto ?? true,
          created: AT,
          updated: AT,
          objective: "\n## Ship the parser",
          constraints: [],
          acceptance: [],
          blocked: spec.goal.blocked ?? null,
          closed: null,
          closed_by: null,
          evidence: null,
        }
      : null,
    checkpoint: { goal: goalId, updated: AT, head: spec.head ?? "abc1234", next: spec.next ?? "wire the lexer", done: spec.done ?? [], notes: [] },
    memory: [],
    checks_configured: [],
    evidence: { proof: [], problems: [] },
    inbox: { pending: [], taken: [] },
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title ?? `work ${task.id}`,
      status: task.status,
      priority: 1,
      after: [],
      waiting_on: task.waitingOn ?? [],
      accept: [],
      progress: null,
      blocked: task.blocked ?? null,
      evidence: null,
      session: null,
      created: AT,
      updated: AT,
      closed: null,
      body: "",
    })),
    task_order: tasks.filter((task) => task.status !== "done").map((task) => task.id),
  });
  return async () => {
    const parsed = parseSaipenV1(json);
    assert.ok(parsed.ok, "the fixture is a saipen.v1 document");
    return { decision: decideSaipenV1(parsed.snapshot), reason: null, snapshot: parsed.snapshot };
  };
}

const unavailable = async (): Promise<SaipenV1ReadResult> => ({
  decision: { kind: "absent", reason: "saipen 0.0.1 binary not found" },
  reason: "saipen 0.0.1 binary not found",
  snapshot: null,
});

test("continuation objectives", async () => {
  for (const objective of ["cc", "cc all", "сс", "saipen continue", "ccc"]) {
    assert.equal(isSaipenContinuationObjective(objective), true, objective);
  }
  assert.equal(isSaipenContinuationObjective("fix the sidebar"), false);
});

test("a plain folder, and a retired 8.x .saipen/ alone, get no verdict: SAIPEN is never asked", async () => {
  let asked = 0;
  const read = async () => {
    asked += 1;
    return unavailable();
  };
  const plain = scratch(mkdtempSync(join(tmpdir(), "saipen-goal-plain-")));
  assert.equal(await saipenGoalVerdict({ workspaceRoot: plain, objective: "cc", read }), null);
  const legacy = scratch(mkdtempSync(join(tmpdir(), "saipen-goal-8x-")));
  mkdirSync(join(legacy, ".saipen"));
  writeFileSync(join(legacy, ".saipen", "BOARD.md"), "# Board\n## TODO\n- [ ] T-1 open work\n");
  writeFileSync(join(legacy, ".saipen", "STATE.md"), "---\nphase: BUILD\n---\n");
  assert.equal(await saipenGoalVerdict({ workspaceRoot: legacy, objective: "cc all", read }), null);
  assert.equal(asked, 0);
});

test("a non-continuation objective in a SAIPEN project goes to the model verifier", async () => {
  const root = governed();
  const verdict = await saipenGoalVerdict({
    workspaceRoot: root,
    objective: "fix the sidebar",
    read: snapshot({ goal: { status: "open" } }),
  });
  assert.equal(verdict, null);
});

test("SAIPEN that cannot answer is UNVERIFIED, never complete", async () => {
  const verdict = await saipenGoalVerdict({ workspaceRoot: governed(), objective: "cc", read: unavailable });
  assert.equal(verdict?.passed, false);
  assert.equal(verdict?.disposition, "invalid_or_unverified");
  assert.match(verdict?.reason ?? "", /binary not found/);
  assert.equal(verdict?.nextAction, undefined, "nothing to continue on");
});

test("a done SAIPEN goal completes the /goal", async () => {
  const verdict = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: { status: "done" }, tasks: [{ id: "T1", status: "done" }] }),
  });
  assert.equal(verdict?.passed, true);
  assert.equal(verdict?.disposition, "complete");
  assert.match(verdict?.reason ?? "", /goal g1 is done \(1 done/);
});

test("an open goal continues with SAIPEN's next step, and stops pushing when nothing moves", async () => {
  resetSaipenGoalVerdictMemory();
  const root = governed();
  const read = snapshot({ goal: { status: "open" }, next: "wire the lexer", tasks: [{ id: "T1", status: "active" }] });
  const first = await saipenGoalVerdict({ workspaceRoot: root, objective: "cc all", read });
  assert.equal(first?.passed, false);
  assert.equal(first?.disposition, "continue");
  assert.match(first?.nextAction ?? "", /^cc — continue SAIPEN goal g1: wire the lexer/);
  await saipenGoalVerdict({ workspaceRoot: root, objective: "cc all", read });
  const third = await saipenGoalVerdict({ workspaceRoot: root, objective: "cc all", read });
  assert.equal(third?.passed, false, "a stuck goal is never reported complete");
  assert.equal(third?.disposition, "blocked_external");
  assert.equal(third?.nextAction, undefined);
  // A new checkpoint step is progress: the push budget starts over.
  const moved = await saipenGoalVerdict({
    workspaceRoot: root,
    objective: "cc all",
    read: snapshot({ goal: { status: "open" }, next: "wire the parser", done: ["lexer"], tasks: [{ id: "T1", status: "active" }] }),
  });
  assert.equal(moved?.disposition, "continue");
});

test("a paused goal (auto off) waits for the operator", async () => {
  const verdict = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: { status: "open", auto: false } }),
  });
  assert.equal(verdict?.passed, false);
  assert.equal(verdict?.disposition, "blocked_human");
  assert.equal(verdict?.nextAction, undefined);
});

test("a blocked goal: a human-only reason waits, an engineering one is pushed back", async () => {
  resetSaipenGoalVerdictMemory();
  const human = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: { status: "blocked", blocked: "needs the npm token for the registry" } }),
  });
  assert.equal(human?.passed, false);
  assert.equal(human?.disposition, "blocked_human");
  const choice = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: { status: "blocked", blocked: "needs a decision: 4 wiki pages or none" } }),
  });
  assert.equal(choice?.disposition, "continue");
  assert.match(choice?.reason ?? "", /Decide yourself/);
});

test("without a goal the registered tasks are the work, and blocked ones are classified", async () => {
  resetSaipenGoalVerdictMemory();
  const open = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: null, tasks: [{ id: "T2", status: "todo", title: "Wire the lexer" }] }),
  });
  assert.equal(open?.disposition, "continue");
  assert.match(open?.nextAction ?? "", /^cc — continue SAIPEN: T2 Wire the lexer/);

  const humanOnly = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: null, tasks: [{ id: "T3", status: "blocked", blocked: "OPERATOR_REQUIRED: sign in to the live account" }, { id: "T1", status: "done" }] }),
  });
  assert.equal(humanOnly?.passed, false, "43 done and one human-blocked task is never complete");
  assert.equal(humanOnly?.disposition, "blocked_human");

  const clear = await saipenGoalVerdict({
    workspaceRoot: governed(),
    objective: "cc",
    read: snapshot({ goal: null, tasks: [{ id: "T1", status: "done" }] }),
  });
  assert.equal(clear?.passed, true, "a genuinely clear project completes (positive control)");
  assert.equal(clear?.disposition, "complete");
});

test("the progress stamp ignores clock time and moves with SAIPEN state", async () => {
  const root = governed();
  const a = await saipenProgressStamp(root, snapshot({ goal: { status: "open" }, tasks: [{ id: "T1", status: "todo" }] }));
  const same = await saipenProgressStamp(root, snapshot({ goal: { status: "open" }, tasks: [{ id: "T1", status: "todo" }] }));
  const moved = await saipenProgressStamp(root, snapshot({ goal: { status: "open" }, tasks: [{ id: "T1", status: "active" }] }));
  assert.equal(a, same);
  assert.notEqual(a, moved);
  const plain = scratch(mkdtempSync(join(tmpdir(), "saipen-stamp-plain-")));
  assert.equal(await saipenProgressStamp(plain, snapshot({ goal: null })), "-", "no store: nothing to read");
  // A governed folder whose store does not answer is unknown, never the same as no store.
  assert.equal(await saipenProgressStamp(root, unavailable), "?");
  assert.equal(
    await saipenProgressStamp(root, async () => {
      throw new Error("saipen json crashed");
    }),
    "?",
  );
});

test("a 'user decision' on content is the agent's to make; credentials are not", () => {
  assert.equal(isHumanOnlyBlocker("Wiki sisaldab ainult Home.md stubi; vaja kasutaja otsust: 4 lehte või tühi Wiki"), false);
  assert.equal(isHumanOnlyBlocker("needs the npm token for the registry"), true);
  assert.equal(isHumanOnlyBlocker("vaja kasutaja parooli"), true);
  assert.equal(isHumanOnlyBlocker("нужен пароль от сервера"), true);
  assert.equal(isHumanOnlyBlocker("missing README.ee.md"), false);
});

test("canonical SAIPEN operator-required blockers name a human dependency, not agent work", () => {
  // SAIPEN blockers carry these markers for work only an operator can lift;
  // pushing them back to the agent as an engineering choice made T-166 repeat
  // the same audit unbounded.
  for (const text of [
    "OPERATOR_REQUIRED",
    "OPERATOR_REQUIRED: signing in to the live account needs credentials",
    "blocker: OPERATOR_REQUIRED -- see the operator action",
    "WAIT_USER_DECISION",
    "VENDOR_ACCEPTANCE_BLOCKED",
    "EXTERNAL_PAID_RESOURCE: needs a real paid subscription exhausted by its vendor",
    "EXTERNAL_VENDOR_CLOCK: a real vendor roll is required",
  ]) {
    assert.equal(isHumanOnlyBlocker(text), true, text);
  }
  assert.equal(isHumanOnlyBlocker("ACTIVE_DEPENDENCY: T-263"), false);
  assert.equal(isHumanOnlyBlocker("SOURCE_UNRESOLVED on SRC-169"), false);
});

test("clean-machine installer acceptance needs an operator-provided environment", () => {
  // T-144 / SRC-110:R003: the product is built and self-verifies, but the only
  // unmet clause is acceptance on a genuinely clean Windows machine. That needs
  // a VM, Windows Sandbox or a dedicated profile from the operator; the agent
  // cannot honestly produce it on the developer's own profile.
  for (const text of [
    "FRESH_MACHINE_ACCEPTANCE_UNAVAILABLE: SRC-110:R003 -- prove ZAICODE-Setup-<version>.exe installs, launches and completes",
    "FRESH_MACHINE_ACCEPTANCE_UNAVAILABLE: need clean Windows VM with no Git, npm, pnpm or cloned repo",
    "OPERATOR_REQUIRED: first-time user can install, launch and complete a first task with no developer setup",
    "UNAVAILABLE_ENVIRONMENT: no clean Windows VM is available in this session",
    "blocker: fresh machine acceptance needs a dedicated profile handed over by the operator",
  ]) {
    assert.equal(isHumanOnlyBlocker(text), true, text);
  }
  assert.equal(isHumanOnlyBlocker("installer build is PASS on this machine"), false);
});
