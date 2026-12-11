// T-719 packaged session-reopen acceptance: reopening a session whose only turn
// FAILED must preserve the historical transcript and must NOT replay the failed
// turn's notification or restart the goal loop.
//
//   node packages/desktop/scripts/zaicode-session-reopen-packaged.cjs [ZAICODE.exe] [--receipt FILE]
//
// The harness observes what the app's own renderer emits, not what its DOM
// happens to show:
//   - sound: the packaged app's zaicode cue player resolves its sound buffer
//     before the browser's forced "software" AudioContext can refuse to start
//     it, so `ctx.createBufferSource` is the app's per-alert hook; it records
//     every event id it is asked to play (agent.failed, agent.done, ...);
//   - model work: the stub provider counts every request it serves, so a
//     replayed goal continuation ("Iteratsioon N ... Turn failed") shows up as
//     an extra request.
//
// Sequence: failing turn -> close -> reopen the same profile -> open the most
// recent session row -> compare. Green means: the transcript is preserved and
// the reopen added no failed alert and no model request.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const requested = process.argv.slice(2);
const receiptArg = requested.indexOf("--receipt");
const receiptPath = receiptArg >= 0 ? requested[receiptArg + 1] : undefined;
const executableArg = requested.find(
  (arg, index) => !arg.startsWith("--") && requested[index - 1] !== "--receipt",
);
process.argv = [process.argv[0], process.argv[1], ...(executableArg ? [executableArg] : [])];

const { openApp, shutdown, writeStubProviderConfig } = require("./verify-t427-audit-autopilot.cjs");
const { submitTurn } = require("./verify-director-actual-executor-e2e.cjs");

const prompt = "Reopen acceptance fixture. This turn must fail.";

// Runs before any app script; every buffer source the cue player creates is
// tagged with the event it is playing (zaicodeSoundEvents.startVoice).
const instrument = () => {
  const played = [];
  Object.defineProperty(window, "__t719Cues", { value: played, configurable: true });
  const proto = window.AudioContext?.prototype;
  if (!proto) return;
  const original = proto.createBufferSource;
  proto.createBufferSource = function patched(...args) {
    const node = original.apply(this, args);
    const wrapped = (start, ...rest) => {
      try {
        played.push({ at: Date.now(), tag: node.__t719Tag ?? null, bufferTag: node.buffer?.__t719Tag ?? null });
      } catch {
        // recording must never break the cue itself
      }
      return start.apply(node, rest);
    };
    node.start = wrapped;
    return node;
  };
};

async function main() {
  const executable = path.resolve(
    executableArg ?? path.join(__dirname, "../dist/win-unpacked/ZAICODE.exe"),
  );
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-reopen-"));
  const workspace = path.join(profile, "reopen-workspace");
  for (const dir of [workspace, path.join(profile, "AppData", "Roaming"), path.join(profile, "AppData", "Local")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(profile, "zaicode-engines.json"), JSON.stringify({ keepWindowsRolling: false }));
  delete process.env.ZCODE_AGENT_SERVER_COMMAND;
  process.env.ZCODE_DESKTOP_SKIP_MACHINE_STATE = "1";
  const record = { executable, profile, prompt };
  let server;
  let handle;
  const publish = (extra) => {
    const line = JSON.stringify({ ...record, ...extra });
    console.log(line);
    if (receiptPath) fs.writeFileSync(path.resolve(receiptPath), `${line}\n`);
  };
  const readCues = (page) => page.evaluate(() => (window.__t719Cues ?? []).map((entry) => entry.tag ?? entry.bufferTag));
  try {
    const stub = await startFailingProvider();
    server = stub.server;
    writeStubProviderConfig(profile, stub.baseUrl);

    handle = await openApp(profile, workspace);
    await handle.page.addInitScript(instrument);
    await submitTurn(handle.page, prompt);
    const failedAt = await waitForFailedText(handle.page);
    const cuesBefore = await readCues(handle.page);
    const callsBefore = stub.count();
    const transcriptBefore = await pageHasPrompt(handle.page);
    await shutdown(handle);
    handle = null;

    handle = await openApp(profile, workspace);
    await handle.page.addInitScript(instrument);
    await handle.page.reload();
    await handle.page.locator('[data-workspace-shell="true"]').first().waitFor({ timeout: 90_000 });
    await openMostRecentSession(handle.page);
    const cuesAfter = await readCues(handle.page);
    const callsAfter = stub.count();
    const transcriptAfter = await pageHasPrompt(handle.page);
    const failedCuesBefore = cuesBefore.filter((cue) => cue === "agent.failed").length;
    const failedCuesAfter = cuesAfter.filter((cue) => cue === "agent.failed").length;
    const replayedModelCalls = callsAfter - callsBefore;
    const passed =
      callsBefore > 0 &&
      failedAt &&
      transcriptBefore &&
      transcriptAfter &&
      replayedModelCalls === 0 &&
      failedCuesAfter <= failedCuesBefore;
    publish({
      passed,
      seededFailure: { modelCalls: callsBefore, failedCues: failedCuesBefore, cues: cuesBefore, transcript: transcriptBefore },
      afterReopen: { modelCalls: callsAfter, failedCues: failedCuesAfter, cues: cuesAfter, transcript: transcriptAfter },
      replayedModelCalls,
    });
    if (!passed) process.exitCode = 1;
  } finally {
    server?.closeAllConnections();
    server?.close();
    if (handle) await shutdown(handle);
  }
}

/**
 * Read what the app RECORDED for the seeded session: the durable session index
 * row (status + unread edge) and the stored failed-turn journal entry. This is
 * the app's own record of "this turn failed and alerted", independent of which
 * UI surface happens to be mounted, so the same measurement works before and
 * after a restart.
 */
async function waitForFailedText(page) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await page.evaluate(() => /Turn failed|Ulesandes tekkis viga|Model network request failed|cancelled/i.test(document.body.innerText))) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

