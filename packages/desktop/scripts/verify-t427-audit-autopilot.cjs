// T-427 packaged acceptance: the A3 Quick3 autopilot runs until clean.
//
//   node packages/desktop/scripts/verify-t427-audit-autopilot.cjs [ZAICODE.exe] [--receipt FILE]
//
// The ticket's hard gate, and the reason this is not a unit test: the operator's
// complaint is that one Start produced ONE Quick3 and then stopped. A campaign
// that chains iterations only inside a test double proves nothing about the
// installed app. So this runs the real packaged desktop on a throw-away profile
// against a local stub model and demonstrates, from the app's own durable
// records:
//
//   1. one operator Start opens EXACTLY ONE parent campaign, and that Start
//      immediately puts iteration 1's first wave on the queue (a campaign that
//      never dispatches is the defect this ticket exists to remove);
//   2. a full three-wave Quick3 finishes and the parent records it -- which also
//      proves the read-only auditor could save its own report under plan mode
//      (before T-427 that write was denied and zero waves ever completed);
//   3. a clean iteration short of the second one starts a FRESH Quick3 with a
//      DISTINCT run identity, and no previous artifact is reused as evidence;
//   4. after two distinct clean iterations the parent is CLEAN_VERIFIED;
//   5. Pause stops dispatch, Resume continues, Stop ends it;
//   6. a restart on the same profile resumes the durable record and duplicates
//      no dispatch.
//
// The stub model is a real OpenAI-compatible endpoint that answers each wave
// with a report written through the real Write tool, so the wave gate, the
// chaining and the plan-mode exemption are all exercised as shipped.
//
// Never touches the operator's profile: own throw-away profile, own data dir,
// own workspace, and it kills only the process tree it started (by PID).
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");
const { QUIET_LAUNCH_ARGS, installQuietWindows } = require("./quiet-electron.cjs");
const { zaicodeSidebarEntry } = require("./zaicode-surface.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const positional = process.argv.slice(2).filter(
  (arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"),
);
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"),
);
const receiptPath =
  option("--receipt") ?? path.join(path.dirname(executablePath), "t427-audit-autopilot.json");

const PROJECT_NAME = "T427Project";

// The auditor template carries no model pool, so dispatch resolves through
// pickZaicodeFallbackPool(), which matches on the model id being literally one
// of its pool names. A fresh profile has no agent selection either, so the stub
// must expose itself under that id or no wave job ever reaches it.
const STUB_MODEL_ID = "SAIFREN";
const STUB_PROVIDER_ID = "t427-stub";

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" },
    );
  } catch {
    // already gone
  }
}

function readIdentity(exePath) {
  const meta = path.join(path.dirname(exePath), "resources", "build-meta.json");
  if (!fs.existsSync(meta)) return { executable: exePath, metadata: null };
  return { executable: exePath, metadata: JSON.parse(fs.readFileSync(meta, "utf8")) };
}

