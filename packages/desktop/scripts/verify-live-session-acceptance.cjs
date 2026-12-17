// Live acceptance of the packaged app on throw-away profiles (T18, T29, T31, T34, T37, T38, T42).
//
//   node packages/desktop/scripts/verify-live-session-acceptance.cjs <ZAICODE.exe> <phase> [--receipt FILE]
//
// Phases, each on its own profile and stub model, so they may run side by side:
//   saipen    a SAIPEN project: brief once, Stop continues once, CONTINUE, CLEAR, app
//             restart, the composer's SAIPEN switch, revoke and grant of the hooks
//   hooks     an ordinary project hook: never runs untrusted, runs after a grant,
//             stops after a revoke; a plain project shows and sends nothing of SAIPEN
//   timeline  reading position while a reply streams and while older rows load
//   goal      a goal cut by a crash of the app is taken up by `cc` with SAIPEN off
//   restart   with Auto-retry on, a goal cut by an exit or by a crash goes on by itself
//   director  the Director's model survives leaving its page, an app restart, and a
//             stored reasoning level
//   task      a worker's tasks: done, refused and retried, stopped, started by hand
//
// What the model was sent is read at the stub, not guessed from the screen.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const receiptAt = argv.indexOf("--receipt");
const receiptPath = receiptAt >= 0 ? path.resolve(argv[receiptAt + 1]) : null;
const [executableArg, phase] = argv.filter(
  (arg, i) => !arg.startsWith("--") && (receiptAt < 0 || i !== receiptAt + 1),
);
const executable = path.resolve(executableArg ?? "");
// The shared launcher reads its executable from the first positional at load.
process.argv = [process.argv[0], process.argv[1], executable];

const { STUB_MODEL_ID, STUB_PROVIDER_ID, shutdown, writeStubProviderConfig } =
  require("./verify-t427-audit-autopilot.cjs");
const { submitTurn } = require("./verify-director-actual-executor-e2e.cjs");
const { openDirectorModelField, openZaicodePage } = require("./director-operator-steps.cjs");
const { taskPhase, taskScript } = require("./live-task-phase.cjs");
const {
  check,
  checks,
  clearChat,
  count,
  crash,
  installSaipen,
  makeProfile,
  newSession,
  open,
  openLastSession,
  power,
  startModel,
  stopButton,
  trustCli,
  turn,
  typeAndSend,
  until,
} = require("./live-session-harness.cjs");

