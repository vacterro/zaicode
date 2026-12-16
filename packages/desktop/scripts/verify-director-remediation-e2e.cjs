// STATE-MACHINE FIXTURE ONLY (T-685 / SAIHANDOFF MODE 2 §2).
//
// This harness drives the packaged Director state machine with controlled
// receipts: it edits the disposable Project A fixture, runs the fixture
// regression, writes trusted test/build receipts and closes fixture SAIPEN
// layers itself. That is useful deterministic coverage of the Director's
// evidence/gating logic, but it is NOT proof that a real executor consumed a
// SAIHANDOFF, edited source through its own tool path, ran a regression and
// returned a correlated final response. A BUILD receipt minted here from a
// "staged build parity fixture" string is never objective build evidence.
//
// A separate packaged actual-executor acceptance driver must exercise the real
// executor path; until it exists, every receipt this script emits is scope
// "state-machine-fixture" and must never be reported as packaged-executor PASS.
//
//   node packages/desktop/scripts/verify-director-remediation-e2e.cjs <ZAICODE.exe> [--receipt FILE] [--cleanup]
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  currentAuditWave,
  textOf,
  wholeCompletion,
  STUB_MODEL_ID,
  STUB_PROVIDER_ID,
  openApp,
  profileEnv,
  readAuditCampaigns,
  readWaveDispatch,
  shutdown,
  waitFor,
  writeStubProviderConfig,
} = require("./verify-t427-audit-autopilot.cjs");
const { openZaicodeDirector, showReportedCampaign } = require("./zaicode-surface.cjs");

const PROJECT_A = "DirectorProjectA";
const PROJECT_B = "DirectorProjectB";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const option = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptPath = option("--receipt") ?? path.join(path.dirname(executablePath), "director-remediation-e2e.json");
const sha256Text = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
// T-659 made source identity a CONTENT hash (`content:<sha256>` / `partial:content:<sha256>`),
// not `git:<HEAD>:<porcelain>`: the porcelain list is identical for every content, so the old
// form could not invalidate stale receipts. The acceptance harness must bind its trusted
// receipts to the SAME identity the Director compares, or a correct refusal reads as a defect
// (observed: two clean audits + REMEDIATION_UNVERIFIED for receipts in the old format).
const SOURCE_IDENTITY_MODULE = path.resolve(
  __dirname,
  "../../shared/dist/node/workspaceSourceIdentity.js",
);
const sourceIdentityOf = async (cwd) => {
  const { collectWorkspaceSourceIdentity } = await import(pathToFileURL(SOURCE_IDENTITY_MODULE).href);
  const identity = await collectWorkspaceSourceIdentity(cwd);
  if (!identity.identity) return `no-git:${cwd}`;
  return identity.authoritative ? identity.identity : `partial:${identity.identity}`;
};

function initGitRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "director-e2e@local.invalid"]);
  git(dir, ["config", "user.name", "Director E2E"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "initial defective fixture"]);
}

/** Disposable fixture SAIPEN launcher for Project A ONLY (never touches real user SAIPEN). */
function installFixtureSaipen(profile, projectA) {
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
      '  if (!e) { const layer = st.nextLayer++; e = { opId, layer, rel: `.saipen/audit/${layer}.md`, sha256: sha, state: layer === 1 ? "ACTIVE" : "CLOSED_PENDING_DELETE", work: "T-1" }; st.layers.push(e); fs.writeFileSync(layersFile, JSON.stringify(st, null, 2)); }',
      "  console.log(JSON.stringify({ ok: true, layer: e.layer, rel: e.rel, sha256: e.sha256, present: true, idempotent: false }));",
      "  process.exit(0);",
      "}",
      'if (args[0] === "audit" && args[1] === "status") {',
      '  const st = JSON.parse(fs.readFileSync(layersFile, "utf8"));',
      '  const pending = st.layers.filter((l) => l.state !== "CLOSED_PENDING_DELETE").map((l) => ({ path: l.rel, state: l.state, work: l.work }));',
      '  const closed = st.layers.filter((l) => l.state === "CLOSED_PENDING_DELETE").map((l) => l.rel);',
      "  console.log(JSON.stringify({ ok: true, clean: pending.length === 0, pending, closed_pending_delete: closed, orphans: [] }));",
      "  process.exit(0);",
      "}",
      'console.log(JSON.stringify({ ok: false, detail: "unsupported fixture command" })); process.exit(1);',
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(binDir, "saipen.cmd"), `@echo off\r\n"${process.execPath}" "${cliScript}" %*\r\n`, "utf8");
  fs.mkdirSync(path.join(projectA, ".saipen"), { recursive: true });
  fs.writeFileSync(path.join(projectA, ".saipen", "STATE.md"), `saipen_home: "${home}"\nlast_event: 1\ngoal_ingress: "goal-0123456789abcdef"\n`, "utf8");
  // SAIPEN 8.x runs only from the home named in SAIPEN_HOME (T12): the
  // STATE.md saipen_home line binds nothing, so the app inherits it here.
  process.env.SAIPEN_HOME = home;
  return { home, layersFile };
}