// ── the stub model ──────────────────────────────────────────────────────────
// OpenAI chat-completions over SSE. Every audit wave prompt names the exact
// report file it must be written to, so the stub answers the way a compliant
// auditor does: one Write tool call carrying a report that satisfies the gate
// (terminal line last, done marker, project + run id, predecessor hash chained,
// and the wave's exact no-findings sentence). No findings are reported, which
// is what makes consecutive iterations clean without needing a repair grant.
function reportFor(prompt) {
  const reportPath = /Write the report to this exact file[^:]*:\s*\n\s*(\S+)/u.exec(prompt)?.[1] ?? null;
  const runId = /- Run id:\s*(\S+)/u.exec(prompt)?.[1] ?? "";
  const project = /- Project:\s*([^\s(]+)/u.exec(prompt)?.[1] ?? PROJECT_NAME;
  const predecessor = /predecessor artifact sha256 `([0-9a-f]{64})`/u.exec(prompt)?.[1] ?? null;
  const isCore = prompt.includes("STATUS: AUDIT_CORE: COMPLETE");
  const isSecond = prompt.includes("STATUS: SECOND_WAVE: COMPLETE");
  const wave = isCore ? "core" : isSecond ? "second" : "performance";
  const lines = [
    `# ${PROJECT_NAME} -- ${wave} audit`,
    "",
    `Project: ${project}`,
    `Run id: ${runId}`,
    ...(predecessor ? [`Predecessor artifact sha256: ${predecessor}`] : []),
    "",
  ];
  if (wave === "core") {
    lines.push("CORE_DONE_WHEN: inspected the shipped sources and verified no core defect with evidence.");
    lines.push("", "NO VERIFIED CORE DEFECTS.");
  } else if (wave === "second") {
    lines.push("SECOND_WAVE_DONE_WHEN: checked lifecycle, cancellation, retry and duplicate dispatch paths.");
    lines.push("", "NO NEW VERIFIED SECOND-WAVE DEFECTS.");
  } else {
    lines.push("PERFORMANCE_DONE_WHEN: measured startup I/O, hot-path parsing and unbounded queues.");
    lines.push("", "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.");
  }
  lines.push(
    "",
    isCore ? "STATUS: AUDIT_CORE: COMPLETE" : isSecond ? "STATUS: SECOND_WAVE: COMPLETE" : "STATUS: PERFORMANCE: COMPLETE",
  );
  return { reportPath, body: lines.join("\n") };
}

const textOf = (content) =>
  Array.isArray(content)
    ? content.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
    : typeof content === "string" ? content : "";

/**
 * The wave a request is about. One auditor session runs all three waves, so the earlier waves and
 * their reports stand in the same conversation: only what follows the newest wave prompt counts.
 */
function currentAuditWave(messages) {
  const start = messages.findLastIndex(
    (message) => message?.role === "user" && textOf(message.content).includes("Write the report to this exact file"),
  );
  const called = (name) =>
    start >= 0 &&
    messages.slice(start).some(
      (message) =>
        Array.isArray(message?.tool_calls) && message.tool_calls.some((call) => call?.function?.name === name),
    );
  return {
    isAuditWave: start >= 0,
    prompt: start >= 0 ? textOf(messages[start].content) : "",
    alreadyWrote: called("Write"),
    alreadyAsked: called("AskUserQuestion"),
  };
}

/** The Director's own consult asks for one whole JSON answer, not for a stream. */
function wholeCompletion(base, content) {
  return JSON.stringify({
    ...base,
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function startStubProvider(options = {}) {
  // T-429 regression fixture: the auditor of the operator's screenshot asked
  // "Audit core inspection complete. Proceed?" instead of writing its report.
  // With this on, the stub emits exactly that AskUserQuestion call on its first
  // turn of every wave and only writes the report afterwards -- so the run
  // proves the ban does not merely hide the dialog, it leaves the wave able to
  // finish. Off by default: the T-427 gate answers with a report immediately.
  const askFirst = options.askFirst === true;
  const state = {
    port: 0,
    baseUrl: "",    requests: [],
    answered: 0,
    // A wave answer is instant, which makes Pause a race the operator would
    // never lose on a real model. While `holdFrom` is set, wave answers wait
    // until `release()`, so Pause and Resume are observed on a live iteration
    // instead of on an already converged campaign.
    holdFrom: null,
    waiters: [],
    release: () => {
      state.holdFrom = null;
      for (const wake of state.waiters.splice(0)) wake();
    },
    hold: (fromAnswer) => {
      state.holdFrom = fromAnswer;
    },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      // A real auditor writes the report and then answers; without `alreadyWrote`
      // the stub would re-emit the same Write after every tool result. It asks
      // its question once per wave, before the write.
      const { isAuditWave, prompt, alreadyWrote, alreadyAsked } = currentAuditWave(messages);
      state.requests.push({ at: Date.now(), url: req.url, isAuditWave, alreadyWrote, alreadyAsked, promptBytes: prompt.length });

      const isSupervisoryConsult = messages.some(
        (message) =>
          textOf(message?.content).includes("independent AI Director supervising software engineering projects"),
      );
      const whole = parsed?.stream !== true;
      const answer = () => {
      res.writeHead(200, whole && isSupervisoryConsult ? { "content-type": "application/json" } : {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunk = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      const id = `chatcmpl-t427-${state.answered}`;
      // Echo the requested model so a scenario can address a second, distinct
      // model id through the same loopback provider (director-model separation).
      const requestedModel = typeof parsed?.model === "string" && parsed.model.trim() ? parsed.model.trim() : STUB_MODEL_ID;
      const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: requestedModel };

      // T-687 supervisory consult: the independent Director model is asked for a
      // structured action between verification rounds. 修复依据:默认分支只会
      // 答 "ok",让每次咨询走两轮 schema 纠错后 FALLBACK,白白烧掉
      // max-model-calls 预算;这里按协议返回一次合法 JSON 决策。
      if (isSupervisoryConsult) {
        const payload = {
          action: "REQUEST_FULL_A3",
          rationale: "Fixture Director: an independent full audit of the current revision is required.",
          evidenceRefs: ["fixture-supervisory-decision"],
          directive: null,
          verificationScope: null,
          strategyChange: null,
        };
        if (whole) {
          res.end(wholeCompletion(base, JSON.stringify(payload)));
          state.answered += 1;
          return;
        }
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify(payload) }, finish_reason: null }] });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        res.write("data: [DONE]\n\n");
        res.end();
        state.answered += 1;
        return;
      }

      if (isAuditWave && askFirst && !alreadyAsked && !alreadyWrote) {
        // The operator's exact scenario. The tool is not in this job's table, so
        // the runtime answers with an error result instead of opening a dialog;
        // the wave must then continue to the report on its own.
        chunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_ask_${state.answered}`,
                    type: "function",
                    function: {
                      name: "AskUserQuestion",
                      arguments: JSON.stringify({
                        questions: [
                          {
                            question: "Audit core inspection complete. Proceed?",
                            header: "Audit",
                            options: [
                              { label: "Finish audit and output report", description: "Write the report now." },
                              { label: "Review findings again", description: "Look at the findings once more." },
                            ],
                            multiSelect: false,
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.write("data: [DONE]\n\n");
        res.end();
        state.answered += 1;
        return;
      }

      if (isAuditWave && !alreadyWrote) {
        const { reportPath, body: report } = reportFor(prompt);
        if (!reportPath) {
          // No path means the prompt was not a wave; answer as plain text so the
          // run fails loudly rather than silently writing nowhere.
          chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "no report path" }, finish_reason: null }] });
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        chunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_t427_${state.answered}`,
                    type: "function",
                    function: { name: "Write", arguments: JSON.stringify({ file_path: reportPath, content: report }) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        res.write("data: [DONE]\n\n");
        res.end();
        state.answered += 1;
        return;
      }

      // Anything else (the app's own startup probes) gets a short text answer.
      chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
      chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.write("data: [DONE]\n\n");
      res.end();
      state.answered += 1;
      };

      // Hold only a real wave answer, and only once the hold was armed for a
      // later answer. Every other request (startup probes, the wave's own
      // follow-up turn) answers immediately.
      if (isAuditWave && !alreadyWrote && state.holdFrom !== null && state.answered >= state.holdFrom) {
        state.waiters.push(answer);
        return;
      }
      answer();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.port = server.address().port;
      state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
      resolve({ state, server });
    });
  });
}

