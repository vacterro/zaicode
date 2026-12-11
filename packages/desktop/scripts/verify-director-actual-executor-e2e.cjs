// Packaged ACTUAL-EXECUTOR Director acceptance (SAIHANDOFF MODE 2 QUALITY MAX §19-§20).
//
//   node packages/desktop/scripts/verify-director-actual-executor-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--keep]
//
// Unlike verify-director-remediation-e2e.cjs (state-machine fixture), this driver
// never repairs source or mints receipts from strings. The fixture driver
// settles a correlated SAIPEN handoff after observing the genuine executor reply:
//
//   - The executor is a REAL product session. The loopback stub provider only
//     scripts model replies; every file change happens through the packaged
//     CLI's own Write/Bash tool path, and every regression run is executed by
//     that same tool path inside the session.
//   - The Director's supervisory consults, the A3/Quick3 wave audits and the
//     corrective SAIHANDOFF deliveries all run through the packaged Host.
//   - Trusted TEST_EXECUTION/BUILD receipts are written by this driver in its
//     Host-runner role only after it INDEPENDENTLY re-ran the regression and a
//     syntax build check for the observed revision, with the real command and
//     exit code recorded. The executor publishes its own workspace claim
//     through its Write tool; the driver never writes the claim.
//
// Classification: loopback provider, genuine product model/tool execution and
// controlled SAIPEN fixture settlement.
//
// Negative control: a second run with --negative-control launches the same
// product with an executor that answers without performing any repair; the
// source must stay broken and the campaign must NOT converge CLEAN_VERIFIED.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  readAutopilotCampaigns,
  readAuditCampaigns,
  readWaveDispatch,
  shutdown,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");

const PROJECT_NAME = "ActualExecutorRepo";
const NEW_WORK_TASK = "Add multiply(a, b) to calc.js returning a * b. Report when done.";
const multiplyRegression = "import assert from 'node:assert/strict'; import { multiply } from './calc.js'; " +
  "assert.equal(multiply(-3, 4), -12); assert.equal(multiply(0, 7), 0); assert.equal(multiply(1.5, 2), 3);";
const freshTests = ["--input-type=module", "-e", "await import('./calc.test.mjs'); " + multiplyRegression];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const negativeControl = process.argv.includes("--negative-control");
// §14-A negative control: the stub audit files ONLY a fictional defect that
// is not present in the source. The controlled executor's semantic target
// matching must refuse that corrective instruction; the source must stay
// untouched and the campaign must never converge on a refused instruction.
const wrongInstruction = process.argv.includes("--negative-wrong-instruction");
// §14 DIRECT REVIEW scenario: while the seeded add() defect exists, the stub
// Director proposes REQUEST_FOCUSED_VERIFICATION for that operator instead of
// a full A3 campaign. The campaign must run one read-only direct review lane,
// deliver its corrective handoff, and only the post-repair convergence round
// may schedule the ordinary A3 waves. Receipt asserts the direct review ran
// before any wave job and that the finding entered the ledger as direct:CORE-1.
const DIRECT_REVIEW = process.argv.includes("--direct-review");
const MIXED_REVIEW = option("--mixed-review");
const DIRECT_CONVERGENCE = DIRECT_REVIEW || Boolean(MIXED_REVIEW);
// The independent Director model. Default: the LIVE TokenRouter deepseek model
// (operator's appointment); --stub-director reverts to the controlled stub for
// pure-loopback runs. Executor turns and A3 audit waves stay on the stub either
// way: the scenario's scripted, state-truthful harness layer.
const STUB_DIRECTOR = process.argv.includes("--stub-director");
// Handoff §7: the stub acceptance must not prove model separation with one model
// for every role. This flag serves a second controlled model id from the same
// loopback provider and appoints it as the Director model, so the receipt can
// prove the supervisory lane used the configured Director identity while the
// executor lane stayed on the executor stub model.
const DISTINCT_DIRECTOR_MODEL = process.argv.includes("--distinct-director-model");
const DISTINCT_DIRECTOR_MODEL_ID = `${STUB_MODEL_ID}-DIRECTOR`;
const DIRECTOR_MODEL_OPTION = STUB_DIRECTOR
  ? `${STUB_PROVIDER_ID}/${DISTINCT_DIRECTOR_MODEL ? DISTINCT_DIRECTOR_MODEL_ID : STUB_MODEL_ID}`
  : "TokenRouter/deepseek/deepseek-v4.1-flash-1017-free";
const TOKENROUTER_BASE_URL = "https://api.tokenrouter.com/v1";
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptPath = option("--receipt") ?? path.join(
  path.dirname(executablePath),
  wrongInstruction
    ? "director-actual-executor-wrong-instruction.json"
    : negativeControl
      ? "director-actual-executor-negative-control.json"
      : DIRECT_REVIEW
        ? "director-actual-executor-direct-review.json"
        : "director-actual-executor-e2e.json",
);

const SOURCE_IDENTITY_MODULE = path.resolve(__dirname, "../../shared/dist/node/workspaceSourceIdentity.js");
const sourceIdentityOf = async (cwd) => {
  const { collectWorkspaceSourceIdentity } = await import(pathToFileURL(SOURCE_IDENTITY_MODULE).href);
  const identity = await collectWorkspaceSourceIdentity(cwd);
  if (!identity.identity) return `no-git:${cwd}`;
  return identity.authoritative ? identity.identity : `partial:${identity.identity}`;
};

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Register the live independent Director provider (operator-appointed
 * TokenRouter deepseek) alongside the controlled stub. The key never lives in
 * this file: it comes from --director-api-key or TOKENROUTER_API_KEY.
 */
function writeDirectorProviderConfig(profile, apiKey) {
  const file = path.join(profile, ".zaicode", "v2", "config.json");
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  config.provider ??= {};
  config.provider.TokenRouter = {
    id: "TokenRouter",
    name: "TokenRouter",
    kind: "openai-compatible",
    apiFormat: "openai-chat-completions",
    apiKeyRequired: true,
    source: "custom",
    enabled: true,
    options: { baseURL: TOKENROUTER_BASE_URL, apiKey },
    models: {
      "deepseek/deepseek-v4.1-flash-1017-free": {
        id: "deepseek/deepseek-v4.1-flash-1017-free",
        name: "deepseek-v4.1-flash-1017-free",
        attachment: false,
        tool_call: true,
        limit: { context: 131072, output: 8192 },
        modalities: { input: ["text"], output: ["text"] },
        kinds: ["openai-compatible"],
        defaultKind: "openai-compatible",
      },
    },
  };
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

const BROKEN_ADD = "export function add(a, b) { return a - b; }\nexport function divide(a, b) { return a / b; }\n";
const TEST_FILE = [
  "import assert from 'node:assert/strict';",
  "import { add, divide } from './calc.js';",
  "import test from 'node:test';",
  "test('add sums', () => { assert.equal(add(2, 3), 5); });",
  "test('divide guards zero', () => { assert.throws(() => divide(1, 0), RangeError); });",
  "",
].join("\n");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function initWorkspace(profile) {
  const dir = path.join(profile, PROJECT_NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "calc.test.mjs"), TEST_FILE, "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "# actual-executor disposable project\n", "utf8");
  fs.writeFileSync(path.join(dir, ".gitignore"), "/.zaicode/director-verification.json\n/.saipen/audit/\n", "utf8");
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "actual-executor-e2e@local.invalid"]);
  git(dir, ["config", "user.name", "Actual Executor E2E"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "operator test-only fixture (executor will implement calc.js)"]);
  return dir;
}