const BRIEF = "# SAIPEN 0.0.1 | project ";
const CC = "SAIPEN cc: resume the goal ";
const STOP_HOOK = " is still open: ";
async function saipenPhase(ctx) {
  const { profile, project, model } = ctx;
  const saipen = installSaipen(project);
  saipen("init", "--claude");
  saipen("goal", "set", "Live acceptance fixture goal");
  saipen("task", "add", "first fixture task");
  fs.mkdirSync(path.join(project, "audit", "ingest"), { recursive: true });
  fs.writeFileSync(path.join(project, "audit", "ingest", "20261217-000000-fixture-letter.md"), "# Fixture letter\n\nNothing to do.\n");
  const state = JSON.parse(saipen("json"));
  const goal = state.goal.id;
  check("T18 layout canonical, one letter waits", state.layout === "canonical" && state.inbox.pending.length === 1, { layout: state.layout, pending: state.inbox.pending.length });

  ctx.app = await open(profile, project);
  let { page } = ctx.app;
  const first = await turn(page, model, () => submitTurn(page, "ACC-ONE hello"), "first turn");
  const last = first.at(-1).text;
  check("T18/T29 brief reaches the model exactly once", count(last, BRIEF) === 1, { briefs: count(last, BRIEF) });
  check("T18 Stop continues the open goal exactly once", first.length === 2 && count(last, STOP_HOOK) === 1, { requests: first.length, stopBlocks: count(last, STOP_HOOK) });
  check("T29 no trust prompt for SAIPEN's own hooks", (await page.getByTestId("v4-workspace-hook-pending-banner").count()) === 0);

  await page.locator("[data-zaicode-saipen-tasks]").first().click();
  const panel = await until("the SAIPEN panel", async () => {
    const text = await page.locator("[data-zaicode-saipen-objective]").first().locator("xpath=ancestor::*[@role='dialog' or @data-radix-popper-content-wrapper][1]").innerText().catch(() => "");
    return text.length > 0 && text;
  }, 20_000);
  check("T18 the panel shows the goal, the task and the waiting letter", /Live acceptance fixture goal/.test(panel) && /first fixture task/.test(panel) && /Inbox: 1 handoff/.test(panel), panel.slice(0, 300));
  await page.keyboard.press("Escape");

  const resume = page.locator("[data-zaicode-saipen-continue]").first();
  const cc = (await turn(page, model, () => resume.click(), "CONTINUE")).at(-1).text;
  check("T18 CONTINUE resumes this goal", cc.includes(CC + goal), { cc: count(cc, CC) });

  await clearChat(page);
  const cleared = (await turn(page, model, () => resume.click(), "CONTINUE after CLEAR")).at(-1).text;
  // The empty chat is read from the request itself: the first turn must be gone from it.
  check("T18 cc after CLEAR resumes the same goal", cleared.includes(CC + goal) && count(cleared, BRIEF) === 1 && !cleared.includes("ACC-ONE"), { cc: count(cleared, CC), briefs: count(cleared, BRIEF), firstTurnKept: cleared.includes("ACC-ONE") });

  await shutdown(ctx.app);
  ctx.app = await open(profile, project);
  page = ctx.app.page;
  await openLastSession(page);
  const restarted = (await turn(page, model, () => page.locator("[data-zaicode-saipen-continue]").first().click(), "CONTINUE after a restart")).at(-1).text;
  check("T18 cc after an app restart resumes the same goal", restarted.includes(CC + goal) && count(restarted, BRIEF) === 1, { cc: count(restarted, CC), briefs: count(restarted, BRIEF) });

  // T44: a compaction replaces the history that carried the brief; the next request
  // carries the summary (proof it ran) and the brief again, exactly once.
  const before = model.requests.length;
  await typeAndSend(page, "/compact");
  await until("the compaction asks the model", () => model.requests.length > before, 60_000);
  await until("the compaction ends", async () =>
    model.requests.at(-1).closed && !(await stopButton(page).isVisible().catch(() => false)), 120_000);
  const compacted = (await turn(page, model, () => typeAndSend(page, "ACC-COMPACTED hello"), "after a compaction")).at(-1).text;
  // Every stub answer is "fixture answer <n>"; only the compaction answered after `before`.
  const summarised = [...compacted.matchAll(/fixture answer (\d+)/g)].some((match) => Number(match[1]) > before);
  check("T44 after a compaction the brief is back, once", summarised && count(compacted, BRIEF) === 1, { summarised, briefs: count(compacted, BRIEF) });

  await power(page, "on").click();
  await power(page, "off").waitFor({ timeout: 20_000 });
  await newSession(page);
  const off = await turn(page, model, () => typeAndSend(page, "ACC-OFF hello"), "SAIPEN off");
  check("T29 switch off: no brief, no Stop block", count(off.at(-1).text, BRIEF) === 0 && count(off.at(-1).text, STOP_HOOK) === 0 && off.length === 1, { requests: off.length });
  await power(page, "off").click();
  await power(page, "on").waitFor({ timeout: 20_000 });
  await newSession(page);
  const on = await turn(page, model, () => typeAndSend(page, "ACC-ON hello"), "SAIPEN on again");
  check("T29 switch on again: the brief is back, once", count(on.at(-1).text, BRIEF) === 1, { briefs: count(on.at(-1).text, BRIEF) });

  const states = (json) => JSON.parse(json).items.map((item) => item.trustState);
  const trustedNow = states(trustCli(profile, project, "status"));
  check("T42 CLI status names SAIPEN's hooks trusted", trustedNow.length === 3 && trustedNow.every((item) => item === "trusted_persistent"), trustedNow);
  const revoked = states(trustCli(profile, project, "revoke", "--all"));
  check("T42 CLI revoke reaches them", revoked.length === 3 && revoked.every((item) => item === "pending_trust"), revoked);
  await newSession(page);
  const blocked = await turn(page, model, () => typeAndSend(page, "ACC-REVOKED hello"), "after a revoke");
  check("T42 a new session honours the revoke: no brief, no Stop block", count(blocked.at(-1).text, BRIEF) === 0 && blocked.length === 1, { briefs: count(blocked.at(-1).text, BRIEF), requests: blocked.length });
  const status = JSON.parse(trustCli(profile, project, "status"));
  trustCli(profile, project, "grant", "--all-current", "--bundle-digest", status.bundleDigest);
  await newSession(page);
  const granted = await turn(page, model, () => typeAndSend(page, "ACC-GRANTED hello"), "after a grant");
  check("T42 an explicit grant brings the brief back", count(granted.at(-1).text, BRIEF) === 1, { briefs: count(granted.at(-1).text, BRIEF) });
  check("the goal is untouched", JSON.parse(saipen("json")).goal.id === goal);
}

