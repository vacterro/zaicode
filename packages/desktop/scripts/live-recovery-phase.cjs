// The "recovery" phase of verify-live-session-acceptance.cjs (T52 P1): a worker that works
// for more than two minutes, streaming text but proving nothing, and then dies, four times.
// The queue must change its strategy (the same session, the same session told the failures,
// a fresh worker in a new session), park the task instead of retrying it forever, keep
// unrelated work going, and take the task up again on the operator's Resume. What happened is
// read from the queue's own table, the stub model and the process table, never from the screen.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { openZaicodePage } = require("./director-operator-steps.cjs");
const { check, open, until } = require("./live-session-harness.cjs");
const { ENDED, addTask, addWorker, clickFree, jobsOf, rowButton, withQueue } = require("./live-task-phase.cjs");

/** Run time of each doomed run: longer than the two minutes the old rule took as progress. */
const RUN_MS = 130_000;
/** Four runs, the back-off between them (30 s, 1 min, 2 min), the park and the Resume. */
const RECOVERY_PHASE_MS = 30 * 60_000;
const CRASH = "ACC-CRASH";
const SIDE = "ACC-SIDE";
const ALLOW = "recovery-allowed.txt";

function recoveryScript(text, request) {
  const user = request.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)).join("\n");
  // Until the driver allows it, the doomed task streams for ever and proves nothing.
  if (user.includes(CRASH) && !fs.existsSync(path.join(request.project, ALLOW))) return { stream: 1_000_000 };
  return { say: "The task is done." };
}

const powershell = (command) =>
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true }).trim();

/** Every process now: id, parent, name, working set. */
function processTable() {
  const rows = JSON.parse(powershell(
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize | ConvertTo-Json -Compress",
  ));
  return rows.map((row) => ({ pid: row.ProcessId, parent: row.ParentProcessId, name: row.Name, ws: Number(row.WorkingSetSize) }));
}

/** The app's process tree: count and working set, and the processes in it. */
function appTree(rootPid) {
  const table = processTable();
  const inTree = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of table) if (!inTree.has(row.pid) && inTree.has(row.parent)) { inTree.add(row.pid); grew = true; }
  }
  const rows = table.filter((row) => inTree.has(row.pid));
  return { count: rows.length, mb: Math.round(rows.reduce((sum, row) => sum + row.ws, 0) / 1_048_576), rows };
}