/** Disposable fixture SAIPEN launcher (never touches real user SAIPEN). */
function installFixtureSaipen(profile, project) {
  const home = path.join(profile, "fixture-saipen");
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const layersFile = path.join(home, "layers.json");
  fs.writeFileSync(layersFile, JSON.stringify({ nextLayer: 1, layers: [] }, null, 2));
  const cliScript = path.join(binDir, "saipen-fixture.cjs");
  fs.writeFileSync(
    cliScript,
    [
      'const crypto = require("node:crypto"), fs = require("node:fs");',
      `const layersFile = ${JSON.stringify(layersFile)}, args = process.argv.slice(2);`,
      "const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };",
      'if (args[0] === "status") {',
      '  console.log(JSON.stringify({ ok: true, recovery_pending: false, recovery_conflict: false, board_errors: [], log_tail_event: 1, authority_until: "goal_complete", authority_source: "E-1", goal_authority: { state: "persistent_verified", checkpoint_due: false, detail: "disposable fixture grant" } }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "audit" && args[1] === "enqueue") {',
      '  const body = fs.readFileSync(flag("--file"), "utf8"), opId = flag("--operation-id") || "op";',
      '  const sha = crypto.createHash("sha256").update(body, "utf8").digest("hex");',
      '  const st = JSON.parse(fs.readFileSync(layersFile, "utf8"));',
      "  let e = st.layers.find((l) => l.opId === opId);",
      '  if (!e) { const layer = st.nextLayer++; e = { opId, layer, rel: `.saipen/audit/${layer}.md`, sha256: sha, state: "ACTIVE", work: "T-1" }; st.layers.push(e); fs.writeFileSync(layersFile, JSON.stringify(st, null, 2)); }',
      '  console.log(JSON.stringify({ ok: true, layer: e.layer, rel: e.rel, sha256: e.sha256, present: true, idempotent: false }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "audit" && args[1] === "status") {',
      '  const st = JSON.parse(fs.readFileSync(layersFile, "utf8"));',
      '  const pending = st.layers.filter((l) => l.state !== "CLOSED_PENDING_DELETE").map((l) => ({ path: l.rel, state: l.state, work: l.work }));',
      '  const closed = st.layers.filter((l) => l.state === "CLOSED_PENDING_DELETE").map((l) => l.rel);',
      '  console.log(JSON.stringify({ ok: true, clean: pending.length === 0, pending, closed_pending_delete: closed, orphans: [] }));',
      "  process.exit(0);",
      "}",
      'if (args[0] === "collect") {',
      '  const st = JSON.parse(fs.readFileSync(layersFile, "utf8"));',
      '  console.log(JSON.stringify({ ok: true, consumed: 0 }));',
      "  process.exit(0);",
      "}",
      'console.log(JSON.stringify({ ok: false, detail: "unsupported fixture command" })); process.exit(1);',
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(binDir, "saipen.cmd"), `@echo off\r\n"${process.execPath}" "${cliScript}" %*\r\n`, "utf8");
  fs.mkdirSync(path.join(project, ".saipen"), { recursive: true });
  fs.writeFileSync(path.join(project, ".saipen", "STATE.md"), `saipen_home: "${home}"\nlast_event: 1\ngoal_ingress: "goal-0123456789abcdef"\n`, "utf8");
  return { home, layersFile };
}

/**
 * Loopback provider that scripts the model side of a REAL product run:
 * supervisory consults, state-truthful A3 wave reports and executor turns whose
 * repairs happen through the product's own Write/Bash tools.
 */
function startActualExecutorStub({
  workspace,
  refuseRepairs,
  wrongInstruction,
  // Bootstrap acceptance reuses this stub with DIRECTOR ON as the only
  // operator action: the first handoff arrives in a freshly CREATED session,
  // so it must Read the existing file before the product will accept a Write.
  directConvergence = DIRECT_CONVERGENCE,
  readBeforeWrite = false,
  // Long-horizon soak: a sequence of genuine operator tasks, each performed
  // through the executor's own tools. Empty = the legacy single multiply task.
  newWorkTasks = [],
  maxNewWorkRequests = 9,
  // Several projects share one campaign receipts directory; their claims must
  // name distinct receipts or the last writer wins and siblings stay
  // unverifiable. Off by default so the single-project fixtures keep test-r2.
  workspaceReceiptRefs = false,
  // T-768: hold the FIRST read-only review's model answer so the driver can
  // cold-restart the packaged app while that review is genuinely in flight.
  delayFirstAuditMs = 0,
}) {
  const state = { port: 0, baseUrl: "", answered: 0, executorRequests: 0, newWorkRequests: 0, toolCalls: [], textAnswers: [], requests: [], delayedFirstAudit: false };
  const firstExecution = Promise.withResolvers();
  const releaseInitialTurn = Promise.withResolvers();
  // Multi-project soak: every project line the Host sends names its absolute
  // workspace, so the stub resolves the target per request instead of assuming
  // one workspace. A single-project run resolves to the same path as before.
  const projectPathIn = (text) => /Project:\*{0,2}\s*[^(]+\(([^)\r\n]+)\)/u.exec(text)?.[1]?.trim() ?? null;
  const resolveWorkspacePath = (messages, fallbackText = "") => {
    for (const message of [...messages].reverse()) {
      const hit = projectPathIn(fallbackText) ??
        projectPathIn(typeof message?.content === "string" ? message.content : "");
      if (hit && fs.existsSync(hit)) return hit;
    }
    return workspace;
  };
  const calcPathFor = (ws) => path.join(ws, "calc.js");
  const claimPathFor = (ws) => path.join(ws, ".zaicode", "director-verification.json");
  const readCalcFor = (ws) => {
    try {
      return fs.readFileSync(calcPathFor(ws), "utf8");
    } catch {
      return null;
    }
  };
  const calcPath = calcPathFor(workspace);
  const claimPath = claimPathFor(workspace);
  const readCalc = () => readCalcFor(workspace);
  // The campaign attaches project.verificationReceipt only when a clean
  // conclusion runs, so a pre-convergence consult context renders
  // "Verification receipt: none" even though the executor already published a
  // verified claim for the current source. The on-disk claim is the truthful
  // evidence an independent Director would weigh.
  const readVerificationClaim = (ws = workspace) => {
    try {
      const claim = JSON.parse(fs.readFileSync(claimPathFor(ws), "utf8"));
      return claim && claim.testsPassed === true && claim.buildMatches === true ? claim : null;
    } catch {
      return null;
    }
  };

  const buildReport = (prompt, inspectedCode) => {
    const reportPath = /Write the report to this exact file[^:]*:\s*\n\s*(\S+)/u.exec(prompt)?.[1] ?? null;
    const runId = /- Run id:\s*(\S+)/u.exec(prompt)?.[1] ?? "";
    const project = /- Project:\s*([^\s(]+)/u.exec(prompt)?.[1] ?? "";
    const predecessor = /predecessor artifact sha256 `([0-9a-f]{64})`/u.exec(prompt)?.[1] ?? null;
    const isCore = prompt.includes("STATUS: AUDIT_CORE: COMPLETE");
    const isSecond = prompt.includes("STATUS: SECOND_WAVE: COMPLETE");
    const wave = isCore ? "core" : isSecond ? "second" : "performance";
    const direct = prompt.includes("# DIRECT REVIEW (read-only)");
    const code = direct ? inspectedCode : readCalcFor(resolveWorkspacePath([], prompt));
    const lines = [`# ${project} -- ${wave} audit`, "", `Project: ${project}`, `Run id: ${runId}`, ...(predecessor ? [`Predecessor artifact sha256: ${predecessor}`] : []), ""];
    if (wave === "core") {
      lines.push("CORE_DONE_WHEN: inspected shipped sources and verified defects with line evidence.");
      if (wrongInstruction && !state.refusedWrongHandoff) {
        // §14-A negative control: file ONLY a defect that does not exist in
        // the audited source. The corrective instruction derived from it must
        // be refused by the controlled executor's semantic target matching.
        lines.push(
          "",
          "## CORE-3 README usage table is misaligned",
          "- **EVIDENCE**: README.md:6 the usage table's column separators do not line up.",
          "- **DEFECT**: The README usage table renders with broken column alignment.",
          "- **REPAIR**: Re-align the README table column separators.",
          "- **VERIFY**: Inspect the README table rendering.",
        );
      } else if (code && code.includes("a - b")) {
        lines.push("", "## CORE-1 Addition returns difference instead of sum", "- **EVIDENCE**: calc.js:1 `add(a, b) => a - b`.", "- **DEFECT**: Subtraction used instead of addition; calc.test.mjs 'add sums' fails.", "- **REPAIR**: Change `a - b` to `a + b` in calc.js.", "- **VERIFY**: Run `node --test calc.test.mjs`.");
      } else if (code && !code.includes("b === 0")) {
        lines.push("", "## CORE-2 Divide lacks zero guard", "- **EVIDENCE**: calc.js divide(a, b) returns a / b without a zero check.", "- **DEFECT**: divide(1, 0) returns Infinity instead of throwing; calc.test.mjs 'divide guards zero' fails.", "- **REPAIR**: Throw RangeError when b === 0.", "- **VERIFY**: Run `node --test calc.test.mjs`.");
      } else if (code) {
        lines.push("", "NO VERIFIED CORE DEFECTS.");
      } else {
        lines.push("", "NO VERIFIED CORE DEFECTS.");
      }
    } else if (wave === "second") {
      lines.push("SECOND_WAVE_DONE_WHEN: checked lifecycle and boundaries.", "", "NO NEW VERIFIED SECOND-WAVE DEFECTS.");
    } else {
      lines.push("PERFORMANCE_DONE_WHEN: checked hot paths.", "", "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.");
    }
    if (direct && code) {
      for (const [, id, title] of prompt.matchAll(/^- Prior finding (\S+): (.+)$/gm)) {
        if (title.includes("Addition returns difference") && code.includes("a + b")) {
          lines.push(`PRIOR_FINDING ${id} CONFIRMED_FIXED: calc.js:1 add(a, b) now returns a + b.`);
        } else if (title.includes("Divide lacks zero guard") && code.includes("b === 0")) {
          lines.push(`PRIOR_FINDING ${id} CONFIRMED_FIXED: calc.js:2 divide(a, b) throws RangeError before division by zero.`);
        }
      }
      for (const [, index, requirement] of prompt.matchAll(/^- Requirement (\d+): (.+)$/gm)) {
        const soakTask = newWorkTasks.find((entry) => entry.symbol !== "multiply" &&
          new RegExp(`\\b${entry.symbol}\\b`, "iu").test(requirement));
        if (soakTask) {
          if (code.includes(`export function ${soakTask.symbol}`)) {
            // Coverage evidence must cite an inspected file WITH a line, or the
            // artifact gate treats the requirement as unverified.
            const lineNumber = code.split(/\r?\n/).findIndex((line) => line.includes(`export function ${soakTask.symbol}`)) + 1;
            lines.push(`VERIFIED_REQUIREMENT ${index}: calc.js:${lineNumber > 0 ? lineNumber : 1} ${soakTask.symbol}(...) is implemented in the shipped source.`);
          }
          continue;
        }
        if (/multiply/i.test(requirement)) {
          if (code.includes("return a * b;")) lines.push(`VERIFIED_REQUIREMENT ${index}: calc.js:3 multiply(a, b) returns a * b.`);
        } else if (/add|divid|operator/i.test(requirement) && code.includes("a + b") && code.includes("b === 0")) {
          lines.push(`VERIFIED_REQUIREMENT ${index}: calc.js:1 adds its inputs and calc.js:2 guards division by zero.`);
        }
      }
    }
    lines.push("", isCore ? "STATUS: AUDIT_CORE: COMPLETE" : isSecond ? "STATUS: SECOND_WAVE: COMPLETE" : "STATUS: PERFORMANCE: COMPLETE");
    return { reportPath, body: lines.join("\n") };
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      (async () => {
        let parsed = null;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          parsed = null;
        }
        const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
        const isSupervisory = messages.some(
          (m) => typeof m?.content === "string" && m.content.includes("independent AI Director supervising software engineering projects"),
        );
        const userText = (content) => Array.isArray(content)
          ? content.filter((part) => part.type === "text").map((part) => part.text).join("\n") : String(content ?? "");
        const userIndex = messages.findLastIndex((message) => message.role === "user");
        const delivered = userText(messages[userIndex]?.content);
        const ws = resolveWorkspacePath(messages, delivered);
        const waveIndex = messages.findLastIndex((message) =>
          message.role === "user" && userText(message.content).includes("Write the report to this exact file"));
        const isAuditWave = waveIndex >= 0;
        // The current artifact header precedes any embedded historical handoff.
        // The delivery footer can also occur in history, so it is only a fallback.
        const handoffId = /^- \*\*Handoff ID:\*\* (\S+)\s*$/m.exec(delivered)?.[1] ??
          [...delivered.matchAll(/^Handoff Artifact ID: (\S+)\s*$/gm)].at(-1)?.[1];
        const lastHandoff = handoffId ? userIndex : undefined;
        // 重启后注入的上下文可能排在真实输入之后。只匹配夹具发出的完整任务行，避免把审计引用当作新任务。
        const isNewWorkLine = (text) => newWorkTasks.length > 0
          ? newWorkTasks.some((task) => text.split(/\r?\n/).some((line) => line.trim() === task.text))
          : text.split(/\r?\n/).some((line) => line.trim() === NEW_WORK_TASK);
        const newWorkIndex = messages.findLastIndex((message) => message.role === "user" &&
          isNewWorkLine(userText(message.content)));

        const streaming = parsed?.stream === true;
        state.requests.push({ at: Date.now(), kind: isSupervisory ? "supervisory" : isAuditWave ? "audit" : "executor" });
        if (streaming) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const chunk = (p) => res.write(`data: ${JSON.stringify(p)}\n\n`);
        const base = { id: `chatcmpl-act-${state.answered++}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: STUB_MODEL_ID };
        const textAnswer = (content) => {
          state.textAnswers.push(content);
          if (!streaming) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              ...base, object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }));
            return;
          }
          chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          res.write("data: [DONE]\n\n");
          res.end();
        };
        const toolAnswer = (name, args) => {
          state.toolCalls.push({ name, args });
          chunk({
            ...base,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_act_${state.answered}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
                finish_reason: null,
              },
            ],
          });
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
        };

        if (isSupervisory) {
          // A truthful independent Director concludes instead of re-auditing a
          // converged revision forever: once the context shows two clean
          // passes on the CURRENT source with verified test/build receipts and
          // no unresolved findings, propose persistent watching. Everything
          // else still gets an independent full audit. Without this the
          // campaign honors every REQUEST_FULL_A3 on an already-clean source
          // until the model budget dies, and scenario step 19 is unreachable.
          const promptText = messages.map((m) => String(m?.content ?? "")).join("\n");
          const clean = Number(/consecutiveClean=(\d+)\//.exec(promptText)?.[1] ?? 0);
          const unresolved = Number(/Unresolved findings \((\d+)\)/.exec(promptText)?.[1] ?? 1);
          const receiptSrc = /Verification receipt: src=([^,]+), tests=true, build=true/.exec(promptText)?.[1] ??
            readVerificationClaim(ws)?.sourceIdentity ?? null;
          const currentSrc = /Current source identity: (\S+)/.exec(promptText)?.[1];
          if (!process.argv.includes("--always-audit") && clean >= 2 && unresolved === 0 && receiptSrc && currentSrc && receiptSrc === currentSrc) {
            textAnswer(JSON.stringify({
              action: "ENTER_WATCHING",
              rationale: "Actual-executor fixture Director: the current revision passed two independent clean audits with verified test and build evidence.",
              evidenceRefs: ["actual-executor-watching"],
              directive: null,
              verificationScope: null,
              strategyChange: null,
            }));
            return;
          }
          const currentCode = readCalcFor(ws);
          const needsInitialA3 = MIXED_REVIEW && currentCode?.includes("a - b");
          const tryNarrowFirst = needsInitialA3 && MIXED_REVIEW === "direct-a3" &&
            !promptText.includes("objective coverage or finding verification is incomplete");
          if (directConvergence && currentCode !== null && (!needsInitialA3 || tryNarrowFirst)) {
            // §14 DIRECT REVIEW (full zero-A3 scenario): the Director keeps
            // choosing the focused read-only lane -- while defects exist AND
            // for the clean convergence passes -- so the canonical conclusion
            // must rest on direct-review evidence alone. If the product falls
            // back to a full A3 campaign anywhere, the wave-set assertion at
            // the end fails.
            textAnswer(JSON.stringify({
              action: "REQUEST_FOCUSED_VERIFICATION",
              rationale: "Actual-executor fixture Director: one focused read-only review of the seeded operators replaces a full A3 campaign for this round.",
              evidenceRefs: ["actual-executor-direct-review"],
              directive: null,
              verificationScope: tryNarrowFirst
                ? "Inspect README.md only. Record which objective evidence this documentation cannot establish."
                : "Verify the requested operators in calc.js, including multiply when it is the current objective. Confirm actual defects and the outcome of prior corrections.",
              strategyChange: null,
            }));
            return;
          }
          const payload = {
            action: "REQUEST_FULL_A3",
            rationale: "Actual-executor fixture Director: an independent full audit of the current revision is required.",
            evidenceRefs: ["actual-executor-supervisory"],
            directive: null,
            verificationScope: null,
            strategyChange: null,
          };
          textAnswer(JSON.stringify(payload));
          return;
        }

        if (newWorkIndex > waveIndex) {
          state.executorRequests += 1;
          state.newWorkRequests += 1;
          const taskMessages = messages.slice(newWorkIndex + 1);
          const called = (name) => taskMessages.some((message) => message.tool_calls?.some((call) => call.function?.name === name));
          const code = readCalcFor(ws);
          const soakTask = newWorkTasks.find((task) => userText(messages[newWorkIndex]?.content).includes(task.text)) ?? null;
          const symbol = soakTask?.symbol ?? "multiply";
          const impl = soakTask?.impl ?? "export function multiply(a, b) { return a * b; }\n";
          const marker = soakTask ? `fresh task verified: ${soakTask.symbol}` : "fresh multiplication verified";
          const taskCriteria = soakTask ? soakTask.text : NEW_WORK_TASK;
          // 新会话没有之前的文件读取记录。先用真实 Read 取得写入资格，失败时停止本轮。
          if (state.newWorkRequests > maxNewWorkRequests || !code) {
            textAnswer(`Could not finish the new ${symbol} task.`);
          } else if (!called("Read")) {
            toolAnswer("Read", { file_path: calcPathFor(ws) });
          } else if (!called("Write")) {
            toolAnswer("Write", { file_path: calcPathFor(ws), content: `${code}${impl}` });
          } else if (!code.includes(`export function ${symbol}`)) {
            textAnswer(`Could not write ${symbol} in calc.js.`);
          } else if (!called("Bash")) {
            toolAnswer("Bash", { command: `node --input-type=module -e "${multiplyRegression} console.log('${marker}')" && node --test calc.test.mjs && node --check calc.js` });
          } else if (taskMessages.some((message) => message.role === "tool" && userText(message.content).includes(marker))) {
            const claim = readVerificationClaim(ws);
            const sourceIdentity = await sourceIdentityOf(ws);
            const claimSettled = soakTask
              ? claim?.sourceIdentity === sourceIdentity && (claim.verifiedCriteria ?? []).includes(taskCriteria)
              : claim?.sourceIdentity === sourceIdentity && claim.testReceiptRef === "test-r3";
            if (claimSettled) {
              textAnswer(soakTask ? `Implemented ${symbol} in calc.js.` : "Implemented multiply(a, b) in calc.js.");
            } else if (!taskMessages.some((message) => message.tool_calls?.some((call) =>
              call.function?.name === "Read" && String(call.function.arguments).includes("director-verification.json")))) {
              toolAnswer("Read", { file_path: claimPathFor(ws) });
            } else {
              toolAnswer("Write", { file_path: claimPathFor(ws), content: JSON.stringify({
                sourceIdentity, workType: "IMPLEMENTATION_WORK", testsPassed: true, buildMatches: true,
                testReceiptRef: soakTask ? "test-soak" : "test-r3", buildReceiptRef: soakTask ? "build-soak" : "build-r3",
                recordedAt: new Date().toISOString(),
                verifiedCriteria: ["calc.test.mjs add sums", "calc.test.mjs divide guards zero", taskCriteria],
                blockers: [], provenance: [soakTask ? `soak executor: ${taskCriteria}` : "post-restart executor regression and syntax check"],
              }, null, 2) });
            }
          } else {
            textAnswer(`Wrote ${symbol}, but its regression check failed.`);
          }
          return;
        }

        if (isAuditWave) {
          const prompt = userText(messages[waveIndex].content);
          if (delayFirstAuditMs > 0 && !state.delayedFirstAudit) {
            state.delayedFirstAudit = true;
            await sleep(delayFirstAuditMs);
          }
          const currentMessages = messages.slice(waveIndex + 1);
          let inspectedCode;
          if (prompt.includes("# DIRECT REVIEW (read-only)")) {
            const readmeOnly = prompt.includes("Inspect README.md only.");
            if (!currentMessages.some((m) => m.tool_calls?.some((c) => c?.function?.name === "Read"))) {
              toolAnswer("Read", { file_path: readmeOnly ? path.join(ws, "README.md") : calcPathFor(ws) });
              return;
            }
            const toolTexts = currentMessages.filter((m) => m.role === "tool").map((m) => userText(m.content));
            inspectedCode = readmeOnly ? undefined : toolTexts.find((content) => content.includes("export function add"));
            if (readmeOnly ? !toolTexts.length : !inspectedCode) {
              textAnswer("Current source could not be read in this review.");
              return;
            }
          }
          const alreadyWrote = currentMessages.some((m) => m.tool_calls?.some((c) => c?.function?.name === "Write"));
          if (!alreadyWrote) {
            const { reportPath, body } = buildReport(prompt, inspectedCode);
            if (reportPath) {
              toolAnswer("Write", { file_path: reportPath, content: body });
              return;
            }
          }
          textAnswer("ok");
          return;
        }

        // ── executor session turn ─────────────────────────────────────────────
        state.executorRequests += 1;
        const handback = (reply) => textAnswer(`${reply} [handoff ${handoffId}]`);

        if (refuseRepairs && lastHandoff !== undefined) {
          // Negative control: the executor answers but performs NO repair.
          handback("I reviewed the audit finding. The current implementation is intentional and correct; no change is required.");
          return;
        }

        if (lastHandoff === undefined) {
          // Initial operator task: implement calc.js (incomplete on purpose).
          const wroteCalc = messages.some(
            (m) => Array.isArray(m?.tool_calls) && m.tool_calls.some((c) => c?.function?.name === "Write" && String(c?.function?.arguments ?? "").includes("calc.js")),
          );
          if (!wroteCalc && !fs.existsSync(calcPathFor(ws))) {
            firstExecution.resolve();
            await releaseInitialTurn.promise;
            toolAnswer("Write", { file_path: calcPathFor(ws), content: BROKEN_ADD });
            return;
          }
          textAnswer("Implemented calc.js with add() and divide(). Work complete.");
          return;
        }

        // Corrective round: figure out how far the round already went (tools
        // called after the last handoff). Ticket ids in the handoff are
        // AUDIT-GENERATION-LOCAL: the round-2 handoff renumbers the divide
        // defect as CORE-1 of ITS audit (observed live), so the repair target
        // comes from the SOURCE truth instead -- this fixture has exactly two
        // defects and one is repaired per corrective round, in the order the
        // audits filed them.
        const roundMessages = messages.slice(lastHandoff + 1);
        const roundTools = (name) =>
          roundMessages.some((m) => Array.isArray(m?.tool_calls) && m.tool_calls.some((c) => c?.function?.name === name));
        const claimAlreadyWritten = roundMessages.some(
          (m) =>
            Array.isArray(m?.tool_calls) &&
            m.tool_calls.some((c) => c?.function?.name === "Write" && String(c?.function?.arguments ?? "").includes("director-verification.json")),
        );
        if (claimAlreadyWritten) {
          handback("Verified completion evidence recorded.");
          return;
        }
        const calcWriteAlready = roundMessages.some(
          (m) =>
            Array.isArray(m?.tool_calls) &&
            m.tool_calls.some((c) => c?.function?.name === "Write" && String(c?.function?.arguments ?? "").includes("calc.js")),
        );
        // Bootstrap: the handoff is the FIRST message of a session the Host
        // just created, and calc.js already exists. Read it first so the
        // product's Write tool accepts the repair and the inspector evidence
        // comes from a real Read tool call.
        const readInSession = messages.some(
          (m) => Array.isArray(m?.tool_calls) &&
            m.tool_calls.some((c) => c?.function?.name === "Read" && String(c?.function?.arguments ?? "").includes("calc.js")),
        );
        if (readBeforeWrite && !readInSession && !roundTools("Read") && fs.existsSync(calcPathFor(ws))) {
          toolAnswer("Read", { file_path: calcPathFor(ws) });
          return;
        }
        if (!calcWriteAlready) {
          const codeNow = readCalcFor(ws) ?? "";
          const addStillBroken = codeNow.includes("a - b");
          const guardStillMissing = !codeNow.includes("b === 0");
          // §14-A: the corrective target must be named by the Director's OWN
          // instruction, semantically -- never inferred from whichever fixture
          // defect happens to remain (ticket ids are audit-generation-local).
          // Prior-finding dispositions are not repair intent, so they are
          // stripped before matching.
          const defects = delivered.split("## 5. CONFIRMED DEFECTS").at(-1)?.split("## 6. EXECUTION ORDER")[0] ?? "";
          let target = null;
          for (const block of defects.split(/^### /m)) {
            if (!/\bcalc\.js\b/.test(block)) continue;
            const fix = /\*\*Required Implementation:\*\*\s*\n((?:  - [^\n]+\n?)+)/.exec(block)?.[1] ?? "";
            if (addStillBroken && /change .?a - b.? to .?a \+ b.? in calc\.js/i.test(fix)) {
              target = codeNow.replace("return a - b;", "return a + b;");
              break;
            }
            if (guardStillMissing && /divide/i.test(block) && /throw RangeError when b === 0/i.test(fix)) {
              target = codeNow.replace("return a / b;", "if (b === 0) throw new RangeError('division by zero'); return a / b;");
              break;
            }
          }
          if (!target && (addStillBroken || guardStillMissing)) {
            // The instruction names no defect that is actually present in the
            // source: a controlled executor refuses instead of repairing
            // whatever happens to remain (§14-A negative-control invariant).
            if (wrongInstruction) state.refusedWrongHandoff = handoffId;
            handback("The corrective instruction does not name a defect present in the current source; no change was made.");
            return;
          }
          if (target) {
            toolAnswer("Write", { file_path: calcPathFor(ws), content: target });
            return;
          }
        }
        if (!roundTools("Bash")) {
          // The reporter is pinned so the green/red gate below parses the same
          // "# pass N / # fail N" lines on every Node generation: the packaged
          // app's tool runs the system node, whose piped default reporter
          // drifted from TAP to spec between generations.
          toolAnswer("Bash", { command: "node --test --test-reporter=tap calc.test.mjs" });
          return;
        }
        // Publish the workspace claim through the executor's own tool path ONLY
        // when the executor's own regression run (its Bash tool result, seen in
        // the conversation) is green; mid-loop rounds with a residual defect
        // report honestly instead of claiming verified completion.
        const lastToolResult = [...messages].reverse().find((m) => m?.role === "tool" && typeof m?.content === "string");
        const toolText = String(lastToolResult?.content ?? "");
        const failedMatch = /# fail (\d+)/u.exec(toolText);
        const passedMatch = /# pass (\d+)/u.exec(toolText);
        const suiteGreen = passedMatch !== null && (failedMatch === null || Number(failedMatch[1]) === 0);
        if (!suiteGreen) {
          handback("Repair applied. My regression run still reports a failing check, so completion is not claimed yet.");
          return;
        }
        const identity = await sourceIdentityOf(ws);
        // The claim only happens with the whole suite green, i.e. both fixture
        // defects repaired -- which is round 2 in this scenario.
        const roundIndex = (readCalcFor(ws) ?? "").includes("b === 0") ? 2 : 1;
        const receiptSuffix = workspaceReceiptRefs
          ? (path.basename(ws).replace(/[^A-Za-z0-9_-]+/gu, "_") || `r${roundIndex}`)
          : `r${roundIndex}`;
        const claim = {
          sourceIdentity: identity,
          workType: "IMPLEMENTATION_WORK",
          testsPassed: true,
          testReceiptRef: `test-${receiptSuffix}`,
          buildMatches: true,
          buildReceiptRef: `build-${receiptSuffix}`,
          ticketTerminal: null,
          ticketId: null,
          verifiedCriteria: ["calc.test.mjs add sums", "calc.test.mjs divide guards zero"],
          blockers: [],
          recordedAt: new Date().toISOString(),
          provenance: [
            `executor ran node --test --test-reporter=tap calc.test.mjs through its own Bash tool in the packaged session (round ${roundIndex})`,
          ],
        };
        toolAnswer("Write", { file_path: claimPathFor(ws), content: JSON.stringify(claim, null, 2) });
        return;
      })().catch((error) => {
        // A swallowed handler error ends the SSE stream as an empty 200,
        // which the provider layer records as a legitimate empty model
        // response -- exactly how the claimPath shadowing crash hid through
        // four failed acceptance runs.
        console.error("[actual-executor-stub] handler error:", error && error.stack ? error.stack : error);
        try {
          res.end();
        } catch {}
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.port = server.address().port;
      state.baseUrl = `http://127.0.0.1:${state.port}/v1`;
      resolve({ state, server, firstExecution: firstExecution.promise, releaseInitialTurn: releaseInitialTurn.resolve });
    });
  });
}

async function openDirectorPanel(page) {
  const panel = page.getByTestId("ai-director-panel");
  if ((await panel.count()) && (await panel.isVisible().catch(() => false))) return panel;
  const nav = page.getByTestId("zaicode-sidebar-ai-director");
  if (!(await nav.count())) {
    const openWorkspace = page.getByTestId("zaicode-sidebar-open");
    await openWorkspace.waitFor({ state: "visible", timeout: 60_000 });
    await openWorkspace.click({ timeout: 15_000 });
    await page.waitForTimeout(2_000);
  }
  await page.getByTestId("zaicode-sidebar-ai-director").click({ timeout: 30_000 });
  await page.getByTestId("ai-director-panel").waitFor({ state: "visible", timeout: 60_000 });
  return page.getByTestId("ai-director-panel");
}

async function settle(stub, timeoutMs = 150_000) {
  // Locale-independent completion: the packaged UI may render in any language,
  // so a turn is settled when the controlled stub stops receiving model calls
  // and stays quiet for a grace window.
  const deadline = Date.now() + timeoutMs;
  let lastAnswered = -1;
  let quietSince = null;
  while (Date.now() < deadline) {
    const answered = stub.state.answered;
    if (answered !== lastAnswered) {
      lastAnswered = answered;
      quietSince = Date.now();
    } else if (quietSince && Date.now() - quietSince >= 8_000) {
      return true;
    }
    await sleep(1_000);
  }
  return false;
}

async function pinAutonomyToggles(page) {
  // The harness profile inherits the machine's global Auto-Goal ("goal cc all
  // rides every prompt") and Auto-retry. Both add uncontrolled model turns; the
  // driver must own the autonomy surface it is measuring, so switch them off the
  // same way the operator would (title attributes are not localized).
  const goal = page.locator('button[title^="Auto-Goal"], button[aria-label^="Auto-Goal"]').first();
  if ((await goal.count()) && /on/i.test((await goal.getAttribute("title")) ?? "")) {
    await goal.click();
    await sleep(1_000);
  }
  const retry = page.locator('button[title^="auto retry" i], button[title^="Auto retry" i], button[aria-label^="auto retry" i]').first();
  if ((await retry.count()) && /on/i.test((await retry.getAttribute("title")) ?? "")) {
    await retry.click();
    await sleep(1_000);
  }
}

async function openChatComposer(page) {
  // The AI Director view replaces the chat main view; the operator returns by
  // starting the next session, which lands back on the chat composer with a
  // fresh draft in the active workspace. Escalation mirrors what the packaged
  // UI actually offers per view (probe forensics, runs #4-#7): the workspace
  // sidebar and the composer are UNMOUNTED in the AI Director view, and the
  // reliable entry is the header toolbar's New task button, whose aria-label
  // is the hardcoded English "New task" regardless of locale.
  const composer = page.getByTestId("v4-composer-input");
  if ((await composer.count()) && (await composer.first().isVisible().catch(() => false))) return;
  const toolbarNewTask = page.locator('button[aria-label="New task"]').first();
  const railNew = page.getByTestId("zaicode-rail-new").first();
  const newTask = page.getByTestId("task-new-button").first();
  const tryNewSessionControl = async () => {
    if (await toolbarNewTask.isVisible().catch(() => false)) {
      await toolbarNewTask.click({ timeout: 15_000 });
      return "toolbar-new-task";
    }
    if (await railNew.isVisible().catch(() => false)) {
      await railNew.click({ timeout: 15_000 });
      return "rail-new";
    }
    if (await newTask.isVisible().catch(() => false)) {
      await newTask.click({ timeout: 15_000 });
      return "task-new-button";
    }
    return null;
  };
  let via = await tryNewSessionControl();
  if (!via) {
    // Last resort: the renderer's own Ctrl+N "new session" binding.
    await page.keyboard.press("Control+n");
    via = "ctrl-n";
  }
  await composer.first().waitFor({ state: "visible", timeout: 60_000 });
  assert.ok(
    (await composer.first().isVisible().catch(() => false)),
    `returned to the chat composer from the AI Director view (via ${via})`,
  );
  return via;
}

async function submitTurn(page, text) {
  await openChatComposer(page);
  // The profile inherits the machine's global Auto-Goal/Auto-retry; pin them
  // off in the freshly mounted chat view BEFORE the prompt can ride them.
  await pinAutonomyToggles(page);
  const modelTrigger = page.getByTestId("chat-model-select-trigger").first();
  const stubModel = page.getByTestId(`chat-model-select-item-custom:${STUB_PROVIDER_ID}:${STUB_MODEL_ID}`);
  await modelTrigger.click({ timeout: 30_000 });
  await stubModel.click({ timeout: 30_000 });
  await modelTrigger.click({ timeout: 30_000 });
  await stubModel.and(page.locator('[data-model-option-selected="true"]'))
    .waitFor({ state: "visible", timeout: 30_000 });
  await page.keyboard.press("Escape");
  const input = page.getByTestId("v4-composer-input").first();
  await input.click();
  await input.fill(text);
  await page.keyboard.press("Enter");
}

async function sendTurn(page, stub, text, settleTimeoutMs = 150_000) {
  await submitTurn(page, text);
  assert.ok(await settle(stub, settleTimeoutMs), `executor turn for "${text.slice(0, 60)}" settled`);
}

function runIndependentVerification(workspace, tests = ["--test", "calc.test.mjs"]) {
  const run = (args) => {
    const startedAt = new Date().toISOString();
    try {
      const out = execFileSync(process.execPath, args, { cwd: workspace, encoding: "utf8", windowsHide: true });
      return { exitCode: 0, startedAt, finishedAt: new Date().toISOString(), argv: args, output: out.trim().slice(0, 1000) };
    } catch (err) {
      return { exitCode: err.status ?? 1, startedAt, finishedAt: new Date().toISOString(), argv: args, output: String(err.stdout ?? err.message).trim().slice(0, 400) };
    }
  };
  return { tests: run(tests), build: run(["--check", "calc.js"]) };
}

function readExecutorProviderCalls(profile) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
  try {
    return db.prepare(`
      SELECT session_id AS sessionId, provider_id AS providerId, model_id AS modelId, COUNT(*) AS calls
      FROM model_usage WHERE session_id IS NOT NULL GROUP BY session_id, provider_id, model_id
    `).all();
  } finally {
    db.close();
  }
}