function runNodeTest(cwd) {
  try {
    const out = execFileSync(process.execPath, ["--test", "calc.test.mjs"], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    return { passed: true, output: out.trim() };
  } catch (err) {
    return { passed: false, output: String(err.stdout ?? err.message).trim() };
  }
}

function startRemediationStub(projectA, projectB) {
  const state = { port: 0, baseUrl: "", answered: 0 };
  const buildReport = (prompt) => {
    const reportPath = /Write the report to this exact file[^:]*:\s*\n\s*(\S+)/u.exec(prompt)?.[1] ?? null;
    const runId = /- Run id:\s*(\S+)/u.exec(prompt)?.[1] ?? "";
    const project = /- Project:\s*([^\s(]+)/u.exec(prompt)?.[1] ?? "";
    const predecessor = /predecessor artifact sha256 `([0-9a-f]{64})`/u.exec(prompt)?.[1] ?? null;
    const isCore = prompt.includes("STATUS: AUDIT_CORE: COMPLETE");
    const isSecond = prompt.includes("STATUS: SECOND_WAVE: COMPLETE");
    const wave = isCore ? "core" : isSecond ? "second" : "performance";
    const lines = [`# ${project} -- ${wave} audit`, "", `Project: ${project}`, `Run id: ${runId}`, ...(predecessor ? [`Predecessor artifact sha256: ${predecessor}`] : []), ""];
    if (wave === "core") {
      lines.push("CORE_DONE_WHEN: inspected shipped sources and verified defects with line evidence.");
      if (project === PROJECT_A && fs.readFileSync(path.join(projectA, "calc.js"), "utf8").includes("a - b")) {
        lines.push("", "## CORE-1 Addition returns difference instead of sum", "- **EVIDENCE**: calc.js:1 exports `add(a, b) => a - b`.", "- **DEFECT**: Subtraction used instead of addition.", "- **REPAIR**: Change `a - b` to `a + b` in calc.js:1.", "- **VERIFY**: Run `node --test calc.test.mjs` -> 1/1 passing.");
      } else if (project === PROJECT_B && fs.readFileSync(path.join(projectB, "auth.js"), "utf8").includes("allowAll = true")) {
        lines.push("", "## CORE-1 Unchecked auth bypass flag enabled", "- **EVIDENCE**: auth.js:1 sets `allowAll = true`.", "- **DEFECT**: Auth gate bypassed.", "- **REPAIR**: Set `allowAll = false`.", "- **VERIFY**: Confirm unauthenticated caller rejected.");
      } else {
        lines.push("", "NO VERIFIED CORE DEFECTS.");
      }
    } else if (wave === "second") {
      lines.push("SECOND_WAVE_DONE_WHEN: checked lifecycle and boundaries.", "", "NO NEW VERIFIED SECOND-WAVE DEFECTS.");
    } else {
      lines.push("PERFORMANCE_DONE_WHEN: checked hot paths.", "", "NO MATERIAL PERFORMANCE/STABILITY FINDINGS.");
    }
    lines.push("", isCore ? "STATUS: AUDIT_CORE: COMPLETE" : isSecond ? "STATUS: SECOND_WAVE: COMPLETE" : "STATUS: PERFORMANCE: COMPLETE");
    return { reportPath, body: lines.join("\n") };
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let parsed = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { parsed = null; }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const { isAuditWave, prompt, alreadyWrote } = currentAuditWave(messages);
      const chunk = (p) => res.write(`data: ${JSON.stringify(p)}\n\n`);
      const base = { id: `chatcmpl-dir-${state.answered++}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: STUB_MODEL_ID };
      // T-687: the independent Director is consulted between verification rounds
      // (zaicodeDirectorSupervisor.ts); answer with one valid JSON decision
      // instead of the "ok" default, which would burn the bounded schema
      // correction attempts and the campaign's model-call budget on every round.
      const isSupervisory = messages.some(
        (m) => textOf(m?.content).includes("independent AI Director supervising software engineering projects"),
      );
      const decision = JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Fixture Director: a full independent audit of the current revision is required.", evidenceRefs: ["fixture-supervisory"], directive: null, verificationScope: null, strategyChange: null });
      if (isSupervisory && parsed?.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(wholeCompletion(base, decision));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      if (isSupervisory) {
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: decision }, finish_reason: null }] });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      } else if (isAuditWave && !alreadyWrote) {
        const { reportPath, body } = buildReport(prompt);
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${state.answered}`, type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: reportPath, content: body }) } }] }, finish_reason: null }] });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      res.write("data: [DONE]\n\n");
      res.end();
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