/** Seeds the stub through the profile's own legacy config.json import path. */
function writeStubProviderConfig(profile, baseUrl, extraModelIds = []) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const models = {
    [STUB_MODEL_ID]: {
      id: STUB_MODEL_ID,
      name: "T-427 stub model",
      attachment: true,
      tool_call: true,
      limit: { context: 200000, output: 8192 },
      modalities: { input: ["text"], output: ["text"] },
      kinds: ["openai-compatible"],
      defaultKind: "openai-compatible",
    },
  };
  // A distinct Director model id served by the same loopback provider: the
  // packaged product must carry the configured Director identity instead of
  // silently collapsing every role onto one model.
  for (const id of extraModelIds) {
    if (!id || models[id]) continue;
    models[id] = {
      ...models[STUB_MODEL_ID],
      id,
      name: id,
    };
  }
  const config = {
    provider: {
      "t427-stub": {
        id: STUB_PROVIDER_ID,
        name: "T-427 stub",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: baseUrl, apiKey: "t427-stub-key" },
        models,
      },
    },
  };
  const file = path.join(configDir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

function profileEnv(profile, extra = {}) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t427 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: process.env.ZCODE_ZAICODE_MODE ?? "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    ...extra,
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

async function openApp(profile, workspace) {
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--open-workspace", workspace, ...QUIET_LAUNCH_ARGS],
    env: profileEnv(profile),
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  const pageErrors = [];
  const consoleErrors = [];
  const watch = (page) => {
    page.on("pageerror", (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 600)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text().slice(0, 600));
    });
  };
  app.on("window", watch);
  for (const window of app.windows()) watch(window);
  const deadline = Date.now() + 120_000;
  let page;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((w) => !w.isClosed() && w.url().includes("/out/renderer/index.html"));
    if (!page) await sleep(500);
  }
  assert.ok(page, "the packaged app opens its main window");
  await page.waitForFunction(
    () => {
      const body = document.body.innerText.trim();
      return body.length > 100 && !body.includes("ZAICODE will open when preparation finishes");
    },
    null,
    { timeout: 180_000 },
  );
  await page.waitForFunction(
    () => document.body.classList.contains("zcode-startup-ready"),
    null,
    { timeout: 180_000 },
  );
  // The buttons below are found by their en-US labels. A disposable profile
  // inherits the machine locale (Russian on a Russian Windows, where "Start
  // autopilot" is never found), so pin en-US the way the boot gate does; the
  // preference stays in the profile across the restarts these drivers make.
  if ((await page.evaluate(() => document.documentElement.lang)) !== "en-US") {
    await page.evaluate(() => localStorage.setItem("zcode-locale-preference", "en-US"));
    await page.reload();
    await page.waitForFunction(
      () =>
        document.documentElement.lang === "en-US" &&
        document.body.classList.contains("zcode-startup-ready") &&
        Boolean(document.querySelector('[data-workspace-shell="true"]')),
      null,
      { timeout: 180_000 },
    );
  }
  return { app, page, pid, pageErrors, consoleErrors };
}

async function shutdown(handle) {
  try {
    await handle.app.close();
  } catch {
    // fall through to the PID kill
  }
  killTree(handle.pid);
  await sleep(2_000);
}