/** The process that holds the client end of a stub request. */
function ownerOfClientPort(port) {
  const pid = Number(powershell(`(Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

const ledger = (job) => {
  try { return job?.recovery ? JSON.parse(job.recovery) : null; } catch { return null; }
};
const crashJob = (profile) => withQueue(profile, (db) =>
  db.prepare(
    `select job_id as id, status, attempt, run_id as runId, session_id as sessionId, error, started_at as startedAt,
       recovery_json as recovery from zaicode_jobs where instructions like ?`,
  ).get(`%${CRASH}%`));

async function recoveryPhase(ctx) {
  const { profile, project, model } = ctx;
  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  const mainPid = ctx.app.pid;
  await until("the queue's tables", () => {
    try { return withQueue(profile, (db) => db.prepare("select count(*) as n from zaicode_agents").get()); } catch { return false; }
  });
  addWorker(profile);
  await openZaicodePage(page);
  const before = appTree(mainPid);
  await addTask(page, `${CRASH} works for a long time and its worker dies`);

  const runs = [];
  for (let run = 1; run <= 4; run += 1) {
    // The row is claimed (status running) before the executor creates or resumes the
    // session; wait for its session id too so every run names the session it used.
    const job = await until(`run ${run} of the doomed task is running`, () => {
      const row = crashJob(profile);
      return row?.status === "running" && row.attempt === run && row.startedAt && row.sessionId && row;
    }, 6 * 60_000);
    const request = await until(`run ${run} reaches the model`, () =>
      model.agent().filter((item) => item.text.includes(CRASH) && !item.closed && item.at >= job.startedAt - 1_000).at(-1), 120_000);
    // The worker streams for more than two minutes: time and tokens, no verified progress.
    await until(`run ${run} has worked for more than two minutes`, () => Date.now() - job.startedAt >= RUN_MS, RUN_MS + 30_000);
    const live = model.agent().filter((item) => item.text.includes(CRASH) && !item.closed).at(-1) ?? request;
    const pid = ownerOfClientPort(live.port);
    const tree = appTree(mainPid);
    const victim = tree.rows.find((row) => row.pid === pid);
    if (!pid || pid === mainPid || !victim) {
      check(`T52 run ${run}: the worker that sent the request is a process of the app, not the app itself`, false, { pid, mainPid, port: live.port });
      return;
    }
    const strategy = ledger(job)?.strategy ?? "first";
    runs.push({ run, sessionId: job.sessionId, strategy, prompt: live.text, victim: victim.name, tree: { count: tree.count, mb: tree.mb } });
    // The worker dies: its whole process tree, by PID, as a crash would take it.
    execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const stopped = await until(`run ${run} is recorded as a worker stop`, () => {
      const row = crashJob(profile);
      return row && row.status !== "running" && row.attempt === run && row;
    }, 90_000);
    runs.at(-1).stopped = { status: stopped.status, error: stopped.error, stall: ledger(stopped)?.stall };
    if (run === 1) {
      // Unrelated work goes on while the doomed task waits for its next run.
      await addTask(page, `${SIDE} unrelated work`);
      const side = await until("the unrelated task ends", () => {
        const row = jobsOf(profile, SIDE).at(-1);
        return row && ENDED.includes(row.status) && row;
      }, 120_000);
      check("T52 an unrelated task completes while the doomed one waits", side.status === "completed", side);
    }
  }

  check("T52 each run worked for more than two minutes and every death was recorded as a worker stop",
    runs.length === 4 && runs.every((item) => /^(recoverable: )?worker_(crashed|exited)\b|^no_progress: /.test(item.stopped?.error ?? "")), runs.map((item) => item.stopped));
  check("T52 the strategy changes: resume, then the failure evidence, then a fresh worker",
    runs.map((item) => item.strategy).join(",") === "first,resume,evidence,fresh", runs.map((item) => item.strategy));
  check("T52 runs 2 and 3 continue the session of run 1; run 4 is a fresh worker in a new session",
    runs[1].sessionId === runs[0].sessionId && runs[2].sessionId === runs[0].sessionId && runs[3].sessionId && runs[3].sessionId !== runs[0].sessionId,
    runs.map((item) => item.sessionId));
  check("T52 run 3 is told what failed before it; run 2 only continues",
    runs[2].prompt.includes("Recorded failures") && !runs[1].prompt.includes("Recorded failures"));
  check("T52 the fresh worker is told not to trust earlier claims and to diagnose independently",
    runs[3].prompt.includes("Do not trust what earlier runs claimed") && runs[3].prompt.includes("Recorded failures"));

  // The queue absorbs the fourth stop on its next heartbeat and parks the task.
  const parked = await until("the doomed task is parked", () => {
    const row = crashJob(profile);
    return row?.error?.startsWith("no_progress: ") && row;
  }, 120_000).catch(() => crashJob(profile));
  const spent = ledger(parked);
  check("T52 after four runs without progress the task is parked, not retried",
    parked.status === "blocked" && parked.error?.startsWith("no_progress: ") && spent?.stall === 4 && spent?.parked,
    { status: parked.status, error: parked.error, stall: spent?.stall, parked: spent?.parked });
  const asked = model.agent().filter((item) => item.text.includes(CRASH)).length;
  await page.waitForTimeout(150_000);
  const askedAfter = model.agent().filter((item) => item.text.includes(CRASH)).length;
  check("T52 a parked task sends nothing more to the model", askedAfter === asked, { requestsAfterPark: askedAfter - asked });
  check("T52 the ledger keeps the failures with equal signatures",
    spent?.failures?.length === 4 && new Set(spent.failures.map((failure) => failure.signature)).size === 1, spent?.failures);

  // The operator fixes the cause and resumes: a new ladder, the failure history stays.
  fs.writeFileSync(path.join(project, ALLOW), "yes\n");
  await clickFree(rowButton(page, CRASH, "Resume"), `Resume of ${CRASH}`);
  const done = await until("the resumed task ends", () => {
    const row = crashJob(profile);
    return row && row.attempt === 5 && ENDED.includes(row.status) && row;
  }, 5 * 60_000);
  const resumedPrompt = model.agent().filter((item) => item.text.includes(CRASH)).at(-1)?.text ?? "";
  check("T52 Resume takes the parked task up again with its failure history and completes it",
    done.status === "completed" && ledger(done)?.failures?.length === 4 && ledger(done)?.stall === 0 &&
      resumedPrompt.includes("Earlier runs of this task stopped without verified progress"),
    { status: done.status, error: done.error, stall: ledger(done)?.stall });

  await page.waitForTimeout(10_000);
  const after = appTree(mainPid);
  check("T52 no worker process is left behind: the app's process tree is no larger than at the start",
    after.count <= Math.max(before.count, ...runs.map((item) => item.tree.count)), {
      before: { count: before.count, mb: before.mb },
      perRun: runs.map((item) => ({ run: item.run, victim: item.victim, ...item.tree })),
      after: { count: after.count, mb: after.mb },
    });
}

module.exports = { RECOVERY_PHASE_MS, recoveryPhase, recoveryScript };