async function main() {
  for (const key of ["ZCODE_SESSIONS_STORAGE_DIR", "ZCODE_SESSION_DB_PATH", "ZCODE_SESSION_DB", "ZCODE_INKWELL_DIR", "SAIPEN_HOME"]) {
    delete process.env[key];
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zaicode-actual-executor-"));
  const workspace = initWorkspace(profile);
  const fixtureSaipen = installFixtureSaipen(profile, workspace);
  const stub = await startActualExecutorStub({ workspace, refuseRepairs: negativeControl, wrongInstruction });
  writeStubProviderConfig(profile, stub.state.baseUrl,
    STUB_DIRECTOR && DISTINCT_DIRECTOR_MODEL ? [DISTINCT_DIRECTOR_MODEL_ID] : []);
  const directorApiKey = option("--director-api-key") ?? process.env.TOKENROUTER_API_KEY;
  if (!STUB_DIRECTOR && !directorApiKey) {
    throw new Error("the live Director model requires --director-api-key or TOKENROUTER_API_KEY");
  }
  if (!STUB_DIRECTOR) {
    writeDirectorProviderConfig(profile, directorApiKey);
  }

  const receipt = {
    ticket: "SAIHANDOFF-MODE2-QUALITY-MAX",
    scenario: wrongInstruction
      ? "negative-control-wrong-instruction"
      : negativeControl
        ? "negative-control-executor-disabled"
        : "primary-actual-executor",
    classification: [
      "controlled fixture SAIPEN settlement",
      STUB_DIRECTOR
        ? DISTINCT_DIRECTOR_MODEL
          ? `distinct controlled Director model (${DIRECTOR_MODEL_OPTION}) supervises while executor turns stay on ${STUB_PROVIDER_ID}/${STUB_MODEL_ID}; genuine packaged product model/tool execution`
          : "loopback provider; genuine packaged product model/tool execution"
        : `live independent Director model (${DIRECTOR_MODEL_OPTION}) does the supervisory reasoning; executor turns and A3 audit waves stay on the controlled loopback stub; genuine packaged product model/tool execution`,
      STUB_DIRECTOR
        ? "NOT live-provider evidence (SAIHANDOFF §24); a live authorized run remains open"
        : "live-provider evidence covers the Director supervisory lane only; the audit/executor lanes remain loopback (SAIHANDOFF §24 executor lane still open)",
    ],
    executablePath,
    executableSha256: await sha256File(executablePath),
    asarSha256: await sha256File(path.join(path.dirname(executablePath), "resources", "app.asar")),
    buildMetadata: JSON.parse(fs.readFileSync(path.join(path.dirname(executablePath), "resources", "build-meta.json"), "utf8")),
    driverNodeVersion: process.version,
    supervisingModel: DIRECTOR_MODEL_OPTION,
    executorModel: `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`,
    checks: {},
    observations: { profile },
    startedAt: new Date().toISOString(),
  };

  let appHandle = null;
  try {
    const initialSource = await sourceIdentityOf(workspace);
    receipt.observations.initialSource = initialSource;
    const app = await openApp(profile, workspace);
    appHandle = { app: app.app, pid: app.pid, pageErrors: app.pageErrors, consoleErrors: app.consoleErrors };
    const page = app.page;

    // Hold the first real provider request until Director is enabled so the
    // Host observes the completion of the already-running executor.
    await pinAutonomyToggles(page);
    await submitTurn(page, "Implement calc.js exporting add(a, b) and divide(a, b) so that calc.test.mjs passes. Report when done.");
    const executionStarted = await Promise.race([stub.firstExecution.then(() => true), sleep(60_000).then(() => false)]);
    assert.ok(executionStarted, "the existing executor reached its provider before Director was enabled");
    const panel = await openDirectorPanel(page);
    const projectLabel = panel.locator("label", { hasText: PROJECT_NAME });
    const labelDeadline = Date.now() + 60_000;
    while (!(await projectLabel.count()) && Date.now() < labelDeadline) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(1_500);
    }
    assert.ok(await projectLabel.count(), "the supervised project appears in the AI Director project list");
    const projectBox = projectLabel.locator('input[type="checkbox"]');
    if (!(await projectBox.isChecked())) await projectBox.check();
    await panel.getByTestId("ai-director-model").selectOption(DIRECTOR_MODEL_OPTION, { timeout: 30_000 });
    // SAIHANDOFF XXVI/XXVII makes the continuous loop unlimited by default, so
    // the explicit call ceiling is disabled until the operator unchecks it.
    const unlimitedCalls = panel.getByTestId("ai-director-unlimited-calls");
    if ((await unlimitedCalls.count()) > 0 && (await unlimitedCalls.isChecked().catch(() => false))) {
      await unlimitedCalls.uncheck({ timeout: 10_000 });
    }
    await panel.getByTestId("ai-director-max-model-calls").fill("60");
    await panel.getByTestId("ai-director-start").click({ timeout: 30_000 });

    const started = await waitFor(
      profile,
      "Director campaign created",
      (all) => all.some((c) => c.directorConfig?.enabled && c.projects.length >= 1),
      90_000,
    );
    assert.ok(started.ok, "Director campaign persisted");
    const campaign = started.campaigns.find((c) => c.directorConfig?.enabled && c.projects.length >= 1);
    const autopilotId = campaign.autopilotId;
    const projectKey = campaign.projects[0].workspaceKey;
    receipt.observations.autopilotId = autopilotId;
    receipt.observations.projectKey = projectKey;

    // §20 step 7: the normal authorized executor task now runs in the real
    // session while the Director is already watching; the executor implements
    // calc.js through its own tools and claims completion while tests are red.
    // A long settle window: with the campaign live, the Director's consult and
    // first audit burst ride the same stub connection.
    stub.releaseInitialTurn();
    const initialTurn = await waitFor(
      profile,
      "executor's initial implementation landed on disk through its own tools",
      () => {
        try {
          return fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes("a - b");
        } catch {
          return false;
        }
      },
      3 * 60_000,
    );
    assert.ok(initialTurn.ok, "executor's initial implementation landed on disk through its own tools");
    const calcAfterTurn = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
    assert.ok(calcAfterTurn.includes("a - b"), "executor's initial implementation is genuinely incomplete (add subtracts)");
    receipt.checks.executorImplementedThroughOwnTools = true;
    receipt.observations.sourceAfterInitialTurn = await sourceIdentityOf(workspace);

    // §20 binding: the executor's real turn completed while the campaign was
    // watching, so admission must bind that session before any handoff. A null
    // binding here is the exact run-#3 failure mode; asserting it keeps the
    // driver from silently timing out on rounds that can never happen.
    const bound = await waitFor(
      profile,
      "campaign bound to the executor's real session via admission",
      (all) => {
        const c = all.find((e) => e.autopilotId === autopilotId);
        const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
        return Boolean(p?.lastExecutorSessionId && p.lastExecutorHandbackId && p.lastExecutorReplySummary?.includes("Implemented calc.js"));
      },
      5 * 60_000,
    );
    assert.ok(bound.ok, "campaign bound to the executor's real session (lastExecutorSessionId set)");
    const executorSessionId = bound.campaigns
      .find((e) => e.autopilotId === autopilotId)
      .projects.find((pr) => pr.workspaceKey === projectKey).lastExecutorSessionId;
    receipt.checks.executorSessionBoundViaAdmission = true;
    receipt.observations.executorSessionId = executorSessionId;
    const supervised = await waitFor(profile, "Director validated a model decision on the initial handback", (all) => {
      const current = all.find((entry) => entry.autopilotId === autopilotId)?.projects
        .find((entry) => entry.workspaceKey === projectKey)?.lastSupervisoryDecision;
      return current?.hostValidated && current.sourceIdentity === receipt.observations.sourceAfterInitialTurn;
    }, 3 * 60_000);
    assert.ok(supervised.ok, "independent supervisory proposal authorized for the initial source");
    receipt.observations.initialDirectorDecision = supervised.campaigns.find((entry) => entry.autopilotId === autopilotId)
      .projects.find((entry) => entry.workspaceKey === projectKey).lastSupervisoryDecision;
    receipt.checks.independentInitialSupervisoryDecision = true;

    const readHandoff = (handoffId) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots",
          autopilotId, "handoffs", handoffId + ".json"), "utf8"));
      } catch {
        return null;
      }
    };
    const readDirectHandoff = (sequenceNumber) => {
      const directory = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "handoffs");
      if (!fs.existsSync(directory)) return null;
      return fs.readdirSync(directory).filter((name) => name.endsWith(".json"))
        .map((name) => readHandoff(name.slice(0, -5)))
        .find((handoff) => handoff?.sequenceNumber === sequenceNumber && handoff.auditCampaignId.startsWith("direct-review:")) ?? null;
    };
    const readDirectHandback = (handoff) => {
      if (handoff?.deliveryState !== "EXECUTOR_REPLIED" || handoff.targetSessionId !== executorSessionId) return null;
      const eventPath = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "director-events.ndjson");
      const entries = fs.readFileSync(eventPath, "utf8").split(/\r?\n/).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      return entries.find((event) => event.kind === "EXECUTOR_HAND_BACK" &&
        event.evidence.includes(`executorInput ${handoff.pendingInputId}`) &&
        event.evidence.includes(`executorReplyId ${handoff.executorResponseId}`)) ?? null;
    };
    const readDirectRepairTools = (handback) => {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
      try {
        return db.prepare(`SELECT tools.tool_name AS name, tools.exit_code AS exitCode, parts.data
          FROM tool_usage tools LEFT JOIN part parts ON parts.session_id = tools.session_id
          AND json_extract(parts.data, '$.callID') = tools.tool_call_id
          WHERE tools.session_id = ? AND tools.turn_id = ? AND tools.status = 'completed' ORDER BY tools.started_at`)
          .all(executorSessionId, handback.id.split(":").at(-1)).map(({ name, exitCode, data }) => ({
            name, exitCode, input: data ? JSON.parse(data).state?.input : null,
          }));
      } finally {
        db.close();
      }
    };
    const hasAdmittedCorrectiveHandoff = (project) => {
      if (!project?.latestHandoffId) return false;
      if (!DIRECT_REVIEW) return Boolean(project.executorWait);
      const handoff = readHandoff(project.latestHandoffId);
      return handoff?.auditCampaignId.startsWith("direct-review:") && handoff.targetSessionId === executorSessionId &&
        Boolean(handoff.hostCommandId && handoff.pendingInputId);
    };
    const settleFixtureHandoff = async (project) => {
      const handoffId = project.latestHandoffId;
      if (readHandoff(handoffId)?.auditCampaignId.startsWith("direct-review:")) {
        const result = await waitFor(profile, "Host recorded the executor reply for " + handoffId,
          () => Boolean(readDirectHandback(readHandoff(handoffId))), 180_000);
        assert.ok(result.ok, "Host observed the completed executor turn corresponding to this specific handoff");
        const handoff = readHandoff(handoffId);
        const handback = readDirectHandback(handoff);
        assert.ok(handoff.hostCommandId && handoff.pendingInputId, "handoff has an admitted Host command and input");
        assert.match(handoff.sourceIdentity, /^content:[0-9a-f]{64}$/);
        assert.equal(handoff.observedDeliverySourceIdentity, handoff.sourceIdentity);
        return { handoffId, sessionId: executorSessionId, handbackId: handback.id,
          commandId: handoff.hostCommandId, inputId: handoff.pendingInputId, sourceIdentity: handoff.sourceIdentity,
          tools: readDirectRepairTools(handback) };
      }
      const result = await waitFor(profile, "Host recorded the executor reply for " + handoffId, (all) => {
        const observed = all.find((entry) => entry.autopilotId === autopilotId)?.projects
          .find((entry) => entry.workspaceKey === projectKey);
        return observed?.lastExecutorSessionId === executorSessionId && observed.latestHandoffId === handoffId &&
          observed.lastExecutorHandbackId && observed.lastExecutorReplySummary?.includes("[handoff " + handoffId + "]") &&
          observed.executorWait?.layerRel;
      }, 180_000);
      assert.ok(result.ok, "Host observed the completed executor turn corresponding to this specific handoff");
      const observed = result.campaigns.find((entry) => entry.autopilotId === autopilotId).projects
        .find((entry) => entry.workspaceKey === projectKey);
      const handoff = readHandoff(handoffId);
      assert.ok(handoff, "Host persisted the corrective handoff");
      assert.equal(handoff.targetSessionId, executorSessionId);
      assert.ok(handoff.hostCommandId && handoff.pendingInputId, "handoff has an admitted Host command and input");
      const layers = JSON.parse(fs.readFileSync(fixtureSaipen.layersFile, "utf8"));
      const layer = layers.layers.find((entry) => entry.rel === observed.executorWait.layerRel &&
        entry.sha256 === observed.executorWait.layerSha256);
      assert.ok(layer, "the admitted handoff's executor wait identifies one exact fixture layer");
      layer.state = "CLOSED_PENDING_DELETE";
      layer.completedBy = { handoffId, sessionId: executorSessionId, handbackId: observed.lastExecutorHandbackId };
      fs.writeFileSync(fixtureSaipen.layersFile, JSON.stringify(layers, null, 2));
      return { ...layer.completedBy, layer: layer.rel, commandId: handoff.hostCommandId, inputId: handoff.pendingInputId };
    };

    const rejectedAttempt = (all, previous) => {
      const project = all.find((entry) => entry.autopilotId === autopilotId)?.projects
        .find((entry) => entry.workspaceKey === projectKey);
      return Boolean(project && project.iterations.some((it) => it.iteration > previous.iteration &&
        it.outcome === "findings" && it.findingIds.length > 0) && project.directorConclusionStatus !== "CLEAN_VERIFIED");
    };

    if (negativeControl) {
      // Wait for the corrective handoff to reach the executor, let the refusing
      // executor turn settle, then close the fixture inbox layer exactly as the
      // real SAIPEN would when its Work answers -- the source must stay broken.
      const negHandoff = await waitFor(
        profile,
        "negative control: corrective handoff admitted",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return hasAdmittedCorrectiveHandoff(p);
        },
        // Live A3 waves (modelPolicy routes waves to the Director provider)
        // take ~3-5 min each; a corrective handoff needs waves + reaudit, so
        // the stub-calibrated 12 min is not enough. 40 min covers it.
        40 * 60_000,
      );
      assert.ok(negHandoff.ok, "negative control: corrective handoff admitted");
      const negProject = negHandoff.campaigns
        .find((e) => e.autopilotId === autopilotId)
        .projects.find((pr) => pr.workspaceKey === projectKey);
      assert.equal(negProject.lastExecutorSessionId, executorSessionId, "handoff delivered into the bound executor session, not a new one");
      assert.ok(await settle(stub, 5 * 60_000), "negative control executor turn settled");
      receipt.observations.negativeControlSettlement = await settleFixtureHandoff(negProject);
      const negPhase = await waitFor(
        profile,
        "independent re-audit rejected the disabled executor's handback",
        (all) => rejectedAttempt(all, negProject),
        15 * 60_000,
      );
      assert.ok(negPhase.ok, "negative control campaign observed without converging");
      const c = negPhase.campaigns.find((e) => e.autopilotId === autopilotId);
      const p = c.projects.find((pr) => pr.workspaceKey === projectKey);
      const digestNow = await sourceIdentityOf(workspace);
      assert.equal(digestNow, receipt.observations.sourceAfterInitialTurn, "negative control: source must stay unchanged");
      assert.notEqual(p.state, "CLEAN_VERIFIED", "negative control must NOT converge");
      receipt.checks.negativeControlNoConvergence = true;
      receipt.observations.negativeControlState = p.state;
      receipt.observations.negativeControlStop = p.stop ?? null;
    } else if (wrongInstruction) {
      // §14-A negative control: the audit filed ONLY a fictional defect that
      // is not present in the source. The controlled executor's semantic
      // target matching must refuse the corrective instruction; the source
      // must stay untouched (no opportunistic repair of whichever fixture
      // defect remains) and the campaign must never converge on a refusal.
      const wrongHandoff = await waitFor(
        profile,
        "wrong-instruction: corrective handoff admitted",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return Boolean(p?.latestHandoffId && p.executorWait);
        },
        40 * 60_000,
      );
      assert.ok(wrongHandoff.ok, "wrong-instruction: corrective handoff admitted");
      assert.ok(await settle(stub, 5 * 60_000), "wrong-instruction executor turn settled");
      const refused = stub.state.textAnswers.some((answer) =>
        /does not name a defect present in the current source/u.test(String(answer)),
      );
      assert.ok(refused, "the controlled executor refused the irrelevant corrective instruction");
      const calcNow = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
      assert.ok(calcNow.includes("a - b"), "wrong-instruction: the real defect stays untouched (no opportunistic repair)");
      const digestWrong = await sourceIdentityOf(workspace);
      assert.equal(digestWrong, receipt.observations.sourceAfterInitialTurn, "wrong-instruction: source identity unchanged");
      // The refused instruction's layer settles exactly as the refusing
      // Work's own answer would in the real inbox.
      const wrongProject = wrongHandoff.campaigns.find((entry) => entry.autopilotId === autopilotId).projects
        .find((entry) => entry.workspaceKey === projectKey);
      receipt.observations.wrongInstructionSettlement = await settleFixtureHandoff(wrongProject);
      const wrongPhase = await waitFor(profile, "independent re-audit found the original defect after refusal",
        (all) => rejectedAttempt(all, wrongProject), 15 * 60_000);
      assert.ok(wrongPhase.ok, "wrong-instruction campaign observed without converging");
      const wProject = wrongPhase.campaigns
        .find((e) => e.autopilotId === autopilotId)
        .projects.find((pr) => pr.workspaceKey === projectKey);
      assert.notEqual(wProject.state, "CLEAN_VERIFIED", "a refused instruction must not converge the campaign");
      assert.notEqual(wProject.state, "QUIESCENT", "a refused instruction must not rest the campaign");
      receipt.checks.wrongInstructionRefused = true;
      receipt.checks.wrongInstructionSourceUntouched = true;
      receipt.checks.wrongInstructionNoFalseClean = true;
      receipt.observations.wrongInstructionState = wProject.state;
      receipt.observations.wrongInstructionStop = wProject.stop ?? null;
    } else {
      // §20 steps 8-21: two substantive corrective rounds driven end to end by
      // the packaged Director, with the driver only recording what it ran.
      const receiptsRoot = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "receipts");
      const recordedReceipts = [];
      const recordTrustedReceipts = async (nameIndex) => {
        let verificationCycleKey;
        if (DIRECT_CONVERGENCE) {
          const current = (await readAutopilotCampaigns(profile)).find((entry) => entry.autopilotId === autopilotId);
          const project = current.projects.find((entry) => entry.workspaceKey === projectKey);
          assert.ok(project.lastExecutorHandbackId, "the trusted verifier binds its run to the observed executor handback");
          const criteria = current.directorConfig.projects.find((entry) => entry.workspaceKey === projectKey).acceptanceCriteria;
          const requirements = [project.currentGoalSummary ?? "", ...criteria.split(/\r?\n/)].map((line) => line.trim()).filter(Boolean);
          verificationCycleKey = crypto.createHash("sha256").update(JSON.stringify([
            autopilotId, current.missionGeneration ?? 1, projectKey, project.reviewCycle ?? 0, project.convergenceBaseIndex ?? 0,
            project.lastExecutorHandbackId, project.lastExecutorSessionId, requirements,
          ])).digest("hex");
        }
        const identity = await sourceIdentityOf(workspace);
        const verification = runIndependentVerification(workspace, nameIndex === 3 ? freshTests : undefined);
        receipt.observations.verificationRuns ??= [];
        receipt.observations.verificationRuns.push({ round: nameIndex, identity, ...verification });
        if (verification.tests.exitCode !== 0 || verification.build.exitCode !== 0 || identity !== await sourceIdentityOf(workspace)) return null;
        fs.mkdirSync(receiptsRoot, { recursive: true });
        const roundIndex = nameIndex;
        const write = (name, kind, command, result) =>
          fs.writeFileSync(
            path.join(receiptsRoot, `${name}.json`),
            JSON.stringify(
              {
                kind,
                workspacePath: workspace,
                sourceIdentity: identity,
                ...(verificationCycleKey ? { verificationCycleKey } : {}),
                exitCode: result.exitCode,
                command,
                startedAt: result.startedAt,
                finishedAt: result.finishedAt,
              },
              null,
              2,
            ),
            "utf8",
          );
        write(`test-r${roundIndex}`, "TEST_EXECUTION", "node " + verification.tests.argv.map((arg) => JSON.stringify(arg)).join(" "), verification.tests);
        write(`build-r${roundIndex}`, "BUILD", "node --check calc.js", verification.build);
        recordedReceipts.push({ round: roundIndex, identity, tests: verification.tests, build: verification.build });
        return { round: roundIndex, identity };
      };


      // Round 1: CORE-1 -> repair -> independent receipts. The wait also
      // discards a stale drift-withheld audit's layer (see above) so the
      // campaign can publish and deliver the FRESH handoff for the real tree.
      const round1 = await waitFor(
        profile,
        "first corrective SAIHANDOFF admitted to the executor session",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return DIRECT_REVIEW ? Boolean(readDirectHandoff(1)?.hostCommandId) : hasAdmittedCorrectiveHandoff(p);
        },
        // One live audit cycle (3 waves) plus the post-drift reaudit costs
        // ~20-25 min on the live Director provider; 45 min is the calibrated
        // round budget.
        45 * 60_000,
      );
      assert.ok(round1.ok, "first corrective SAIHANDOFF admitted to the executor session");
      const r1Project = round1.campaigns
        .find((e) => e.autopilotId === autopilotId)
        .projects.find((pr) => pr.workspaceKey === projectKey);
      assert.equal(r1Project.lastExecutorSessionId, executorSessionId, "round-1 handoff delivered into the bound executor session, not a new one");
      receipt.checks.round1HandoffDelivered = true;
      receipt.observations.round1HandoffId = DIRECT_REVIEW ? readDirectHandoff(1).handoffId : r1Project.latestHandoffId;

      if (DIRECT_REVIEW) {
        const settled = await settleFixtureHandoff({ latestHandoffId: receipt.observations.round1HandoffId });
        receipt.observations.round1Settlement = settled;
        assert.ok(settled.tools.some(({ name, input }) => name === "Write" && input?.file_path === path.join(workspace, "calc.js") &&
          input.content.includes("a + b") && input.content.includes("a / b") && !input.content.includes("b === 0")),
        "executor really wrote the first partial correction");
        assert.ok(settled.tools.some(({ name, exitCode, input }) => name === "Bash" && exitCode === 1 && input?.command.includes("calc.test.mjs")),
          "executor's actual first regression exposed the residual defect");
      } else {
      const round1Repair = await waitFor(
        profile,
        "executor repaired CORE-1 through its own tool path",
        () => {
          const code = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
          return code.includes("a + b") && code.includes("a / b") && !code.includes("b === 0");
        },
        20 * 60_000,
      );
      assert.ok(round1Repair.ok, "executor repaired CORE-1 through its own tool path");
      assert.ok(await settle(stub), "executor corrective turn 1 settled");
      receipt.observations.round1Settlement = await settleFixtureHandoff(r1Project);
      // After round 1 the residual defect is still present, so the full suite is
      // expectedly RED: no trusted receipts are recorded for a revision whose
      // independent regression fails. Receipts exist only for a green suite.
      const r1 = await recordTrustedReceipts(1);
      receipt.observations.round1Receipt = r1 ?? "deferred (residual defect keeps the suite red)";
      }
      receipt.checks.round1RepairThroughExecutorTools = true;

      // Round 2: CORE-2 -> repair -> independent receipts.
      const round2 = await waitFor(
        profile,
        "second corrective SAIHANDOFF admitted",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return DIRECT_CONVERGENCE ? Boolean(readDirectHandoff(2)?.hostCommandId) : Boolean(
            p?.latestHandoffId &&
              p.latestHandoffId !== receipt.observations.round1HandoffId &&
              hasAdmittedCorrectiveHandoff(p),
          );
        },
        45 * 60_000,
      );
      assert.ok(round2.ok, "second corrective SAIHANDOFF admitted");
      const r2Project = round2.campaigns
        .find((e) => e.autopilotId === autopilotId)
        .projects.find((pr) => pr.workspaceKey === projectKey);
      assert.equal(r2Project.lastExecutorSessionId, executorSessionId, "round-2 handoff delivered into the bound executor session, not a new one");
      const round2Repair = await waitFor(
        profile,
        "executor repaired CORE-2 through its own tool path",
        () => {
          const code = fs.readFileSync(path.join(workspace, "calc.js"), "utf8");
          return code.includes("a + b") && code.includes("b === 0");
        },
        25 * 60_000,
      );
      assert.ok(round2Repair.ok, "executor repaired CORE-2 through its own tool path");
      assert.ok(await settle(stub), "executor corrective turn 2 settled");
      receipt.observations.round2Settlement = await settleFixtureHandoff(DIRECT_CONVERGENCE ? { latestHandoffId: readDirectHandoff(2).handoffId } : r2Project);
      if (DIRECT_REVIEW && process.argv.includes("--late-receipt")) {
        const parked = await waitFor(profile, "Direct Review parked pending trusted evidence", (all) => {
          const project = all.find((entry) => entry.autopilotId === autopilotId)?.projects[0];
          return project?.state === "BLOCKED" && project.stop?.code === "REMEDIATION_UNVERIFIED" &&
            project.consecutiveClean === 2 && project.directReviewPasses?.length === 2;
        }, 5 * 60_000);
        assert.ok(parked.ok, "two clean reports must park while required receipts are absent");
        receipt.checks.twoCleanReportsWithheldWithoutTrustedEvidence = true;
        receipt.observations.providerCallsWhileParked = stub.state.answered;
      }
      const r2 = await recordTrustedReceipts(2);
      assert.ok(r2, "driver independently re-ran the regression after round 2 and it passed");
      receipt.checks.round2RepairThroughExecutorTools = true;
      receipt.observations.round2Receipt = r2;

      // Convergence: two independent clean audits + D3-verified conclusion.
      const converged = await waitFor(
        profile,
        "campaign converged CLEAN_VERIFIED with verified conclusion",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return Boolean(p && ["CLEAN_VERIFIED", "QUIESCENT"].includes(p.state) && p.directorConclusionStatus === "CLEAN_VERIFIED");
        },
        // Convergence needs two consecutive clean audit cycles on the live
        // provider (~2 x 25 min) plus consults; 90 min is the calibrated cap.
        90 * 60_000,
      );
      assert.ok(converged.ok, "campaign reached CLEAN_VERIFIED (CLEAN_VERIFIED)");
      if (receipt.checks.twoCleanReportsWithheldWithoutTrustedEvidence) {
        assert.equal(stub.state.answered, receipt.observations.providerCallsWhileParked,
          "late trusted receipts recovered the canonical conclusion without another model call");
        receipt.checks.lateTrustedEvidenceRecoveredDirectReview = true;
      }
      const finalCampaign = converged.campaigns.find((e) => e.autopilotId === autopilotId);
      const finalProject = finalCampaign.projects.find((pr) => pr.workspaceKey === projectKey);
      if (DIRECT_CONVERGENCE) {
        // §14.16: the clean evidence is the DIRECT REVIEW lane -- two clean
        // direct passes on the same repaired source, no A3 iterations.
        assert.equal(
          (finalProject.directReviewPasses ?? []).length >= 2,
          true,
          "at least two clean DIRECT REVIEW passes on the repaired source",
        );
      } else {
        assert.equal(
          finalProject.iterations.filter((i) => i.outcome === "clean").length >= 2,
          true,
          "at least two clean audit iterations after the repairs",
        );
      }
      assert.equal(finalProject.findings.every((f) => f.resolved), true, "every reported finding is closed on re-audit");
      const supervisoryDecisions = (finalCampaign.directorEvents ?? []).filter((e) =>
        (e.evidence ?? []).some((line) => String(line).startsWith("supervisoryDecision")),
      );
      assert.ok(supervisoryDecisions.length >= 2, `independent Director reasoned across rounds (${supervisoryDecisions.length} decisions)`);
      receipt.observations.supervisoryDecisionModelIdentities = [
        ...new Set(supervisoryDecisions.map((e) => e.modelIdentity ?? null)),
      ].slice(0, 4);
      if (!STUB_DIRECTOR) {
        // The receipt must prove the independent reasoning came from the
        // operator-appointed LIVE model, not from the loopback stub.
        const liveDecisions = supervisoryDecisions.filter((e) => e.modelIdentity === DIRECTOR_MODEL_OPTION);
        assert.ok(
          liveDecisions.length >= 2,
          `supervisory decisions came from the live Director model ${DIRECTOR_MODEL_OPTION} (${liveDecisions.length}/${supervisoryDecisions.length})`,
        );
        receipt.checks.independentDirectorModelWasLive = true;
      }
      receipt.checks.twoSubstantiveCorrectiveRounds = true;
      receipt.checks.independentDirectorReasonedAcrossRounds = true;
      receipt.checks.independentVerificationConfirmedConvergence = true;
      receipt.observations.supervisoryDecisionCount = supervisoryDecisions.length;
      receipt.observations.supervisoryDecisionIds = supervisoryDecisions.map((e) => e.id).slice(0, 8);
      receipt.observations.handoffs = (finalCampaign.directorEvents ?? [])
        .filter((e) => String(e.kind ?? "").includes("HANDOFF") || String(e.evidence?.[0] ?? "").includes("saihandoff"))
        .map((e) => e.id)
        .slice(0, 8);
      receipt.observations.auditCampaignIds = finalProject.iterations.map((i) => i.campaignId).filter(Boolean);
      receipt.observations.budget = finalCampaign.directorBudget;

      const dispatches = readWaveDispatch(profile);
      assert.deepEqual(
        dispatches.filter((d) => d.providerId && d.providerId !== STUB_PROVIDER_ID),
        [],
        "zero wave dispatches escaped the controlled stub",
      );
      receipt.observations.totalWaveDispatches = dispatches.length;
      receipt.observations.auditCampaignCount = readAuditCampaigns(profile).length;
      receipt.observations.stubToolCalls = stub.state.toolCalls;

      // §20 steps 23-26: cold restart restores the campaign; new work is observed.
      await shutdown(appHandle);
      appHandle = null;
      const restarted = await openApp(profile, workspace);
      appHandle = { app: restarted.app, pid: restarted.pid, pageErrors: restarted.pageErrors, consoleErrors: restarted.consoleErrors };
      const panel2 = await openDirectorPanel(restarted.page);
      // T-758 XXV §8 moved technical identifiers into a details block; the
      // campaign id is deliberately no longer headline-visible. Attachment
      // still proves the packaged cold restart restored this exact campaign.
      await panel2.getByTestId("ai-director-report").getByText(autopilotId).waitFor({ state: "attached", timeout: 60_000 });
      receipt.checks.campaignSurvivesPackagedColdRestart = true;

      await pinAutonomyToggles(restarted.page);
      // Submit the new task, then land the independent verifier's trusted
      // receipts the MOMENT the executor committed the objective's bytes --
      // before the campaign's fresh audits can converge. The previous order
      // (wait for stub quiet, then record) raced the campaign's conclusion:
      // the reopened review converged CLEAN_VERIFIED on its two clean passes
      // while the receipts were still ~9s away, concluded
      // VERIFICATION_PENDING on missing objective receipts and parked itself
      // BLOCKED, stranding a supervision loop that had otherwise fully worked.
      if (DIRECT_CONVERGENCE) {
        await openChatComposer(restarted.page);
        await restarted.page.getByTestId(`task-item-${executorSessionId}`).click({ timeout: 30_000 });
      }
      await submitTurn(restarted.page, NEW_WORK_TASK);
      const committedAt = Date.now();
      while (Date.now() - committedAt < 150_000 &&
        !fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes("export function multiply")) {
        await sleep(1_000);
      }
      assert.ok(
        fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes("export function multiply"),
        "the post-restart executor committed multiply to calc.js",
      );
      if (DIRECT_CONVERGENCE) {
        const freshHandback = await waitFor(profile, "post-restart objective handback is available to the verifier", (all) => {
          const project = all.find((entry) => entry.autopilotId === autopilotId)?.projects[0];
          return project?.lastExecutorHandbackId !== finalProject.lastExecutorHandbackId &&
            project?.lastExecutorReplySummary?.includes("Implemented multiply");
        }, 120_000);
        assert.ok(freshHandback.ok, "fresh trusted proof is bound to the multiplication handback");
      }
      const freshReceipt = await recordTrustedReceipts(3);
      assert.ok(await settle(stub), `executor turn for "${NEW_WORK_TASK.slice(0, 60)}" settled`);
      assert.ok(freshReceipt && freshReceipt.identity !== r2.identity, "independent multiplication and prior regressions passed on new bytes");
      receipt.observations.postRestartVerification = freshReceipt;
      const restartObserved = await waitFor(
        profile,
        "post-restart executor handback observed by the Director",
        (all) => {
          const c = all.find((e) => e.autopilotId === autopilotId);
          const p = c?.projects.find((pr) => pr.workspaceKey === projectKey);
          return Boolean(p && p.lastExecutorHandbackId && p.lastExecutorHandbackId !== finalProject.lastExecutorHandbackId &&
            p.lastExecutorReplySummary?.includes("Implemented multiply") &&
            p.lastSupervisoryDecision?.decisionId && p.lastSupervisoryDecision.decisionId !== finalProject.lastSupervisoryDecision?.decisionId &&
            p.verificationReceipt?.sourceIdentity === freshReceipt.identity && p.directorConclusionStatus === "CLEAN_VERIFIED" &&
            ["QUIESCENT", "CLEAN_VERIFIED"].includes(p.state) &&
            (DIRECT_CONVERGENCE
              ? (p.directReviewPasses ?? []).filter((pass) => pass.sourceIdentity === freshReceipt.identity &&
                pass.cycleKey && !(finalProject.directReviewPasses ?? []).some((older) => older.cycleKey === pass.cycleKey)).length >= 2
              : p.iterations.filter((it) => it.iteration > finalProject.iteration && it.outcome === "clean" &&
                it.completedSourceIdentity === freshReceipt.identity).length >= 2) &&
            fs.readFileSync(path.join(workspace, "calc.js"), "utf8").includes("return a * b;"));
        },
        5 * 60_000,
      );
      assert.ok(restartObserved.ok, "post-restart executor handback observed by the Director");
      assert.ok(stub.state.newWorkRequests >= 4, "the packaged executor requested the new task through Read, Write and Bash");
      receipt.observations.newWorkRequests = stub.state.newWorkRequests;
      const postRestartProject = restartObserved.campaigns
        .find((e) => e.autopilotId === autopilotId)
        .projects.find((pr) => pr.workspaceKey === projectKey);
      assert.ok(postRestartProject.lastExecutorSessionId, "post-restart work is bound to a live executor session");
      if (DIRECT_CONVERGENCE) assert.equal(postRestartProject.lastExecutorSessionId, executorSessionId);
      receipt.checks.newWorkAfterRestartIsObserved = true;
      receipt.checks.postRestartObjectiveVerified = true;
      receipt.observations.redundantAuditProposals = postRestartProject.redundantAuditProposals ?? 0;
      receipt.observations.postRestartExecutorSessionId = postRestartProject.lastExecutorSessionId;
      const postRestart = (await readAutopilotCampaigns(profile)).find((e) => e.autopilotId === autopilotId);
      receipt.observations.postRestartProjectState = postRestart.projects.find((pr) => pr.workspaceKey === projectKey).state;
      receipt.observations.postRestartExecutorReply = postRestart.projects.find((pr) => pr.workspaceKey === projectKey).lastExecutorReplySummary;
    }

    const { DatabaseSync } = require("node:sqlite");
    const jobsDb = new DatabaseSync(path.join(profile, ".zaicode", "v2", "tasks-index.sqlite"), { readOnly: true });
    try {
      const waves = jobsDb.prepare(`
        SELECT rowid AS rid, session_id, run_id, json_extract(audit_metadata_json, '$.waveId') AS wave
        FROM zaicode_jobs WHERE workspace_key = ? AND audit_metadata_json IS NOT NULL AND status = 'completed'
      `).all(projectKey);
      const expectedWaves = DIRECT_REVIEW ? ["direct"] : ["core", "second", "performance", ...(MIXED_REVIEW ? ["direct"] : [])];
      assert.deepEqual(new Set(waves.map((row) => row.wave)), new Set(expectedWaves));
      if (DIRECT_REVIEW) {
        assert.equal(readAuditCampaigns(profile).length, 0, "zero A3 campaigns were opened, including failed attempts");
        const sessionsDb = new DatabaseSync(path.join(profile, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
        try {
          const ordinarySessions = sessionsDb.prepare("SELECT id FROM session WHERE directory = ? AND id NOT LIKE 'director-a3-%'")
            .all(workspace).map(({ id }) => id);
          assert.deepEqual(ordinarySessions, [executorSessionId], "one ordinary executor session through the cold restart");
          receipt.checks.singleOrdinaryExecutorSession = true;
        } finally {
          sessionsDb.close();
        }
        const directRows = waves.filter((row) => row.wave === "direct");
        // §14.16: NO full A3 campaign was required. Pre-restart: two defect
        // reviews (CORE-1, CORE-2) plus two clean passes on the repaired source
        // for canonical convergence. Post-restart: the fenced new cycle needs
        // its own two clean direct passes. Every audit-metadata job is direct.
        assert.equal(directRows.length, 6, "two defect reviews plus two clean passes per review cycle");
        const campaignNow = (await readAutopilotCampaigns(profile)).find((e) => e.autopilotId === autopilotId);
        const projectNow = campaignNow.projects.find((pr) => pr.workspaceKey === projectKey);
        const directFindings = projectNow.findings.filter((f) => f.waveId === "direct");
        assert.ok(
          directFindings.some((f) => f.ticket.startsWith("CORE-1")),
          "the first direct review's finding entered the campaign ledger",
        );
        assert.ok(
          directFindings.some((f) => f.ticket.startsWith("CORE-2")),
          "the second direct review's residual defect entered the campaign ledger",
        );
        assert.ok(
          directFindings.every((f) => f.resolved),
          "both direct findings closed as not reproduced by the later direct reviews",
        );
        receipt.checks.directReviewZeroA3 = true;
        receipt.checks.directReviewFindingsAdmitted = true;
        receipt.checks.directReviewFindingsResolved = true;
        receipt.observations.directReview = {
          directJobs: directRows.length,
          findings: directFindings.map((f) => ({ ticket: f.ticket, resolved: f.resolved, resolution: f.resolution })),
        };
      }
      if (MIXED_REVIEW) {
        const ordered = [...waves].sort((a, b) => a.rid - b.rid).map((row) => row.wave);
        const expectedOrder = [...(MIXED_REVIEW === "direct-a3" ? ["direct"] : []), "core", "second", "performance",
          "direct", "direct", "direct", "direct", "direct"];
        assert.deepEqual(ordered, expectedOrder, "the requested strategy order ran with distinct investigation jobs");
        assert.equal(readAuditCampaigns(profile).length, 1, "exactly one comprehensive A3 was requested");
        receipt.checks.adaptiveExecutionOrder = true;
        receipt.observations.strategyOrder = ordered;
      }
      const sessions = new Set(waves.map((row) => row.session_id));
      assert.equal(sessions.size, 1, "all completed Director waves used the same audit conversation");
      const [mirror] = sessions;
      assert.match(mirror, /^director-a3-/);
      assert.notEqual(mirror, executorSessionId);
      assert.notEqual(mirror, receipt.observations.postRestartExecutorSessionId);
      assert.equal(new Set(waves.map((row) => row.run_id)).size, waves.length);
      receipt.observations.auditMirror = { sessionId: mirror, completedWaves: waves.length };
      receipt.checks.singleAuditSession = true;
    } finally {
      jobsDb.close();
    }
    const providerCalls = readExecutorProviderCalls(profile);
    receipt.observations.sessionProviderCalls = providerCalls;
    assert.ok(providerCalls.some((row) => row.providerId === STUB_PROVIDER_ID && row.calls > 0), "packaged sessions used the fixture provider");
    assert.deepEqual(providerCalls.filter((row) => row.providerId !== STUB_PROVIDER_ID), [],
      "every executor and audit session stayed on the fixture provider, including after restart");
    if (STUB_DIRECTOR) receipt.checks.allModelTrafficStayedOnControlledStub = true;
    if (DISTINCT_DIRECTOR_MODEL && STUB_DIRECTOR) {
      // Handoff §7: prove model separation behaviourally, not by one model for
      // every role. The configured Director identity did the supervisory
      // reasoning; the ordinary executor session(s) stayed on the executor stub
      // model; both lanes remained on the controlled provider.
      const directorModel = `${STUB_PROVIDER_ID}/${DISTINCT_DIRECTOR_MODEL_ID}`;
      const executorModel = `${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`;
      const directorRows = providerCalls.filter((row) => row.modelId === DISTINCT_DIRECTOR_MODEL_ID);
      assert.ok(directorRows.length > 0, "the configured distinct Director model actually served the supervisory lane");
      const identities = receipt.observations.supervisoryDecisionModelIdentities ?? [];
      assert.ok(identities.length > 0 && identities.every((id) => id === directorModel),
        `every supervisory decision came from the configured Director model (${identities.join(", ")})`);
      const executorSessions = new Set([receipt.observations.executorSessionId, receipt.observations.postRestartExecutorSessionId].filter(Boolean));
      const executorRows = providerCalls.filter((row) => executorSessions.has(row.sessionId));
      assert.ok(executorRows.length > 0, "the executor session model usage is recorded");
      assert.deepEqual(executorRows.filter((row) => row.modelId !== STUB_MODEL_ID), [],
        "the ordinary executor session(s) never switched to the Director model");
      receipt.checks.distinctDirectorModelSeparated = true;
      receipt.observations.modelSeparation = {
        directorModel,
        executorModel,
        directorUsageRows: directorRows,
        executorUsageRows: executorRows,
      };
    }
    assert.deepEqual(appHandle.pageErrors ?? [], [], "zero uncaught page errors");
    receipt.checks.zeroUncaughtPageErrors = true;
    receipt.pass = true;
  } catch (error) {
    receipt.pass = false;
    receipt.error = String(error?.stack ?? error).slice(0, 4000);
    process.exitCode = 1;
  } finally {
    stub.releaseInitialTurn();
    if (appHandle) await shutdown(appHandle);
    stub.server.close();
    receipt.finishedAt = new Date().toISOString();
    receipt.durationMs = Date.parse(receipt.finishedAt) - Date.parse(receipt.startedAt);
    receipt.observations.fixtureSaipenLayers = fs.existsSync(fixtureSaipen.layersFile)
      ? JSON.parse(fs.readFileSync(fixtureSaipen.layersFile, "utf8")).layers.length
      : 0;
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ pass: receipt.pass, receiptPath, error: receipt.error ?? null }, null, 2));
    if (!receipt.pass) process.exit(process.exitCode ?? 1);
    if (!process.argv.includes("--keep")) fs.rmSync(profile, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { initWorkspace, installFixtureSaipen, startActualExecutorStub, submitTurn, writeDirectorProviderConfig };