// ── durable facts, read straight out of the profile ─────────────────────────
function readAutopilotCampaigns(profile) {
  const root = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "campaign.json");
    if (!fs.existsSync(file)) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      // half-written file from a killed run: skip, the next read will see it
    }
  }
  return out;
}

function readAuditCampaigns(profile) {
  const root = path.join(profile, ".zaicode", "v2", "zaicode-audits");
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "campaign.json");
    if (!fs.existsSync(file)) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      // ignore a half-written campaign
    }
  }
  return out;
}

function readAppLogs(profile) {
  const logsDir = path.join(profile, ".zaicode", "v2", "logs");
  if (!fs.existsSync(logsDir)) return "";
  return fs
    .readdirSync(logsDir)
    .filter((name) => name.endsWith(".log"))
    .map((name) => fs.readFileSync(path.join(logsDir, name), "utf8"))
    .join("\n");
}

/** True when a permission denial for Report writes shows up in the app's log. */
function deniedReportWrites(text) {
  return (text.match(/tool\.permission\.denied/gu) ?? []).length;
}

/**
 * The CLI-side JSONL log, which is where a tool call's own outcome is recorded.
 * The app log carries product events; a runtime tool rejection ("not found")
 * only ever appears here, so a check that reads the app log cannot see it.
 */
function readCliLogs(profile) {
  const dir = path.join(profile, ".zcode", "cli", "log");
  if (!fs.existsSync(dir)) return "";
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n");
}

/**
 * Which provider/model actually served each audit wave, straight from the
 * queue's own durable record.
 *
 * This is the harness's honesty gate. A fresh profile is not empty: the app
 * bootstraps its own SAIRoute router, which also offers a model called
 * SAIFREN, and the fallback pool would happily send a wave there -- a real
 * vendor call paid for by the operator, proving nothing about this ticket on a
 * disposable project. Every wave that runs must name the stub.
 */
function readWaveDispatch(profile) {
  const file = path.join(profile, ".zaicode", "v2", "tasks-index.sqlite");
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "select job_id as id, title, agent_id, actual_model_selection, audit_metadata_json from zaicode_jobs where title like 'A3 %'",
      )
      .all();
    return rows.map((row) => {
      let selection = null;
      try {
        selection = JSON.parse(row.actual_model_selection);
      } catch {
        selection = null;
      }
      let meta = {};
      try {
        meta = JSON.parse(row.audit_metadata_json) ?? {};
      } catch {
        meta = {};
      }
      return {
        jobId: row.id,
        title: row.title,
        providerId: selection?.providerId ?? null,
        modelId: selection?.modelId ?? null,
        campaignId: meta.campaignId ?? null,
        waveId: meta.waveId ?? null,
        attempt: meta.attempt ?? null,
      };
    });
  } finally {
    db.close();
  }
}

/** Waits for `predicate(campaigns)` to hold, polling the durable store. */
async function waitFor(profile, label, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readAutopilotCampaigns(profile);
    if (predicate(last)) return { ok: true, campaigns: last };
    await sleep(1_500);
  }
  return { ok: false, campaigns: last, label };
}

/**
 * Point the Auditor at the stub, the way the agent editor's model picker does.
 *
 * A fresh profile is NOT empty: at startup the app bootstraps its own SAIRoute
 * router, which also publishes a model called SAIFREN, and an auditor with no
 * pool borrows the fallback pool -- which prefers SAIRoute. Waves 2 and 3 of an
 * earlier attempt therefore reached a real vendor endpoint. An explicit
 * selection is resolved before that pool is ever consulted, so this pins every
 * wave to the stub and keeps the run honest and free.
 */
