// The "swarm" phase of verify-live-session-acceptance.cjs (T52 P1): real
// independent delegation through the packaged product.
//
// A non-coordinator task must finish without helpers and without a delegation
// paragraph. A coordinator task asks for two helpers by writing JSON requests
// into the run's spool folder; the Host claims them as queued child jobs on
// their own sessions. The implementer child runs the failing regression, reads
// and repairs calc.js through its own tools, and sees the regression pass; the
// tester child appends its note to the same file. Both children edit one
// workspace file without losing each other's change: the workspace queue keeps
// one helper at a time, so the child run intervals do not overlap and the final
// file holds both lines. Everything is read from the queue's own tables, the
// filesystem and the stub model, never from the screen.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { check, open, until } = require("./live-session-harness.cjs");
const { clickFree, ENDED, withQueue } = require("./live-task-phase.cjs");const { STUB_MODEL_ID, STUB_PROVIDER_ID } = require("./verify-t427-audit-autopilot.cjs");
const { openZaicodePage } = require("./director-operator-steps.cjs");

const SWARM_PHASE_MS = 8 * 60_000;
const BROKEN_CALC = "export function add(a, b) {\n  return a - b;\n}\n";
const FIXED_CALC = "export function add(a, b) {\n  return a + b;\n}\n";
const TEST_CALC = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { add } from "./calc.js";',
  'test("add sums", () => { assert.equal(add(2, 3), 5); });',
  "",
].join("\n");

const state = {
  simpleHasDelegation: null,
  coordinatorHasDelegation: false,
  helperChildParagraph: {},
  helperHasDelegation: {},
  sawFailingTest: false,
  sawPassingTest: false,
};

const contentText = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : (part?.text ?? part?.content ?? ""))).join("\n")
      : "";

const messagesText = (messages) => (messages ?? []).map((message) => contentText(message?.content)).join("\n");
const toolTexts = (messages) =>
  (messages ?? []).filter((message) => message?.role === "tool").map((message) => contentText(message?.content));