async function hooksPhase(ctx) {
  const { profile, project, model } = ctx;
  installSaipen(project); // SAIPEN is installed, but this project never opted in.
  const ran = path.join(profile, "hook-ran.txt");
  const hook = path.join(profile, "hook.cjs");
  fs.writeFileSync(hook, `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x");`);
  const runs = () => (fs.existsSync(ran) ? fs.readFileSync(ran, "utf8").length : 0);
  const command = `"${process.execPath.replaceAll("\\", "/")}" "${hook.replaceAll("\\", "/")}"`;
  fs.mkdirSync(path.join(project, ".claude"));
  fs.writeFileSync(path.join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }));

  ctx.app = await open(profile, project);
  const { page } = ctx.app;
  const plain = await turn(page, model, () => submitTurn(page, "ACC-PLAIN hello"), "untrusted hook");
  const mentions = [...new Set(plain[0].text.match(/.{0,60}SAIPEN.{0,60}/g) ?? [])];
  check("T18 plain project: one request, nothing of SAIPEN in it", plain.length === 1 && mentions.length === 0, { requests: plain.length, mentions: mentions.slice(0, 4) });
  check("T18 plain project: no SAIPEN strip", (await page.locator("[data-zaicode-saipen-strip], [data-testid=zaicode-saipen-live-status-strip]").count()) === 0);
  check("order 9: an untrusted hook never runs", runs() === 0, { runs: runs() });
  check("order 9: the app says a hook waits for trust", (await page.getByTestId("v4-workspace-hook-pending-banner").count()) > 0);
  const status = JSON.parse(trustCli(profile, project, "status"));
  trustCli(profile, project, "grant", "--all-current", "--bundle-digest", status.bundleDigest);
  await newSession(page);
  await turn(page, model, () => typeAndSend(page, "ACC-TRUSTED hello"), "trusted hook");
  const trusted = runs();
  check("order 9: it runs after a grant", trusted === 1, { runs: trusted });
  trustCli(profile, project, "revoke", "--all");
  await newSession(page);
  await turn(page, model, () => typeAndSend(page, "ACC-REVOKED hello"), "revoked hook");
  check("order 9: it stops after a revoke", runs() === trusted, { runs: runs() });
}