function pinAuditorToStub(profile) {
  const file = path.join(profile, ".zaicode", "v2", "tasks-index.sqlite");
  const fsMod = require("node:fs");
  const deadline = Date.now() + 120_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (fsMod.existsSync(file)) {
      const { DatabaseSync } = require("node:sqlite");
      let db = null;
      try {
        db = new DatabaseSync(file);
        db.exec("PRAGMA busy_timeout = 5000");
        const table = db
          .prepare("select name from sqlite_master where type = ? and name = ?")
          .get("table", "zaicode_agents");
        if (table) {
          const now = Date.now();
          const selection = JSON.stringify({ providerId: STUB_PROVIDER_ID, modelId: STUB_MODEL_ID });
          // Any auditor already there wins `ensureAuditAgent()`, so pin EVERY
          // auditor row rather than inserting a rival the service never reads.
          const existing = db
            .prepare("select agent_id from zaicode_agents where role = ?")
            .all("auditor");
          if (existing.length > 0) {
            db.prepare(
              `update zaicode_agents
                  set model_selection = ?, provider_ref = ?, model_ref = ?, tool_policy_json = ?, updated_at = ?
                where role = ?`,
            ).run(selection, STUB_PROVIDER_ID, STUB_MODEL_ID, JSON.stringify({ permissionMode: "plan" }), now, "auditor");
            return { ok: true, file, pinned: existing.length };
          }
          db.prepare(
            `insert into zaicode_agents (
               agent_id, name, role, instructions, enabled, model_selection, provider_ref,
               model_ref, reasoning_effort, tool_policy_json, backend, template_id, created_at, updated_at
             ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            "zaicode-agent:t427-auditor",
            "Auditor",
            "auditor",
            [
              "You are the ZAICODE Auditor.",
              "Inspect and verify; do not modify code. Report findings with file:line evidence,",
              "severity, and the exact check that was run.",
            ].join("\n"),
            1,
            selection,
            STUB_PROVIDER_ID,
            STUB_MODEL_ID,
            null,
            JSON.stringify({ permissionMode: "plan" }),
            "direct",
            "zaicode-template:auditor",
            now,
            now,
          );
          return { ok: true, file, pinned: 1 };
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      } finally {
        try {
          db?.close();
        } catch {
          // nothing to do
        }
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  return { ok: false, file, error: lastError ?? "the agents table never appeared" };
}

/** Opens the AUDITS page and returns the real autopilot panel. */
async function openAuditsTab(page) {
  const tab = page.locator('[data-zaicode-workspace-tab="audits"]').first();
  // The app starts on CHAT; the ZAICODE workspace (and with it the tab bar) is
  // reached from the sidebar. Without this the tab is simply not mounted.
  if ((await tab.count()) === 0 || !(await tab.isVisible().catch(() => false))) {
    const openZaicode = await zaicodeSidebarEntry(page, "zaicode-sidebar-open");
    await openZaicode.click({ timeout: 15_000 });
  }
  await tab.waitFor({ state: "visible", timeout: 60_000 });
  await tab.click({ timeout: 15_000 });
  const panel = page.locator("[data-zaicode-audit-autopilot]").first();
  await panel.waitFor({ state: "visible", timeout: 60_000 });
  return panel;
}

async function startUntilClean(page, projectPath) {
  const panel = await openAuditsTab(page);
  const mode = panel.locator("select").first();
  await mode.selectOption("UNTIL_CLEAN", { timeout: 15_000 });
  // The active workspace is pre-selected; make sure this project's own row is
  // checked rather than assuming which project the panel defaulted to.
  const label = panel.locator("label", { hasText: path.basename(projectPath) }).first();
  if ((await label.count()) > 0) {
    const box = label.locator('input[type="checkbox"]').first();
    if (!(await box.isChecked())) await box.check({ timeout: 10_000 });
  }
  const startButton = panel.locator("button", { hasText: /Start autopilot/u }).first();
  await startButton.click({ timeout: 15_000 });
  return panel;
}

async function clickCampaignButton(page, label, autopilotId) {
  // Scope to the ONE card: after the first campaign has converged, a panel-wide
  // locator matches two cards in DOM order and pauses whichever renders first --
  // which is the finished one, leaving the live campaign running.
  const scope = autopilotId
    ? page.locator(`[data-zaicode-autopilot-campaign-id="${autopilotId}"]`).first()
    : page.locator("[data-zaicode-autopilot-campaign]").first();
  const button = scope
    .locator("button", { hasText: new RegExp(`^\\s*${label}\\s*$`, "u") })
    .first();
  await button.click({ timeout: 15_000 });
}

/** The autopilot id of the live campaign, as the panel itself reports it. */
function liveAutopilotId(profile) {
  const live = readAutopilotCampaigns(profile).filter((campaign) => campaign.state === "RUNNING");
  return live[0]?.autopilotId ?? null;
}

async function main() {
  const result = {
    ticket: "T-427",
    startedAt: new Date().toISOString(),
    identity: readIdentity(executablePath),
    checks: {},
    observed: {},
    limits: [],
  };

  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t427-"));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T-427 disposable workspace\n");
  fs.writeFileSync(
    path.join(workspace, "index.js"),
    'export function add(left, right) {\n  return left + right;\n}\n',
  );
  result.profile = profile;
  result.workspace = workspace;

  // A stand-in SAIPEN root so `refreshGrant` can be shown to answer from the
  // engine's own state. The autopilot must still refuse to repair without a
  // persistent grant -- no grant is written here on purpose.
  const saipenDir = path.join(workspace, ".saipen");
  fs.mkdirSync(saipenDir, { recursive: true });
  fs.writeFileSync(
    path.join(saipenDir, "STATE.md"),
    ["saipen_home: V:\\nonexistent-saipen-home", "last_event: E-1", ""].join("\n"),
  );

  const stub = await startStubProvider({ askFirst: option("--proceed-fixture") !== undefined });
  result.stub = { baseUrl: stub.state.baseUrl, configFile: writeStubProviderConfig(profile, stub.state.baseUrl) };

  const handoff = { app: null, pid: 0 };
  try {
    // ---- run 1: one Start, then the until-clean chain ---------------------
    const first = await openApp(profile, workspace);
    handoff.app = first.app;
    handoff.pid = first.pid;
    result.pageErrors = first.pageErrors;
    result.consoleErrors = first.consoleErrors;
    const page = first.page;

    // Pin the Auditor before any Start, so no wave can borrow the app's own
    // SAIRoute pool.
    const pinned = pinAuditorToStub(profile);
    result.checks.auditorPinnedToStub = pinned.ok;
    assert.ok(pinned.ok, `the Auditor is pinned to the stub model (${pinned.error ?? "ok"})`);

    await startUntilClean(page, workspace);

    // One operator Start == exactly one durable campaign, and it must have
    // dispatched its first wave without waiting for an unrelated job.
    const started = await waitFor(profile, "a campaign exists", (all) => all.length === 1, 90_000);
    result.checks.oneCampaignPerStart = started.ok && started.campaigns.length === 1;
    assert.ok(result.checks.oneCampaignPerStart, "one operator Start creates exactly one campaign");

    const dispatched = await waitFor(
      profile,
      "iteration 1 dispatched",
      (all) => all[0]?.projects?.[0]?.campaignId != null,
      120_000,
    );
    result.checks.startDispatchesFirstIteration = dispatched.ok;
    assert.ok(
      result.checks.startDispatchesFirstIteration,
      "the Start itself puts iteration 1 on the queue instead of parking the campaign",
    );

    // A full Quick3 must finish: this is also the read-only auditor writing its
    // own report under plan mode, which is what every real campaign failed at.
    const firstClean = await waitFor(
      profile,
      "iteration 1 is clean",
      (all) => (all[0]?.projects?.[0]?.consecutiveClean ?? 0) >= 1,
      15 * 60_000,
    );
    assert.ok(firstClean.ok, "a full three-wave Quick3 completes and is recorded as clean");
    const afterFirst = firstClean.campaigns[0];
    const projectAfterFirst = afterFirst.projects[0];

    result.observed.iteration1 = {
      runId: projectAfterFirst.iterations[0]?.runId ?? null,
      sourceIdentity: projectAfterFirst.iterations[0]?.sourceIdentity ?? null,
      campaignId: projectAfterFirst.iterations[0]?.campaignId ?? null,
      outcome: projectAfterFirst.iterations[0]?.outcome ?? null,
      consecutiveClean: projectAfterFirst.consecutiveClean,
    };

    // The fresh audit is not a re-read of the old one: distinct campaign id,
    // distinct run identity, and it was opened by the same tick that closed
    // iteration 1.
    assert.ok(
      projectAfterFirst.iterations.length >= 2,
      "the clean iteration immediately opened a FRESH Quick3 instead of ending the run",
    );
    const second = projectAfterFirst.iterations[1];
    assert.notEqual(second.campaignId, projectAfterFirst.iterations[0].campaignId);
    assert.notEqual(second.runId, projectAfterFirst.iterations[0].runId);
    result.checks.freshIterationPerCleanAudit = true;
    result.observed.iteration2 = {
      runId: second.runId,
      sourceIdentity: second.sourceIdentity,
      campaignId: second.campaignId,
    };

    // Two consecutive clean iterations on distinct identities == CLEAN_VERIFIED.
    const verified = await waitFor(
      profile,
      "the campaign is CLEAN_VERIFIED",
      (all) => all[0]?.state === "CLEAN_VERIFIED",
      15 * 60_000,
    );
    assert.ok(verified.ok, "two consecutive clean iterations produce CLEAN_VERIFIED");
    result.checks.cleanVerifiedAfterTwoClean = true;
    const finalCampaign = verified.campaigns[0];
    const finalProject = finalCampaign.projects[0];
    result.observed.final = {
      state: finalCampaign.state,
      consecutiveClean: finalProject.consecutiveClean,
      iterations: finalProject.iterations.length,
      runIds: finalProject.iterations.map((iteration) => iteration.runId),
    };

    // The audit store proves the shipped pipeline actually produced three
    // validated waves per iteration; nothing here is inferred from UI text.
    const audits = readAuditCampaigns(profile);
    const completed = audits.filter((campaign) => campaign.status === "complete");
    result.observed.completedAudits = completed.length;
    result.observed.auditWaveDigests = completed.map((campaign) => ({
      runId: campaign.runId,
      waves: campaign.waves.map((wave) => ({
        waveId: wave.waveId,
        status: wave.status,
        resultSha256: wave.resultSha256,
      })),
      combined: campaign.combined?.sha256 ?? null,
    }));
    assert.ok(
      completed.length >= 2,
      "each iteration produced its own completed three-wave campaign (not one reused artifact)",
    );
    for (const campaign of completed) {
      assert.equal(campaign.waves.filter((wave) => wave.status === "complete").length, 3);
      assert.ok(campaign.combined?.sha256, "the combined handoff was synthesized from validated artifacts");
    }
    result.checks.twoDistinctCompletedQuick3Campaigns = true;

    // Honesty gate: every wave really ran on the stub. A wave that reached any
    // other provider would be the operator's real vendor quota spent on a
    // throw-away project, and would prove nothing about this ticket.
    const dispatches = readWaveDispatch(profile);
    const foreign = dispatches.filter((entry) => entry.providerId !== STUB_PROVIDER_ID);
    result.observed.waveDispatches = dispatches;
    assert.deepEqual(
      foreign,
      [],
      "every audit wave ran on the stub provider, never on the operator's own router",
    );
    assert.ok(dispatches.length >= 6, "at least two complete Quick3 campaigns ran (3 waves each)");
    result.checks.everyWaveRanOnStub = true;

    // The report writes were not denied: the exemption is what let them land.
    const logText = readAppLogs(profile);
    result.observed.denialEvents = deniedReportWrites(logText);
    assert.ok(
      !/mode\.plan\.nonReadOnly/u.test(logText),
      "no audit report write was refused by plan mode in the shipped app",
    );
    result.checks.auditorReportWriteAllowed = true;

    // ---- T-429: the exact "Proceed?" regression ---------------------------
    // The stub asked the operator's question on every wave and the waves STILL
    // completed. That is the whole distinction: a hidden dialog would leave the
    // runtime waiting, while a wave that never receives the tool goes on to
    // write its artifact. Both halves are asserted, so neither can be inferred
    // from the other.
    if (option("--proceed-fixture") !== undefined) {
      const askedWaves = stub.state.requests.filter((entry) => entry.isAuditWave && entry.alreadyAsked);
      result.observed.askFirstRequests = askedWaves.length;
      assert.ok(askedWaves.length > 0, "the fixture really emitted AskUserQuestion during a wave");
      // The decisive pair. The tool is absent from the audit job's table, so the
      // runtime rejects the call (never opening a dialog); and the wave still
      // wrote and validated its report afterwards. A hidden dialog would leave
      // the runtime waiting and produce neither of these.
      const cliLogs = readCliLogs(profile);
      result.observed.askUserQuestionRejected = /tool\.call\.not_found/u.test(cliLogs);
      assert.ok(
        result.observed.askUserQuestionRejected,
        "the shipped runtime refused the audit-scoped AskUserQuestion call",
      );
      assert.equal(
        /tool\.permission\.resolved[^\n]*AskUserQuestion/u.test(cliLogs),
        false,
        "no operator permission prompt was raised for AskUserQuestion inside an audit wave",
      );
      assert.ok(
        completed.length >= 1,
        "a wave that asked Proceed? still finished its report with no operator answer",
      );
      result.checks.routineQuestionCannotBlockWave = true;
      result.limits.push(
        "The stub answers a rejected tool with the report on the next turn; a real model's next turn is its own behaviour, though the prompt states the rule.",
      );
    }

    // ---- Pause / Resume on a new campaign --------------------------------
    // Hold the next wave answer so the second campaign is still mid-iteration
    // when Pause is clicked. Without this the stub finishes both clean audits
    // in seconds and there is nothing live left to pause -- a harness artifact,
    // not a product result.
    stub.state.hold(stub.state.answered + 1);
    await startUntilClean(page, workspace);
    const paused = await waitFor(
      profile,
      "a second campaign exists",
      (all) => all.filter((campaign) => campaign.state === "RUNNING").length >= 1 && all.length === 2,
      90_000,
    );
    assert.ok(paused.ok, "a second operator Start creates its own campaign");

    const liveId = liveAutopilotId(profile);
    assert.ok(liveId, "the live campaign is identifiable");
    await clickCampaignButton(page, "Pause", liveId);
    const isPaused = await waitFor(
      profile,
      "the campaign is paused",
      (all) => all.some((campaign) => campaign.autopilotId === liveId && campaign.state === "PAUSED"),
      60_000,
    );
    assert.ok(isPaused.ok, "Pause is recorded on the durable campaign");
    result.checks.pauseStopsDispatch = true;

    await clickCampaignButton(page, "Resume", liveId);
    const isResumed = await waitFor(
      profile,
      "the campaign is running again",
      (all) =>
        all.some(
          (campaign) =>
            campaign.autopilotId === liveId && ["RUNNING", "CLEAN_VERIFIED"].includes(campaign.state),
        ),
      60_000,
    );
    assert.ok(isResumed.ok, "Resume continues the same campaign");
    result.checks.resumeContinues = true;
    // Let the held wave finish so the campaign is genuinely running again.
    stub.state.release();

    // ---- restart: durable resume, no duplicate dispatch ------------------
    const beforeRestart = readAutopilotCampaigns(profile);
    await shutdown({ app: first.app, pid: first.pid });
    handoff.app = null;
    handoff.pid = 0;

    const restarted = await openApp(profile, workspace);
    handoff.app = restarted.app;
    handoff.pid = restarted.pid;
    const panel = await openAuditsTab(restarted.page);
    await panel.waitFor({ state: "visible", timeout: 60_000 });

    const afterRestart = await waitFor(
      profile,
      "the durable record survives the restart",
      () => readAutopilotCampaigns(profile).length === beforeRestart.length,
      90_000,
    );
    assert.ok(afterRestart.ok, "the campaigns are read back after a cold restart");

    // A restart may legitimately observe a finished iteration and open the next
    // one. What it must never do is dispatch a wave twice for one iteration, so
    // the assertion is on the queue's own identity: one job per (campaign, wave,
    // attempt), and no iteration carrying more than one job for a wave.
    const jobsAfterRestart = readWaveDispatch(profile);
    const perWave = new Map();
    for (const job of jobsAfterRestart) {
      const key = `${job.campaignId}/${job.waveId}/attempt-${job.attempt}`;
      perWave.set(key, (perWave.get(key) ?? 0) + 1);
    }
    const duplicatedWaves = [...perWave.entries()].filter(([, count]) => count > 1);
    assert.deepEqual(duplicatedWaves, [], "a restart re-dispatches no wave that already had a job");
    result.checks.restartResumesWithoutDuplicate = true;
    result.observed.restart = {
      campaignsBefore: beforeRestart.length,
      campaignsAfter: afterRestart.campaigns.length,
      waveJobKeys: perWave.size,
    };

    // ---- Stop ------------------------------------------------------------
    // Target the campaign this run has been driving, not whichever card happens
    // to render first: by now a converged campaign exists too, and a panel-wide
    // locator clicks that one and leaves the live campaign running.
    const stopCampaign = readAutopilotCampaigns(profile).find(
      (campaign) => campaign.autopilotId === liveId,
    );
    assert.ok(stopCampaign, "the campaign driven by this run survived the restart");
    assert.notEqual(stopCampaign.state, "STOPPED", "Stop is exercised on a campaign that is not already stopped");
    await clickCampaignButton(restarted.page, "Stop", liveId);
    // Stop moves a campaign out of any state except STOPPED, so the assertion
    // must be "this campaign is STOPPED now", not "some campaign looks stopped".
    const stopped = await waitFor(
      profile,
      "the live campaign is stopped",
      (all) => all.some((campaign) => campaign.autopilotId === liveId && campaign.state === "STOPPED"),
      60_000,
    );
    assert.ok(stopped.ok, "Stop is recorded on the durable campaign");
    result.checks.stopRecorded = true;

    // Final honesty sweep over EVERY wave job this run produced, including the
    // ones dispatched after Pause/Resume. The earlier gate runs before that
    // campaign exists, so on its own it would not notice a wave that escaped to
    // the operator's real router during the second campaign.
    //
    // A job with no recorded selection was queued but never picked up (Stop
    // cancelled the iteration first); it ran nowhere, so it cannot have cost
    // vendor quota. Only jobs that actually dispatched carry a provider.
    const allDispatches = readWaveDispatch(profile);
    const dispatchedWaves = allDispatches.filter((entry) => entry.providerId !== null);
    const undispatchedWaves = allDispatches.filter((entry) => entry.providerId === null);
    const foreignLate = dispatchedWaves.filter((entry) => entry.providerId !== STUB_PROVIDER_ID);
    result.observed.allWaveDispatches = {
      total: allDispatches.length,
      dispatched: dispatchedWaves.length,
      neverPickedUp: undispatchedWaves.length,
      campaigns: new Set(allDispatches.map((entry) => entry.campaignId)).size,
    };
    assert.deepEqual(foreignLate, [], "no wave at any point ran outside the stub provider");
    assert.ok(
      new Set(allDispatches.map((entry) => entry.campaignId)).size >= 2,
      "the whole run spans at least two distinct audit campaigns",
    );

    result.pageErrorsAfterRestart = restarted.pageErrors;
    result.consoleErrorsAfterRestart = restarted.consoleErrors;
    result.finishedAt = new Date().toISOString();
    result.pass = Object.values(result.checks).every(Boolean);
    assert.ok(result.pass, "every T-427 acceptance check passed");
  } finally {
    if (handoff.app || handoff.pid) await shutdown({ app: handoff.app, pid: handoff.pid });
    stub.server.close();
    fs.writeFileSync(receiptPath, JSON.stringify(result, null, 2));
  }

  console.log(`PASS T-427 audit autopilot -> ${receiptPath}`);
}

module.exports = {
  currentAuditWave,
  textOf,
  wholeCompletion,
  PROJECT_NAME,
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  profileEnv,
  readAuditCampaigns,
  readAutopilotCampaigns,
  readWaveDispatch,
  shutdown,
  startStubProvider,
  waitFor,
  writeStubProviderConfig,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  });
}
