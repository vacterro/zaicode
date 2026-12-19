// Shared parts of the live session acceptance (verify-live-session-acceptance.cjs):
// a throw-away profile, a loopback model that keeps every request, and the
// operator's gestures. Require it after process.argv[2] names the executable.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { STUB_MODEL_ID, openApp, profileEnv, shutdown } = require("./verify-t427-audit-autopilot.cjs");
const { clickableAtCenter } = require("./zaicode-surface.cjs");

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
};
const count = (text, needle) => text.split(needle).length - 1;

async function until(label, probe, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/**
 * A loopback model. `script(text, request)` may return { tool }, { stream } or { refuse }; else a short answer.
 * With `verdict`, the goal's completion verifier -- one request, not streamed, that asks for
 * `{"passed": boolean, ...}` -- gets that verdict back as a model would give it.
 */
async function startModel(script = () => null, { verdict, verdictDelayMs = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: STUB_MODEL_ID, object: "model" }] }));
      return;
    }
    const parts = [];
    req.on("data", (part) => parts.push(part));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
      const agent = Array.isArray(body.tools) && body.tools.length > 0;
      const text = JSON.stringify(body.messages ?? []);
      // The client's port names the process that sent the request (T52 recovery phase).
      const request = { at: Date.now(), agent, text, messages: body.messages ?? [], closed: false, port: req.socket.remotePort, model: body.model };
      requests.push(request);
      res.on("close", () => { request.closed = true; });
      const base = { id: `live-${requests.length}`, object: "chat.completion.chunk", created: 1, model: body.model };
      if (verdict && !agent && body.stream !== true && text.includes('\\"passed\\": boolean')) {
        request.verifier = true;
        const respond = () => {
          if (res.writableEnded || res.destroyed) return;
          request.answeredAt = Date.now();
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ...base, object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(verdict) }, finish_reason: "stop" }] }));
        };
        if (verdictDelayMs > 0) setTimeout(respond, verdictDelayMs);
        else respond();
        return;
      }
      const send = (delta, finish = null) =>
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      const plan = agent ? script(text, request) : null;
      if (plan?.refuse) {
        res.writeHead(plan.refuse, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "the fixture refuses this request", type: "invalid_request_error" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (plan?.stream) {
        send({ role: "assistant", content: "" });
        for (let i = 0; i < plan.stream && !request.closed; i += 1) {
          send({ content: `STREAM-${String(i).padStart(4, "0")} generated line of the long reply.\n\n` });
          request.streamed = i + 1;
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        send({}, "stop");
      } else if (plan?.tool) {
        send({
          role: "assistant",
          content: plan.say ?? "",
          tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function",
            function: { name: plan.tool, arguments: JSON.stringify(plan.input) } }],
        });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: plan?.say ?? `fixture answer ${requests.length}` });
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    agent: () => requests.filter((request) => request.agent),
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