/** Text markers on screen: name -> distance from the top of the chat. */
const visibleMarkers = (page) =>
  page.evaluate(() => {
    const view = document.querySelector('[data-testid="v4-timeline"]');
    const box = view.getBoundingClientRect();
    const out = {};
    const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const name = /(?:STEP|STREAM|SHORT)-\d{4}/.exec(node.textContent)?.[0];
      if (!name || out[name] !== undefined) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top <= box.height) out[name] = Math.round(top);
    }
    return { markers: out, scrollTop: Math.round(view.scrollTop), rows: Number(view.dataset.rowCount), following: view.dataset.following, loading: view.dataset.loadingOlder };
  });

const shift = (before, after) => {
  const moves = Object.keys(before.markers).filter((name) => after.markers[name] !== undefined).map((name) => after.markers[name] - before.markers[name]);
  return moves.length ? moves.sort((a, b) => a - b)[Math.floor(moves.length / 2)] : null;
};

async function timelinePhase(ctx) {
  const { profile, project, model } = ctx;
  fs.writeFileSync(path.join(project, "note.txt"), "fixture\n");
  ctx.app = await open(profile, project);
  let { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-TOOLS run the long turn"), "a long turn");
  for (let i = 0; i < 6; i += 1) {
    await turn(page, model, () => typeAndSend(page, `ACC-SHORT-${i} one more`), `short turn ${i}`);
  }

  const view = page.getByTestId("v4-timeline").first();
  const wheel = async (delta) => {
    const box = await view.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, delta);
  };
  const from = model.agent().length;
  await typeAndSend(page, "ACC-STREAM write a long reply");
  await until("the reply streams", async () => model.agent().length > from && Object.keys((await visibleMarkers(page)).markers).some((name) => name > "STREAM-0040" && name.startsWith("STREAM")));
  await wheel(-500);
  await until("the chat stops following", async () => (await visibleMarkers(page)).following === "false");
  const held = await visibleMarkers(page);
  const drift = [];
  const asked = model.agent().at(-1);
  for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(150);
    drift.push(shift(held, await visibleMarkers(page)));
  }
  check("T34 reading position holds while the reply streams", !asked.closed && drift.every((move) => move !== null && Math.abs(move) <= 4), { stillStreaming: !asked.closed, drift: [Math.min(...drift), Math.max(...drift)] });
  await until("the long reply ends", async () => asked.closed && !(await stopButton(page).isVisible().catch(() => false)), 120_000);

  await shutdown(ctx.app);
  ctx.app = await open(profile, project);
  page = ctx.app.page;
  await openLastSession(page);
  const start = await visibleMarkers(page);
  const jumps = [];
  let rows = start.rows;
  let loads = 0;
  let before = start;
  const view2 = page.getByTestId("v4-timeline").first();
  for (let i = 0; i < 160; i += 1) {
    const box = await view2.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(120);
    const after = await visibleMarkers(page);
    const move = shift(before, after);
    if (after.rows > rows) { loads += 1; rows = after.rows; }
    // No shared marker is a jump only when both screens have some: turns without markers exist.
    const marked = Object.keys(before.markers).length > 0 && Object.keys(after.markers).length > 0;
    if (move === null ? marked : move < -20 || move > 320) jumps.push({ i, move, rows: after.rows, at: Object.keys(after.markers)[0] });
    if (after.scrollTop === 0 && before.scrollTop === 0 && after.loading !== "true") break;
    before = after;
  }
  const top = await visibleMarkers(page);
  check("T34 older rows load", loads > 0, { first: start.rows, last: top.rows, loads });
  check("T34 no jump while older rows load", jumps.length === 0, jumps.slice(0, 5));
}

/** The stored goals of the profile. */
function storedGoals(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT target_id AS id, status, objective, pause_origin AS pausedBy FROM session_target").all()
      .filter((row) => row.objective.includes("ACC-GOAL"));
  } finally {
    db.close();
  }
}

const goalRequests = (model, from) => model.agent().slice(from).filter((request) => request.text.includes("ACC-GOAL"));