function noteTestOutcome(text) {
  if (/(?:^|\n)not ok \d|# fail [1-9]/u.test(text)) state.sawFailingTest = true;
  if (/# pass [1-9]/u.test(text) && /# fail 0\b/u.test(text)) state.sawPassingTest = true;
}

function swarmScript(text, request) {
  const messages = request.messages ?? [];
  const all = messagesText(messages);
  const tools = toolTexts(messages);
  const count = tools.length;
  noteTestOutcome(tools.at(-1) ?? "");
  const shared = path.join(request.project, "shared.txt");
  const existingShared = () => (fs.existsSync(shared) ? fs.readFileSync(shared, "utf8") : "");

  if (all.includes("ACC-HELPER-1")) {
    state.helperChildParagraph["1"] = all.includes("## You are a helper (ZAICODE delegation)");
    state.helperHasDelegation["1"] = all.includes("## Delegation (ZAICODE)");
    if (count === 0) return { tool: "Read", input: { file_path: path.join(request.project, "calc.js") } };
    if (count === 1) return { tool: "Bash", input: { command: "node --test --test-reporter=tap calc.test.mjs" } };
    if (count === 2) return { tool: "Write", input: { file_path: path.join(request.project, "calc.js"), content: FIXED_CALC } };
    if (count === 3) return { tool: "Bash", input: { command: "node --test --test-reporter=tap calc.test.mjs" } };
    if (count === 4) return { tool: "Read", input: { file_path: shared } };
    if (count === 5) return { tool: "Write", input: { file_path: shared, content: existingShared() + "FROM-IMPL\n" } };
    return { say: "Fixed add() and appended FROM-IMPL." };
  }

  if (all.includes("ACC-HELPER-2")) {
    state.helperChildParagraph["2"] = all.includes("## You are a helper (ZAICODE delegation)");
    state.helperHasDelegation["2"] = all.includes("## Delegation (ZAICODE)");
    if (count === 0) return { tool: "Bash", input: { command: "node --test --test-reporter=tap calc.test.mjs" } };
    if (count === 1) return { tool: "Read", input: { file_path: shared } };
    if (count === 2) return { tool: "Write", input: { file_path: shared, content: existingShared() + "FROM-TESTER\n" } };
    return { say: "Verified the regression and appended FROM-TESTER." };
  }

  if (all.includes("ACC-SWARM-COORD")) {
    state.coordinatorHasDelegation = all.includes("## Delegation (ZAICODE)");
    const spool = /write a JSON file \(name ending in \.json\) into ([^\r\n]+)/u.exec(all)?.[1]?.trim();
    if (count === 0 && spool) {
      return {
        tool: "Write",
        input: {
          file_path: path.join(spool, "a-implementer.json"),
          content: JSON.stringify({
            role: "implementer",
            title: "ACC-HELPER-1 fix add",
            instructions: "ACC-HELPER-1 fix add() in calc.js, run the regression and append FROM-IMPL to shared.txt.",
          }),
        },
      };
    }
    if (count === 1 && spool) {
      return {
        tool: "Write",
        input: {
          file_path: path.join(spool, "b-tester.json"),
          content: JSON.stringify({
            role: "tester",
            title: "ACC-HELPER-2 verify add",
            instructions: "ACC-HELPER-2 verify the regression and append FROM-TESTER to shared.txt.",
          }),
        },
      };
    }
    // Stay running while the spool's 1.5 s scan claims both requests as child jobs.
    if (count === 2) return { tool: "Bash", input: { command: "node -e \"setTimeout(() => {}, 6000)\"" } };
    return { say: "Asked two helpers for this task." };
  }

  if (all.includes("ACC-SIMPLE")) {
    state.simpleHasDelegation = all.includes("## Delegation (ZAICODE)");
    if (count === 0) {
      return { tool: "Write", input: { file_path: path.join(request.project, "simple.txt"), content: "simple fix done\n" } };
    }
    return { say: "The simple fix is done." };
  }

  return { say: "fixture answer" };
}

function seedSwarmAgents(profile) {
  withQueue(profile, (db) => {
    const now = Date.now();
    const insert = db.prepare(
      `insert into zaicode_agents (agent_id, name, role, instructions, enabled, model_selection, provider_ref,
         model_ref, tool_policy_json, backend, created_at, updated_at) values (?,?,?,?,1,?,?,?,?,?,?,?)`,
    );
    const rows = [
      ["zaicode-agent:swarm-simple", "Swarm Simple", "implementer"],
      ["zaicode-agent:swarm-coordinator", "Swarm Coordinator", "coordinator"],
      ["zaicode-agent:swarm-implementer", "Swarm Implementer", "implementer"],
      ["zaicode-agent:swarm-tester", "Swarm Tester", "tester"],
    ];
    rows.forEach(([id, name, role], index) => {
      insert.run(
        id, name, role, "Do the task as written.",
        JSON.stringify({ providerId: STUB_PROVIDER_ID, modelId: STUB_MODEL_ID }), STUB_PROVIDER_ID, STUB_MODEL_ID,
        JSON.stringify({ permissionMode: "yolo" }), "direct", now + index, now + index,
      );
    });
  });
}

const jobsFor = (profile, word) =>
  withQueue(profile, (db) =>
    db.prepare(
      `select job_id as id, status, attempt, agent_id as agentId, parent_job_id as parentId,
         session_id as sessionId, started_at as startedAt, finished_at as finishedAt, error, instructions
       from zaicode_jobs where instructions like ? order by created_at`,
    ).all(`%${word}%`),
  );

async function addTaskFor(page, agentName, text) {
  await clickFree(page.getByRole("button", { name: "New task", exact: true }), "New task");
  const textarea = page.locator('textarea[placeholder^="What should be done?"]');
  await textarea.waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: agentName, exact: true }).first().click();
  await textarea.fill(text);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
}