function makeProfile(name) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zaicode-live-${name}-`));
  for (const dir of ["project", "AppData/Roaming", "AppData/Local"]) {
    fs.mkdirSync(path.join(profile, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  delete process.env.ZCODE_AGENT_SERVER_COMMAND;
  process.env.ZCODE_DESKTOP_SKIP_MACHINE_STATE = "1";
  process.env.SAIPEN0_HOME = path.join(profile, "fixture-saipen");
  return { profile, project: path.join(profile, "project") };
}

function installSaipen(project) {
  const exe = path.join(process.env.SAIPEN0_HOME, "bin", "saipen.exe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.copyFileSync(process.env.SAIPEN0_TEST_EXE ?? path.join(os.homedir(), ".saipen", "bin", "saipen.exe"), exe);
  const profile = path.dirname(project);
  const env = {
    ...process.env,
    USERPROFILE: profile,
    HOME: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
  };
  return (...args) => execFileSync(exe, args, { cwd: project, encoding: "utf8", windowsHide: true, env });
}

/** The agent bundled with this very build, as a user would call its CLI. */
function trustCli(profile, project, verb, ...extra) {
  const cli = path.join(path.dirname(process.argv[2]), "resources", "glm", "zcode.cjs");
  return execFileSync(process.execPath, [cli, "hooks", "trust", verb, "--workspace", project, ...extra, "--json"], {
    encoding: "utf8", windowsHide: true, cwd: project, env: profileEnv(profile),
  });
}

/** Sets one composer toggle (auto-goal / auto-retry) through its own menu. */
async function setComposerToggle(page, name, wanted) {
  const more = page.locator("[data-zaicode-composer-more]").first();
  await more.waitFor({ timeout: 60_000 });
  await more.click();
  const toggle = page.locator(`[data-zaicode-${name}="on"], [data-zaicode-${name}="off"]`).first();
  await toggle.waitFor({ timeout: 10_000 });
  if ((await toggle.getAttribute(`data-zaicode-${name}`)) !== wanted) {
    await toggle.click();
    await page.locator(`[data-zaicode-${name}="${wanted}"]`).first().waitFor({ timeout: 10_000 });
  }
  await page.keyboard.press("Escape");
  await toggle.waitFor({ state: "hidden", timeout: 10_000 });
}

/**
 * Opens the app with Auto-Goal off: in a fresh profile it is on, and its `cc all`
 * tail adds turns of its own to every prompt being measured. Auto-retry, which also
 * owns the resume of a cut session, is set to what the phase measures.
 */
async function open(profile, project, { autoRetry = "off" } = {}) {
  const app = await openApp(profile, project);
  const { page } = app;
  try {
    await setComposerToggle(page, "auto-goal", "off");
    await setComposerToggle(page, "auto-retry", autoRetry);
  } catch (error) {
    // The caller never got the app, so nothing else would close it.
    await shutdown(app).catch(() => undefined);
    throw error;
  }
  return app;
}

/** The whole application dies at once: no shutdown code of its own runs. */
async function crash(app) {
  const child = app.app.process();
  let gone = false;
  child.once("exit", () => { gone = true; });
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  try {
    execFileSync(taskkill, ["/PID", String(app.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {
    // It also fails when a child ended by itself meanwhile; the exit below is the proof.
  }
  await until("the killed app is gone", () => gone, 20_000);
}

/** CLEAR, from the strip or from its "more" menu, until the chat is empty. */
async function clearChat(page) {
  const button = page.locator("[data-zaicode-clear-phase]").first();
  if (!(await button.isVisible().catch(() => false))) await page.locator("[data-zaicode-composer-more]").first().click();
  await button.click();
  await until("CLEAR empties the chat", async () =>
    (await page.getByTestId("v4-timeline").first().getAttribute("data-row-count").catch(() => "0") ?? "0") === "0");
  if (await button.isVisible().catch(() => false)) await page.keyboard.press("Escape");
}

const stopButton = (page) => page.getByTestId("v4-stop").first();
const power = (page, state) => page.locator(`[data-zaicode-saipen-power="${state}"]`).first();

/** Waits for a turn to reach the model and then to end; returns its requests. */
async function turn(page, model, act, label) {
  const from = model.agent().length;
  await act();
  await until(`${label}: the model is asked`, () => model.agent().length > from);
  let quietFrom = 0;
  await until(`${label}: the turn ends`, async () => {
    const busy = await stopButton(page).isVisible().catch(() => false);
    const last = model.agent().at(-1);
    if (busy || !last.closed) { quietFrom = 0; return false; }
    quietFrom ||= Date.now();
    // Long enough for a Stop hook's continuation to reach the model after the stop button goes.
    return Date.now() - quietFrom > 3_000 && Date.now() - last.at > 3_000;
  }, 180_000);
  return model.agent().slice(from);
}

async function newSession(page) {
  const button = await clickableAtCenter(page.locator('[data-testid="task-new-button"], button[aria-label="New task"]'));
  if (button) await button.click();
  else await page.keyboard.press("Control+n");
  await until("an empty chat", async () => (await page.getByTestId("v4-timeline").first().getAttribute("data-row-count").catch(() => "0") ?? "0") === "0");
}

async function typeAndSend(page, text) {
  const input = page.getByTestId("v4-composer-input").first();
  await input.click();
  await input.fill(text);
  await page.keyboard.press("Enter");
}

async function openLastSession(page) {
  const row = page.locator('[data-testid^="task-item-"]').first();
  await row.waitFor({ timeout: 90_000 });
  await row.click();
  await until("the stored chat is drawn", async () =>
    Number(await page.getByTestId("v4-timeline").first().getAttribute("data-row-count").catch(() => 0)) > 0);
}

module.exports = {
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
  setComposerToggle,
  startModel,
  stopButton,
  trustCli,
  turn,
  typeAndSend,
  until,
};