async function goalPhase(ctx) {
  const { profile, project, model } = ctx;
  installSaipen(project)("init", "--claude");
  ctx.app = await open(profile, project);
  let { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-SETUP hello"), "setup turn");
  await power(page, "on").click();
  await power(page, "off").waitFor({ timeout: 20_000 });
  const from = model.agent().length;
  await typeAndSend(page, "/goal ACC-GOAL finish the fixture");
  await until("the goal turn reaches the model", () => goalRequests(model, from).length > 0);
  // The operator's case: the app dies while the goal runs, and the next start parks it.
  await crash(ctx.app);
  ctx.app = await open(profile, project);
  page = ctx.app.page;
  await openLastSession(page);
  const parked = await until("the goal is parked", () => storedGoals(profile).find((row) => row.status === "paused"));
  check("T38 a goal cut by a crash is parked by the system", parked.pausedBy === "system", parked);
  check("T38 SAIPEN is still off", (await power(page, "off").count()) > 0);
  const before = model.agent().length;
  await typeAndSend(page, "cc");
  await until("cc reaches the model", () => model.agent().length > before);
  const [row] = storedGoals(profile);
  check("T38 cc with SAIPEN off takes the parked goal up", row.status === "active" && row.id === parked.id, row);
}

async function restartPhase(ctx) {
  const { profile, project, model } = ctx;
  ctx.app = await open(profile, project, { autoRetry: "on" });
  let { page } = ctx.app;
  await turn(page, model, () => submitTurn(page, "ACC-SETUP hello"), "setup turn");
  let from = model.agent().length;
  await typeAndSend(page, "/goal ACC-GOAL finish the fixture");
  for (const [name, leave] of [["an exit", shutdown], ["a crash", crash]]) {
    await until("the goal turn reaches the model", () => goalRequests(model, from).length > 0);
    const [before] = storedGoals(profile);
    await leave(ctx.app);
    from = model.agent().length;
    ctx.app = await open(profile, project, { autoRetry: "on" });
    page = ctx.app.page;
    const startedAt = Date.now();
    const again = await until(`the goal goes on after ${name}`, () => goalRequests(model, from)[0], 120_000).catch(() => null);
    await page.waitForTimeout(6_000);
    const goals = storedGoals(profile);
    const seen = { afterSeconds: again && Math.round((again.at - startedAt) / 1000), requests: goalRequests(model, from).length, before, goals };
    check(`/goal goes on by itself after ${name}, once`, again && seen.requests === 1 && goals.length === 1 && goals[0].status === "active", seen);
    if (!again) return;
  }
}

/** The operator picks a model on the Director's page and starts nothing. */
async function directorPhase(ctx) {
  const { profile, project } = ctx;
  const settingFile = path.join(profile, ".zcode", "v2", "setting.json");
  const stored = () => {
    try { return JSON.parse(fs.readFileSync(settingFile, "utf8")).zaicodeDirectorPreferences?.modelId ?? null; } catch { return null; }
  };
  const model = `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`;
  ctx.app = await open(profile, project);
  await (await openDirectorModelField(ctx.app.page)).selectOption(model);
  await ctx.app.page.waitForTimeout(1_500);
  await openZaicodePage(ctx.app.page);
  await ctx.app.page.getByTestId("ai-director-model").waitFor({ state: "detached", timeout: 20_000 });
  const back = await (await openDirectorModelField(ctx.app.page)).inputValue();
  check("T37 the picked model is there after leaving the page", back === model, { shown: back, stored: stored() });
  await shutdown(ctx.app);
  ctx.app = await open(profile, project);
  const restarted = await (await openDirectorModelField(ctx.app.page)).inputValue();
  check("T37 the picked model is there after an app restart", restarted === model, { shown: restarted, stored: stored() });
  await shutdown(ctx.app);
  ctx.app = null;
  // The composer's chip stores the model with its reasoning level.
  const setting = JSON.parse(fs.readFileSync(settingFile, "utf8"));
  if (!setting.zaicodeDirectorPreferences) return check("T37 a stored reasoning level does not blank the field", false, "nothing was stored");
  setting.zaicodeDirectorPreferences.modelId = `${model}$max`;
  fs.writeFileSync(settingFile, JSON.stringify(setting, null, 2));
  ctx.app = await open(profile, project);
  const levelled = await (await openDirectorModelField(ctx.app.page)).inputValue();
  check("T37 a stored reasoning level does not blank the field", levelled === model && stored() === `${model}$max`, { shown: levelled, stored: stored() });
}

const PHASES = {
  director: { run: directorPhase },
  task: { run: taskPhase, script: taskScript },
  saipen: { run: saipenPhase },
  hooks: { run: hooksPhase },
  timeline: {
    run: timelinePhase,
    script: (text, request) => {
      const prompts = request.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
      const last = prompts.at(-1) ?? "";
      if (last.includes("ACC-STREAM")) return { stream: 260 };
      const short = /ACC-SHORT-(\d)/.exec(last);
      if (short) return { say: Array.from({ length: 12 }, (_, i) => `SHORT-${String(Number(short[1]) * 100 + i).padStart(4, "0")} answer line`).join("\n\n") };
      const done = request.messages.filter((message) => message.role === "tool").length;
      if (done < 110) return { say: `STEP-${String(done).padStart(4, "0")} reading the note once more.\n\nA second paragraph of this step.`, tool: "Read", input: { file_path: path.join(request.project, "note.txt") } };
      return { say: "The long turn is done." };
    },
  },
  goal: { run: goalPhase, script: (text) => (text.includes("ACC-GOAL") ? { stream: 400 } : null) },
  restart: { run: restartPhase, script: (text) => (text.includes("ACC-GOAL") ? { stream: 400 } : null) },
};

async function main() {
  const plan = PHASES[phase];
  assert.ok(plan && fs.existsSync(executable), `usage: <ZAICODE.exe> <${Object.keys(PHASES).join("|")}>`);
  const { profile, project } = makeProfile(phase);
  const ctx = { profile, project, model: null, app: null };
  let failure = null;
  try {
    const model = await startModel((text, request) => plan.script?.(text, Object.assign(request, { project })));
    ctx.model = model;
    writeStubProviderConfig(profile, model.baseUrl);
    await Promise.race([
      plan.run(ctx),
      new Promise((_, reject) => setTimeout(() => reject(new Error("the phase took longer than 8 minutes")), 480_000).unref()),
    ]);
    check("the driver measured its own turns only", !ctx.model.agent().some((item) => item.text.includes("\\ncc all\\n</untrusted_objective>")));
  } catch (error) {
    failure = String(error?.stack ?? error).slice(0, 1200);
    await ctx.app?.page.screenshot({ path: path.join(profile, "failure.png") }).catch(() => undefined);
    console.error(failure);
  } finally {
    // Each step runs even when the one before it throws: the receipt is written either way.
    if (ctx.app) await shutdown(ctx.app).catch((error) => { failure ??= `shutdown: ${error}`; });
    ctx.model?.close();
    const last = (request) => JSON.stringify(request.messages.at(-1) ?? null).slice(0, 600);
    fs.writeFileSync(
      path.join(profile, "requests.json"),
      JSON.stringify((ctx.model?.requests ?? []).map((item) => ({ at: item.at, agent: item.agent, messages: item.messages.length, last: last(item) })), null, 1),
    );
  }
  const passed = !failure && checks.every((item) => item.ok);
  const receipt = { phase, executable, profile, passed, failure, checks };
  if (receiptPath) fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`${phase}: ${passed ? "PASS" : "FAIL"} (${checks.filter((item) => item.ok).length}/${checks.length}) profile ${profile}`);
  process.exitCode = passed ? 0 : 1;
}

void main();
