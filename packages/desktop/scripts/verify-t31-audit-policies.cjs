// T31 A1 packaged acceptance: the AUDITS page posts both post-audit policies.
//
//   node packages/desktop/scripts/verify-t31-audit-policies.cjs <ZAICODE.exe> [--receipt FILE] [--keep]
//
// For each policy (REPORTS_ONLY and FIX_WITH_SAIPEN) this drives the packaged
// Audit panel's "After the audit" select and START Batch Audit on a throw-away
// profile with a local stub provider, then reads the durable batch and campaign
// the product wrote. It proves the operator can pick either mode in the UI and
// that the chosen policy is recorded on the batch and its campaign. The
// remediation-ownership consequence (SAIPEN_OWNED vs ZAICODE) is covered by the
// service tests (zaicodeAudits.test.ts, zaicodeAuditDelivery.test.ts).
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const rawArgs = process.argv.slice(2);
const positional = rawArgs.filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(positional[0] ?? path.resolve(__dirname, "../dist-next/win-unpacked/ZAICODE.exe"));
const receiptArg = rawArgs.indexOf("--receipt");
const receiptPath = receiptArg >= 0 ? rawArgs[receiptArg + 1] : path.join(path.dirname(executablePath), "t31-audit-policies.json");
const keep = rawArgs.includes("--keep");
// verify-t427-audit-autopilot reads its executable from argv[2] at load.
process.argv = [process.argv[0], process.argv[1], executablePath];

const t427 = require("./verify-t427-audit-autopilot.cjs");
const { zaicodeSidebarEntry } = require("./zaicode-surface.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function until(label, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await sleep(200);
  }
}

function findJson(root, name) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith(name)) {
        try { out.push(JSON.parse(fs.readFileSync(full, "utf8"))); } catch { /* half-written */ }
      }
    }
  };
  walk(root, 0);
  return out;
}

async function openAuditsTab(page) {
  const tab = page.locator('[data-zaicode-workspace-tab="audits"]').first();
  if ((await tab.count()) === 0 || !(await tab.isVisible().catch(() => false))) {
    await (await zaicodeSidebarEntry(page, "zaicode-sidebar-open")).click({ timeout: 15_000 });
  }
  await tab.waitFor({ state: "visible", timeout: 60_000 });
  await tab.click({ timeout: 15_000 });
}

async function runPolicy(policy) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `zaicode-t31-${policy.toLowerCase()}-`));
  const workspace = path.join(profile, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# T31 policy fixture\n");
  fs.writeFileSync(path.join(workspace, "index.js"), "export function add(a, b) { return a + b; }\n");
  const stub = await t427.startStubProvider({});
  t427.writeStubProviderConfig(profile, stub.state.baseUrl);
  const handle = { app: null, pid: 0 };
  const result = { policy, profile, checks: {}, batch: null, campaign: null };
  try {
    const opened = await t427.openApp(profile, workspace);
    handle.app = opened.app;
    handle.pid = opened.pid;
    const page = opened.page;
    await openAuditsTab(page);
    const select = page.locator('select:has(option[value="FIX_WITH_SAIPEN"])').first();
    await select.waitFor({ state: "visible", timeout: 60_000 });
    const options = await select.locator("option").evaluateAll((nodes) => nodes.map((node) => node.value));
    assert.deepEqual(options, ["REPORTS_ONLY", "FIX_WITH_SAIPEN"], "both policies are offered in the Audit panel");
    await select.selectOption(policy, { timeout: 15_000 });
    result.checks.offeredPolicies = options;
    result.checks.selected = await select.inputValue();

    await page.getByRole("button", { name: /START Batch Audit/i }).first().click({ timeout: 15_000 });
    const auditRoot = path.join(profile, ".zaicode", "v2", "zaicode-audits");
    const batch = await until(`batch recorded with ${policy}`, () =>
      findJson(path.join(auditRoot, "batches"), ".json").find((entry) => entry.postAuditPolicy === policy &&
        (entry.projects ?? []).some((project) => project.workspacePath === workspace)), 90_000);
    result.batch = {
      batchId: batch.batchId,
      postAuditPolicy: batch.postAuditPolicy,
      requestProvenance: batch.requestProvenance,
      projects: batch.projects.map((project) => ({ campaignId: project.campaignId, status: project.status })),
    };
    const campaign = await until("campaign carries the chosen policy", () => {
      const campaigns = findJson(auditRoot, "campaign.json");
      return campaigns.find((entry) => entry.workspacePath === workspace && entry.postAuditPolicy === policy) ?? null;
    }, 60_000);
    result.campaign = { campaignId: campaign.campaignId, runId: campaign.runId, postAuditPolicy: campaign.postAuditPolicy };
    result.checks.batchPolicy = batch.postAuditPolicy;
    result.checks.campaignPolicy = campaign.postAuditPolicy;
    result.passed = true;
    return result;
  } catch (error) {
    result.error = String(error?.stack ?? error).slice(0, 1200);
    throw error;
  } finally {
    if (handle.app) await t427.shutdown(handle).catch(() => undefined);
    stub.server.closeAllConnections?.();
    stub.server.close();
    if (!keep) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    else result.profile = profile;
  }
}

async function main() {
  const receipt = {
    ticket: "T31-A1",
    executablePath,
    executableSha256: sha256(executablePath),
    asarSha256: sha256(path.join(path.dirname(executablePath), "resources", "app.asar")),
    startedAt: new Date().toISOString(),
    runs: [],
    pass: false,
  };
  try {
    for (const policy of ["REPORTS_ONLY", "FIX_WITH_SAIPEN"]) receipt.runs.push(await runPolicy(policy));
    receipt.pass = receipt.runs.every((run) => run.passed &&
      run.checks.batchPolicy === run.policy && run.checks.campaignPolicy === run.policy);
    assert.ok(receipt.pass, "both audit policies were selected in the packaged UI and recorded on batch and campaign");
    console.log(`PASS T31 A1 packaged audit policies: ${receipt.runs.map((run) => `${run.policy}->batch+campaign`).join(", ")}`);
  } catch (error) {
    receipt.error = String(error?.stack ?? error).slice(0, 2000);
    console.error(`FAIL T31 A1 packaged audit policies: ${error?.message ?? error}`);
    process.exitCode = 1;
  } finally {
    receipt.finishedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  }
}

void main();