async function swarmPhase(ctx) {
  const { profile, project } = ctx;
  fs.writeFileSync(path.join(project, "calc.js"), BROKEN_CALC, "utf8");
  fs.writeFileSync(path.join(project, "calc.test.mjs"), TEST_CALC, "utf8");
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  await until("the queue's tables", () => {
    try { return withQueue(profile, (db) => db.prepare("select count(*) as n from zaicode_agents").get()); } catch { return false; }
  });
  seedSwarmAgents(profile);
  await openZaicodePage(page);

  await addTaskFor(page, "Swarm Simple", "ACC-SIMPLE tidy the note");
  const simple = await until("the simple task completes", () => {
    const rows = jobsFor(profile, "ACC-SIMPLE");
    return rows.length === 1 && rows[0].status === "completed" && rows[0];
  }, 180_000);
  const simpleChildren = jobsFor(profile, "ACC-HELPER").filter((child) => child.parentId === simple.id);
  check(
    "T52 simple fix: a non-coordinator task completes without helpers or a delegation paragraph",
    simple.attempt === 1 && state.simpleHasDelegation === false && simpleChildren.length === 0 &&
      fs.readFileSync(path.join(project, "simple.txt"), "utf8") === "simple fix done\n",
    { attempt: simple.attempt, delegationParagraph: state.simpleHasDelegation, children: simpleChildren.length },
  );

  await addTaskFor(page, "Swarm Coordinator", "ACC-SWARM-COORD split the fix between helpers");
  const parent = await until("the complex task completes", () => {
    const rows = jobsFor(profile, "ACC-SWARM-COORD");
    return rows.length === 1 && ENDED.includes(rows[0].status) && rows[0];
  }, 180_000);
  check(
    "T52 complex task: the coordinator hands parts to helper agents",
    parent.status === "completed" && parent.attempt === 1 && state.coordinatorHasDelegation,
    { status: parent.status, error: parent.error, delegationParagraph: state.coordinatorHasDelegation },
  );

  const children = await until("both helper jobs end", () => {
    const rows = jobsFor(profile, "ACC-HELPER");
    return rows.length === 2 && rows.every((row) => ENDED.includes(row.status)) ? rows : null;
  }, 180_000);
  const impl = children.find((row) => row.instructions.includes("ACC-HELPER-1"));
  const tester = children.find((row) => row.instructions.includes("ACC-HELPER-2"));
  const agentRole = (agentId) =>
    withQueue(profile, (db) => db.prepare("select role from zaicode_agents where agent_id = ?").get(agentId)?.role);
  check(
    "T52 two independent helpers run as their own sessions of the parent job",
    Boolean(impl && tester) &&
      children.every((child) => child.status === "completed" && child.attempt === 1 && child.parentId === parent.id) &&
      impl.sessionId && tester.sessionId &&
      new Set([parent.sessionId, impl.sessionId, tester.sessionId]).size === 3 &&
      agentRole(impl.agentId) === "implementer" && agentRole(tester.agentId) === "tester" &&
      state.helperChildParagraph["1"] === true && state.helperChildParagraph["2"] === true &&
      state.helperHasDelegation["1"] === false && state.helperHasDelegation["2"] === false,
    {
      parent: { id: parent.id, session: parent.sessionId },
      helpers: children.map((child) => ({ id: child.id, agent: child.agentId, session: child.sessionId, status: child.status })),
    },
  );

  const serialized =
    Boolean(impl?.startedAt && impl?.finishedAt && tester?.startedAt && tester?.finishedAt) &&
    (impl.finishedAt <= tester.startedAt || tester.finishedAt <= impl.startedAt);
  const shared = fs.existsSync(path.join(project, "shared.txt"))
    ? fs.readFileSync(path.join(project, "shared.txt"), "utf8")
    : "";
  check(
    "T52 dependency and concurrent-edit conflict: one helper at a time, both edits survive",
    serialized && shared.includes("FROM-IMPL") && shared.includes("FROM-TESTER"),
    {
      impl: impl && { start: impl.startedAt, end: impl.finishedAt },
      tester: tester && { start: tester.startedAt, end: tester.finishedAt },
      shared,
    },
  );

  let testExit = 1;
  try {
    execFileSync(process.execPath, ["--test", "calc.test.mjs"], { cwd: project, stdio: "ignore", windowsHide: true });
    testExit = 0;
  } catch (error) {
    testExit = Number(error?.status ?? 1);
  }
  const calc = fs.readFileSync(path.join(project, "calc.js"), "utf8");
  check(
    "T52 failed tests followed by a verified correction through the worker's own tools",
    state.sawFailingTest && state.sawPassingTest && testExit === 0 && calc.includes("a + b"),
    { sawFailingTest: state.sawFailingTest, sawPassingTest: state.sawPassingTest, testExit, calc: calc.trim() },
  );
}

module.exports = { SWARM_PHASE_MS, swarmPhase, swarmScript };