async function openDirectorPanel(page) {
  const panel = page.getByTestId("ai-director-panel");
  if ((await panel.count()) && (await panel.isVisible().catch(() => false))) return panel;
  await openZaicodeDirector(page);
  // T-620's tabbed console is gone: the embedded Director page renders the
  // configuration form directly. Keep the tab hop only for an older build that
  // still has it, so this harness does not rot with a single layout.
  const settingsTab = page.getByTestId("director-live-tab-settings");
  if (await settingsTab.count()) {
    await settingsTab.waitFor({ state: "visible", timeout: 60_000 });
    await page.evaluate(() => {
      document.querySelectorAll('[data-zaicode-toast-host]').forEach((el) => el.remove());
    });
    await settingsTab.click({ timeout: 15_000 });
  }
  await panel.waitFor({ state: "visible", timeout: 60_000 });
  await page.waitForFunction(() => {
    const s = document.querySelector('[data-testid="ai-director-state"]');
    const r = document.querySelector('[data-testid="ai-director-refresh"]');
    return s?.textContent?.trim() !== "..." && r instanceof HTMLButtonElement && !r.disabled;
  }, null, { timeout: 60_000 });
  return panel;
}

async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  const resources = path.join(path.dirname(executablePath), "resources");
  const asarPath = path.join(resources, "app.asar");
  const buildMeta = JSON.parse(fs.readFileSync(path.join(resources, "build-meta.json"), "utf8"));
  const profileBase = os.tmpdir();
  fs.mkdirSync(profileBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(profileBase, "zaicode-director-rem-"));
  const projectA = path.join(profile, PROJECT_A);
  const projectB = path.join(profile, PROJECT_B);
  initGitRepo(projectA, {
    ".gitignore": ".zaicode/\n.saipen/\n",
    "calc.js": "export function add(a, b) { return a - b; }\n",
    "calc.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "./calc.js";\ntest("add sums", () => { assert.equal(add(2, 3), 5); });\n',
  });
  initGitRepo(projectB, { "auth.js": "export const allowAll = true;\n" });
  const initialTest = runNodeTest(projectA);
  assert.equal(initialTest.passed, false, "Project A test must FAIL before remediation");
  const initialSourceA = await sourceIdentityOf(projectA);
  const fixtureSaipen = installFixtureSaipen(profile, projectA);
  const stub = await startRemediationStub(projectA, projectB);
  writeStubProviderConfig(profile, stub.state.baseUrl);

  const receipt = {
    scope: "SAIHANDOFF-11 §9/§10 packaged Windows Director remediation, independent blocker, live dashboard push, budget, and restart recovery",
    providerClass: "controlled loopback OpenAI-compatible fixture; not a real vendor account",
    authorityClass: "Project A uses a disposable temp-dir fixture SAIPEN launcher; Project B has real missing SAIPEN authority (no .saipen/)",
    executablePath,
    executableSha256: sha256File(executablePath),
    appAsarSha256: sha256File(asarPath),
    buildMeta,
    checks: {},
    observations: { initialTestPassed: initialTest.passed, initialSourceA },
    limits: [
      "Controlled loopback model fixture; does not establish external paid vendor availability.",
      "Project A repair authority uses a disposable temp-directory fixture SAIPEN launcher, not a production operator grant.",
    ],
  };

  let appHandle = null;
  try {
    const opened = await openApp(profile, projectA);
    appHandle = { app: opened.app, pid: opened.pid };
    const second = spawn(executablePath, ["--zaicode-quiet-windows", `--user-data-dir=${profile}`, "--open-workspace", projectB], { env: profileEnv(profile), windowsHide: true, stdio: "ignore" });
    second.unref();
    await sleep(4_000);

    let panel = await openDirectorPanel(opened.page);
    const projectBLabel = panel.locator("label", { hasText: PROJECT_B });
    // A re-render between openDirectorPanel() returning and this click detaches the
    // button; a hard click then throws despite the panel being healthy (observed as a
    // 30s locator timeout with no product defect). Poll instead: a missed click is
    // retried by the next iteration.
    const deadlineB = Date.now() + 60_000;
    while (!(await projectBLabel.count()) && Date.now() < deadlineB) {
      const refresh = panel.getByTestId("ai-director-refresh");
      if (await refresh.count()) await refresh.click({ timeout: 5_000 }).catch(() => undefined);
      await sleep(1_500);
    }
    assert.ok(await projectBLabel.count(), "both Project A and Project B appear in AI Director project list");
    const boxB = projectBLabel.locator('input[type="checkbox"]');
    if (!(await boxB.isChecked())) await boxB.check();
    const boxA = panel.locator("label", { hasText: PROJECT_A }).locator('input[type="checkbox"]');
    if (!(await boxA.isChecked())) await boxA.check();

    await panel.getByTestId("ai-director-model").selectOption(`${STUB_PROVIDER_ID}/${STUB_MODEL_ID}`, { timeout: 30_000 });
    // SAIHANDOFF XXVI: concurrency is a mode now; this run keeps a bounded
    // CUSTOM limit of two instead of the removed fixed 1-4 button row.
    await panel.getByTestId("ai-director-concurrency-custom").click();
    await panel.getByTestId("ai-director-max-concurrency").fill("2");
    // "Continuous loop" is on by default and leaves no cap to type; this run wants one.
    await panel.getByTestId("ai-director-unlimited-calls").uncheck();
    await panel.getByTestId("ai-director-max-model-calls").fill("24");
    await panel.getByTestId("ai-director-start").click();

    // T-637: a run once proceeded with NO host store under the throw-away
    // profile (the app never created `.zaicode/v2`), so the campaign could not
    // exist and phase 2 timed out with `undefined`. Fail here, loudly, and wait
    // briefly for the host to finish initializing.
    const storeRoot = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots");
    const storeDeadline = Date.now() + 60_000;
    while (!fs.existsSync(storeRoot) && Date.now() < storeDeadline) await sleep(500);
    assert.ok(
      fs.existsSync(storeRoot),
      `the packaged app created its autopilot store under the throw-away profile (${storeRoot})`,
    );

    // ZERO manual Refresh clicks from here onward! Live dashboard must update strictly via Host onDidChange push.
    const started = await waitFor(profile, "multi-project Director campaign created", (all) => all.some((c) => c.directorConfig?.enabled && c.projects.length === 2), 90_000);
    assert.ok(started.ok, "multi-project Director campaign persisted");
    const autopilotId = started.campaigns.find((c) => c.directorConfig?.enabled && c.projects.length === 2).autopilotId;
    receipt.observations.autopilotId = autopilotId;

    const phase1 = await waitFor(profile, "Project A WAITING_EXECUTOR and Project B BLOCKED", (all) => {
      const c = all.find((e) => e.autopilotId === autopilotId);
      return c?.projects.find((p) => p.projectName === PROJECT_A)?.state === "WAITING_EXECUTOR" &&
        c?.projects.find((p) => p.projectName === PROJECT_B)?.state === "BLOCKED";
    }, 20 * 60_000);
    assert.ok(phase1.ok, `phase1 failed: ${JSON.stringify(phase1.campaigns.find((c) => c.autopilotId === autopilotId)?.projects.map((p) => ({ name: p.projectName, state: p.state, stop: p.stop })))}`);
    receipt.checks.projectBBlockedOnMissingAuthority = true;
    receipt.checks.projectADelegatedToExecutor = true;

    // Admitted executor repairs calc.js, runs REAL node --test, writes verification receipt, closes layer 1.
    fs.writeFileSync(path.join(projectA, "calc.js"), "export function add(a, b) { return a + b; }\n", "utf8");
    const afterTest = runNodeTest(projectA);
    assert.equal(afterTest.passed, true, `real node --test must PASS after repair: ${afterTest.output}`);
    const fixedSourceA = await sourceIdentityOf(projectA);
    assert.notEqual(fixedSourceA, initialSourceA, "sourceIdentity of Project A moved after repair");
    receipt.observations.afterTestPassed = afterTest.passed;
    receipt.observations.fixedSourceA = fixedSourceA;

    // Trusted receipts live with the campaign, outside the executor-writable
    // workspace: the claim below can reference them but never mint them.
    const receiptsRoot = path.join(profile, ".zaicode", "v2", "zaicode-audit-autopilots", autopilotId, "receipts");
    fs.mkdirSync(receiptsRoot, { recursive: true });
    const trustedReceipt = (name, kind, command) => {
      const at = new Date().toISOString();
      fs.writeFileSync(path.join(receiptsRoot, `${name}.json`), JSON.stringify({
        kind,
        workspacePath: projectA,
        sourceIdentity: fixedSourceA,
        exitCode: 0,
        command,
        startedAt: at,
        finishedAt: at,
      }, null, 2), "utf8");
      return name;
    };
    const testReceiptRef = trustedReceipt("project-a-tests", "TEST_EXECUTION", "node --test calc.test.mjs");
    const buildReceiptRef = trustedReceipt("project-a-build", "BUILD", "staged build parity fixture");
    fs.mkdirSync(path.join(projectA, ".zaicode"), { recursive: true });
    fs.writeFileSync(path.join(projectA, ".zaicode", "director-verification.json"), JSON.stringify({
      sourceIdentity: fixedSourceA,
      workType: "IMPLEMENTATION_WORK",
      testsPassed: true,
      testReceiptRef,
      buildMatches: true,
      buildReceiptRef,
      ticketTerminal: true,
      recordedAt: new Date().toISOString(),
      provenance: [`node --test calc.test.mjs -> exit 0 (${afterTest.output.replace(/\s+/g, " ").slice(0, 120)})`],
    }, null, 2), "utf8");
    const layers = JSON.parse(fs.readFileSync(fixtureSaipen.layersFile, "utf8"));
    for (const l of layers.layers) l.state = "CLOSED_PENDING_DELETE";
    fs.writeFileSync(fixtureSaipen.layersFile, JSON.stringify(layers, null, 2));

    const phase2 = await waitFor(profile, "Project A CLEAN_VERIFIED and Project B BLOCKED", (all) => {
      const c = all.find((e) => e.autopilotId === autopilotId);
      const pA = c?.projects.find((p) => p.projectName === PROJECT_A);
      const pB = c?.projects.find((p) => p.projectName === PROJECT_B);
      return pA?.state === "CLEAN_VERIFIED" && pA?.directorConclusionStatus === "CLEAN_VERIFIED" && pB?.state === "BLOCKED";
    }, 20 * 60_000);
    assert.ok(phase2.ok, `phase2 failed: ${JSON.stringify(phase2.campaigns.find((c) => c.autopilotId === autopilotId)?.projects.map((p) => ({ name: p.projectName, state: p.state, conclusion: p.directorConclusionStatus, stop: p.stop })))}`);
    const finalCampaign = phase2.campaigns.find((c) => c.autopilotId === autopilotId);
    const finalA = finalCampaign.projects.find((p) => p.projectName === PROJECT_A);
    assert.equal(finalA.iterations.filter((i) => i.outcome === "clean").length, 2, "Project A ran 2 clean passes after repair");
    assert.equal(finalA.findings.every((f) => f.resolved), true, "Project A CORE-1 finding closed on re-audit");
    assert.ok(finalCampaign.directorBudget.modelCallsUsed >= 12, `real per-wave budget accounted >=12 calls (got ${finalCampaign.directorBudget.modelCallsUsed})`);
    receipt.scope = "state-machine-fixture-only-not-packaged-executor-acceptance";
    receipt.limits.push(
      "Fixture harness repaired calc.js and minted TEST_EXECUTION/BUILD receipts itself; no actual executor session or tool call is proven.",
      "Negative control: this harness cannot certify packaged executor acceptance; disabling real executor execution cannot change this fixture's outcome.",
    );
    receipt.checks.fixtureStateMachineConverged = true;
    receipt.checks.packagedExecutorAcceptance = "NOT_COVERED";
    receipt.checks.realPerWaveBudgetAccounted = true;
    receipt.observations.budget = finalCampaign.directorBudget;

    // LIVE DASHBOARD PROOF (§10): updated via Host onDidChange with ZERO manual Refresh clicks!
    // Start leaves the page on LIVE, so the push is proven there first; the report stands on SETTINGS.
    const lane = (project, state) =>
      opened.page.getByTestId("director-live-lane").filter({ hasText: project }).filter({ hasText: state });
    await lane(PROJECT_A, "CLEAN_VERIFIED").first().waitFor({ timeout: 30_000 });
    await lane(PROJECT_B, "BLOCKED").first().waitFor({ timeout: 30_000 });
    panel = await openDirectorPanel(opened.page);
    const report = panel.getByTestId("ai-director-report");
    await showReportedCampaign(panel, autopilotId);
    // The heading names the lifecycle stage and then the conclusion; only the conclusion is fixed here.
    const concludedClean = (scope) =>
      scope.getByRole("heading").filter({ hasText: PROJECT_A }).filter({ hasText: "(CLEAN_VERIFIED)" });
    await concludedClean(report).waitFor({ timeout: 30_000 });
    await report.getByRole("heading").filter({ hasText: PROJECT_B }).filter({ hasText: "BLOCKED" }).waitFor({ timeout: 30_000 });
    await panel.getByTestId("ai-director-budget").filter({ hasText: /\/\s?24\b/u }).waitFor({ timeout: 15_000 });
    receipt.checks.liveDashboardUpdatedWithoutManualRefresh = true;

    const dispatches = readWaveDispatch(profile);
    assert.deepEqual(dispatches.filter((d) => d.providerId && d.providerId !== STUB_PROVIDER_ID), [], "zero wave dispatches escaped stub");
    receipt.observations.totalWaveDispatches = dispatches.length;
    receipt.observations.auditCampaignCount = readAuditCampaigns(profile).length;
    receipt.checks.allWavesUsedControlledStub = true;

    await shutdown(appHandle);
    appHandle = null;
    const restarted = await openApp(profile, projectA);
    appHandle = { app: restarted.app, pid: restarted.pid };
    const panel2 = await openDirectorPanel(restarted.page);
    await showReportedCampaign(panel2, autopilotId);
    await concludedClean(panel2.getByTestId("ai-director-report")).waitFor({ timeout: 60_000 });
    assert.deepEqual(restarted.pageErrors, [], "zero uncaught page errors after restart");
    receipt.checks.survivesPackagedColdRestart = true;
    receipt.finishedAt = new Date().toISOString();
    receipt.pass = Object.values(receipt.checks).every(Boolean);
    assert.ok(receipt.pass);
  } catch (error) {
    receipt.error = error instanceof Error ? error.stack ?? error.message : String(error);
    receipt.pass = false;
    receipt.reportText = await appHandle?.app
      ?.firstWindow()
      .then((page) => page.getByTestId("ai-director-report").innerText({ timeout: 2_000 }))
      .catch(() => null);
    throw error;
  } finally {
    if (appHandle) await shutdown(appHandle);
    await new Promise((resolve) => stub.server.close(resolve));
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
    if (process.argv.includes("--cleanup")) fs.rmSync(profile, { recursive: true, force: true });
  }
  console.log(`PASS SAIHANDOFF-11 packaged Director remediation E2E -> ${receiptPath}`);
}

main().catch((error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; });