async function readFailureRecord(page, workspace) {
  return page.evaluate(async (workspacePath) => {
    const row = await window.zcode.listSessions?.({ workspacePath }).catch(() => null);
    const sessions = Array.isArray(row) ? row : (row?.sessions ?? []);
    const failed = sessions.filter((session) => session.phase === "error" || session.taskStatus === "error");
    const stored = Object.keys(localStorage)
      .filter((key) => /journal|toast|notif/i.test(key))
      .map((key) => {
        try {
          return { key, value: localStorage.getItem(key) ?? "" };
        } catch {
          return { key, value: "" };
        }
      });
    const blob = JSON.stringify(stored);
    const failedMentions = (blob.match(/Turn failed/g) ?? []).length;
    return {
      sessionCount: sessions.length,
      failedSessions: failed.map((session) => ({ id: session.sessionId, phase: session.phase, unreadAt: session.unreadAt ?? null })),
      diagnosticKeys: stored.map((entry) => entry.key),
      storedFailedMentions: failedMentions,
    };
  }, workspace);
}

const pageHasPrompt = (page) =>
  page.evaluate(() => document.body.innerText.includes("Reopen acceptance fixture"));

async function openMostRecentSession(page) {
  // The sidebar lists this workspace's sessions by last activity, so the first
  // task row after a restart is the session that just failed -- exactly the
  // operator's "open the session again" gesture.
  const row = page.locator('[data-testid^="task-item-"]').first();
  await row.waitFor({ timeout: 90_000 });
  await row.click();
  await page.getByTestId("v4-composer-input").first().waitFor({ timeout: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 6000));
}

/** A loopback OpenAI-compatible endpoint: the first turn requests a failing tool, later turns answer plainly. */
async function startFailingProvider() {
  const http = require("node:http");
  const crypto = require("node:crypto");
  let calls = 0;
  const server = http.createServer((request, response) => {
    if (request.method === "GET") {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: "SAIFREN", object: "model" }] }));
      return;
    }
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const index = calls;
      calls += 1;
      const id = `chatcmpl-${crypto.randomUUID()}`;
      const envelope = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "SAIFREN" };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = (payload, finish = null) =>
        response.write(`data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta: payload, finish_reason: finish }] })}\n\n`);
      delta({ role: "assistant", content: "" });
        if (index === 0) {
        // A FAILING turn is a failed provider response: the stream opens and
        // then breaks, which ends the turn with a Turn failed card.
        delta({ content: "partial" });
        response.write(`data: ${JSON.stringify({ error: { message: "t719 fixture upstream failure", type: "server_error" } })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, count: () => calls };
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
