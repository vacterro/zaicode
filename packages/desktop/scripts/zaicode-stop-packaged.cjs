// T-720 packaged Stop acceptance: press Stop during a live provider stream and
// measure when the provider request is actually cancelled and when the Stop
// control clears.
//
//   node packages/desktop/scripts/zaicode-stop-packaged.cjs [ZAICODE.exe] [--no-stop] [--receipt FILE]
//
// The same fixture runs twice so the verifier carries its own red control:
//   --no-stop   withholds the Stop click; the provider socket must stay open
//               past the cancellation budget (the harness reports red), which
//               proves the measurement can see a live request;
//   (default)   clicks Stop once; the provider socket must close and the
//               control must clear within the budgets (green).
//
// The shared T-427 helper resolves its executable at module load from the
// first positional argument, so the positionals are replanted BEFORE it loads.
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const requested = process.argv.slice(2);
const NO_STOP = requested.includes("--no-stop");
const receiptArg = requested.indexOf("--receipt");
const receiptPath = receiptArg >= 0 ? requested[receiptArg + 1] : undefined;
const executableArg = requested.find(
  (arg, index) => !arg.startsWith("--") && requested[index - 1] !== "--receipt",
);
process.argv = [process.argv[0], process.argv[1], ...(executableArg ? [executableArg] : [])];

const { STUB_MODEL_ID, openApp, writeStubProviderConfig } =
  require("./verify-t427-audit-autopilot.cjs");
const { submitTurn } = require("./verify-director-actual-executor-e2e.cjs");

const prompt = "Stop acceptance fixture. Wait for the loopback response.";
const CANCELLATION_BUDGET_MS = 5000;
const CONTROL_BUDGET_MS = 5000;

async function main() {
  const executable = path.resolve(
    executableArg ?? path.join(__dirname, "../dist/win-unpacked/ZAICODE.exe"),
  );
  const cliEntry = path.join(path.dirname(executable), "resources", "glm", "zcode.cjs");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-stop-"));
  const workspace = path.join(profile, "stop-workspace");
  for (const dir of [workspace, path.join(profile, "AppData", "Roaming"), path.join(profile, "AppData", "Local")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  delete process.env.ZCODE_AGENT_SERVER_COMMAND;
  process.env.ZCODE_DESKTOP_SKIP_MACHINE_STATE = "1";
  const began = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = http.createServer((request, response) => {
    if (request.method === "GET") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: STUB_MODEL_ID, object: "model" }] }));
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const target = body.includes(prompt);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = { id: "stop-fixture", object: "chat.completion.chunk", model: STUB_MODEL_ID };
      response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "fixture" }, finish_reason: null }] })}\n\n`);
      if (target) {
        response.once("close", () => closed.resolve(performance.now()));
        began.resolve();
      } else {
        response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let handle;
  const publish = (record) => {
    const line = JSON.stringify(record);
    console.log(line);
    if (receiptPath) fs.writeFileSync(path.resolve(receiptPath), `${line}\n`);
  };
  try {
    writeStubProviderConfig(profile, `http://127.0.0.1:${server.address().port}/v1`);
    handle = await openApp(profile, workspace);
    const { page } = handle;
    await submitTurn(page, prompt);
    const stop = page.getByTestId("v4-stop");
    await stop.waitFor({ timeout: 45_000 });
    await waitForSignal(began.promise, 45_000, "loopback provider did not receive the prompt");
    const receipt = {
      executable,
      cliSha256: createHash("sha256").update(fs.readFileSync(cliEntry)).digest("hex"),
      profile,
      redControl: NO_STOP,
    };
    if (NO_STOP) {
      // The control: nothing clicked, so the measurement must NOT observe a
      // cancellation inside the budget. A green here means the harness cannot
      // see a live request and its Stop assertion proves nothing.
      try {
        await waitForSignal(closed.promise, CANCELLATION_BUDGET_MS, "provider socket still open");
        publish({ ...receipt, passed: false, control: "socket closed without a Stop click" });
        process.exitCode = 1;
      } catch (error) {
        publish({ ...receipt, passed: true, control: error.message, providerCancellationMs: null });
      }
      return;
    }
    const clickedAt = performance.now();
    await stop.click();
    const socketClosedAt = await waitForSignal(closed.promise, CANCELLATION_BUDGET_MS, "provider socket stayed open after Stop");
    await stop.waitFor({ state: "hidden", timeout: CONTROL_BUDGET_MS });
    const providerCancellationMs = Math.round(socketClosedAt - clickedAt);
    const stopControlClearedMs = Math.round(performance.now() - clickedAt);
    const withinBudgets = providerCancellationMs <= CANCELLATION_BUDGET_MS && stopControlClearedMs <= CONTROL_BUDGET_MS;
    publish({
      ...receipt,
      passed: withinBudgets,
      providerCancellationMs,
      stopControlClearedMs,
      budgets: { providerCancellationMs: CANCELLATION_BUDGET_MS, stopControlClearedMs: CONTROL_BUDGET_MS },
    });
    if (!withinBudgets) process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
    await handle?.app.close();
  }
}

async function waitForSignal(signal, ms, message) {
  const timeout = AbortSignal.timeout(ms);
  return Promise.race([
    signal,
    once(timeout, "abort").then(() => { throw new Error(message); }),
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
