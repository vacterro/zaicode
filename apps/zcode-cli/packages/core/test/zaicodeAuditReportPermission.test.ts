import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AUDIT_REPORT_PREAPPROVED_RULE_ID,
  isAuditReportWrite,
  resolveZaicodAuditStoreRoot,
} from "../src/permission/audit-report-path.js";
import {
  AUDIT_DIAGNOSTIC_REFUSED_RULE_ID,
  AUDIT_DIAGNOSTIC_RULE_ID,
  isZaicodAuditDiagnosticCommand,
} from "../src/permission/audit-diagnostic-policy.js";
import { PermissionService } from "../src/permission/service.js";
import { isZaicodeProductMode } from "@zcode/shared";

// 2026-10-24 的真实故障：审计 agent 跑在 plan 模式里，每个 wave 的产出（报告文件）
// 被 mode.plan.nonReadOnly 拒掉，job 却报 completed，campaign 永远卡在
// "the core artifact file is not on disk"。42 个 campaign、0 个完成的 wave。

const ROOT = "C:\\Users\\op\\.zaicode\\v2\\zaicode-audits";
const CAMPAIGN = "c0a0fe40-6b79-429b-9e8e-748b3aba6530";

function write(filePath: string) {
  return { toolName: "Write", input: { file_path: filePath, content: "# report" } };
}

test("the audit store root uses the data base dir and the product-mode root name", () => {
  const env = { ZCODE_DATA_BASE_DIR: "D:\\data" } as NodeJS.ProcessEnv;
  // 产品身份由 `isZaicodeProductMode()` 决定（打包版 main 进程注入 ZCODE_ZAICODE_MODE），
  // 它读的是本进程的真实状态，不是参数里那个 env；因此这里只断言根名与之一致，
  // 而不是假设测试进程处于哪种身份。
  const expectedRootName = isZaicodeProductMode() ? ".zaicode" : ".zcode";
  assert.equal(resolveZaicodAuditStoreRoot(env), `D:\\data\\${expectedRootName}\\v2\\zaicode-audits`);

  // 数据根缺省时回落到 HOME，与 services 的 getDataBaseDir() 同一优先级。
  assert.equal(
    resolveZaicodAuditStoreRoot({ HOME: "E:\\home" } as NodeJS.ProcessEnv),
    `E:\\home\\${expectedRootName}\\v2\\zaicode-audits`,
  );
});

test("a wave report inside the audit store is allowed", () => {
  assert.equal(
    isAuditReportWrite({
      ...write(`${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`),
      auditRoot: ROOT,
      workingDirectory: "V:\\repo",
      campaignId: CAMPAIGN,
    }),
    true,
  );
});

test("the combined handoff and every wave name are all allowed", () => {
  for (const name of [
    "_ZCode__01_AUDIT_CORE.md",
    "_ZCode__02_AUDIT_SECOND_WAVE.md",
    "_ZCode__03_AUDIT_PERFORMANCE.md",
    "_ZCode__00_AUDIT_ALL_3.md",
  ]) {
    assert.equal(
      isAuditReportWrite({ ...write(`${ROOT}\\${CAMPAIGN}\\${name}`), auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
      true,
      name,
    );
  }
});

test("a relative report path resolves against the working directory", () => {
  assert.equal(
    isAuditReportWrite({
      ...write(`.zaicode/v2/zaicode-audits/${CAMPAIGN}/_ZCode__01_AUDIT_CORE.md`),
      auditRoot: "C:\\Users\\op\\.zaicode\\v2\\zaicode-audits",
      workingDirectory: "C:\\Users\\op",
      campaignId: CAMPAIGN,
    }),
    true,
  );
});

test("anything else in the store is not a report", () => {
  for (const name of ["campaign.json", "batches\\batch-1.json", "notes.md", "_ZCode__01_AUDIT_CORE.md.bak"]) {
    assert.equal(
      isAuditReportWrite({ ...write(`${ROOT}\\${CAMPAIGN}\\${name}`), auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
      false,
      name,
    );
  }
});

test("a report-shaped name outside the audit store is not allowed", () => {
  assert.equal(
    isAuditReportWrite({
      ...write("V:\\repo\\_ZCode__01_AUDIT_CORE.md"),
      auditRoot: ROOT,
      workingDirectory: "V:\\repo",
      campaignId: CAMPAIGN,
    }),
    false,
  );
});

test("traversal out of the store and cross-drive targets are rejected", () => {
  // 这一条是 `..` 守卫的独立证据：目标只有两段（`..` 和报告名），文件名检查会放行，
  // 只有"必须落在审计库之内"把它挡住。少了那个判断，审计 agent 就能写到库外去。
  assert.equal(
    isAuditReportWrite({
      ...write(`${ROOT}\\..\\_ZCode__01_AUDIT_CORE.md`),
      auditRoot: ROOT,
      workingDirectory: "V:\\repo",
      campaignId: CAMPAIGN,
    }),
    false,
  );
  assert.equal(
    isAuditReportWrite({
      ...write(`${ROOT}\\${CAMPAIGN}\\..\\..\\..\\Windows\\_ZCode__01_AUDIT_CORE.md`),
      auditRoot: ROOT,
      workingDirectory: "V:\\repo",
      campaignId: CAMPAIGN,
    }),
    false,
  );
  assert.equal(
    isAuditReportWrite({
      ...write("D:\\evil\\_ZCode__01_AUDIT_CORE.md"),
      auditRoot: ROOT,
      workingDirectory: "V:\\repo",
      campaignId: CAMPAIGN,
    }),
    false,
  );
});

test("only Write qualifies, and a missing working directory fails closed", () => {
  const target = `${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`;
  assert.equal(
    isAuditReportWrite({ toolName: "Edit", input: { file_path: target }, auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
    false,
  );
  assert.equal(
    isAuditReportWrite({ toolName: "ApplyPatch", input: { file_path: target }, auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
    false,
  );
  assert.equal(
    isAuditReportWrite({ toolName: "Write", input: { file_path: target }, auditRoot: ROOT, campaignId: CAMPAIGN }),
    false,
  );
  assert.equal(
    isAuditReportWrite({ ...write(target), auditRoot: "", workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
    false,
  );
});

test("plan mode still denies every other write", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const context = {
    mode: "plan" as const,
    workingDirectory: "V:\\repo",
    riskLevel: "medium" as const,
  };
  const denied = service.checkPermission(
    { ...context, ...write("V:\\repo\\src\\index.ts") },
    { readOnly: false },
  );
  assert.equal(denied.decision, "deny");
  assert.equal(denied.ruleId, "mode.plan.nonReadOnly");

  const bash = service.checkPermission(
    { ...context, toolName: "Bash", input: { command: "echo hi" } },
    { readOnly: false, destructive: true },
  );
  assert.equal(bash.decision, "deny");
});

test("plan mode lets an audit wave write its own report and names the rule", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const decision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      ...write(`${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`),
    },
    { readOnly: false },
  );
  assert.equal(decision.decision, "allow");
  assert.equal(decision.ruleId, AUDIT_REPORT_PREAPPROVED_RULE_ID);
});

test("plan mode admits a Direct Review report in its own run directory", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const review = `direct-${CAMPAIGN}`;
  const report = `${ROOT}\\${review}\\Repo__00_DIRECT_REVIEW.md`;
  const check = (filePath: string, auditCampaignId: string) => service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId,
      ...write(filePath),
    },
    { readOnly: false },
  );

  assert.equal(check(report, review).ruleId, AUDIT_REPORT_PREAPPROVED_RULE_ID);
  assert.equal(check(report, CAMPAIGN).decision, "deny");
  assert.equal(check(`${ROOT}\\${CAMPAIGN}\\Repo__00_DIRECT_REVIEW.md`, CAMPAIGN).decision, "deny");
  assert.equal(check(`${ROOT}\\${review}\\Repo__01_AUDIT_CORE.md`, review).decision, "deny");
  assert.equal(check(`${ROOT}\\${review}\\direct-review.json`, review).decision, "deny");
  assert.equal(check("V:\\repo\\Repo__00_DIRECT_REVIEW.md", review).decision, "deny");
});

test("a project deny rule still wins over the audit report allowance", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const decision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      ...write(`${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`),
    },
    { readOnly: false },
    {
      version: 1,
      deny: [{ toolName: "Write", ruleContent: "*" }],
    } as never,
  );
  assert.equal(decision.decision, "deny");
  assert.equal(decision.ruleId, "rule.project.deny");
});

test("T-428: a plan-mode Write to a different campaign's report path is denied while the session's own campaign report path is allowed", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const otherCampaign = "other-campaign-1234-5678-90ab";

  // Own campaign: allowed
  const ownDecision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      ...write(`${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`),
    },
    { readOnly: false },
  );
  assert.equal(ownDecision.decision, "allow");
  assert.equal(ownDecision.ruleId, AUDIT_REPORT_PREAPPROVED_RULE_ID);

  // Different campaign: denied (nonReadOnly rule)
  const otherDecision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      ...write(`${ROOT}\\${otherCampaign}\\_ZCode__01_AUDIT_CORE.md`),
    },
    { readOnly: false },
  );
  assert.equal(otherDecision.decision, "deny");
  assert.equal(otherDecision.ruleId, "mode.plan.nonReadOnly");
});

test("T-428: a plan-mode Write without auditCampaignId fails closed (denied)", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const decision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      // auditCampaignId absent
      ...write(`${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`),
    },
    { readOnly: false },
  );
  assert.equal(decision.decision, "deny");
  assert.equal(decision.ruleId, "mode.plan.nonReadOnly");
});

test("T-428: isAuditReportWrite requires matching campaignId and fails closed on mismatch or absence", () => {
  const target = `${ROOT}\\${CAMPAIGN}\\_ZCode__01_AUDIT_CORE.md`;
  // 1. matching campaignId -> allowed
  assert.equal(
    isAuditReportWrite({ ...write(target), auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: CAMPAIGN }),
    true,
  );
  // 2. mismatched campaignId -> denied
  assert.equal(
    isAuditReportWrite({ ...write(target), auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: "other-campaign" }),
    false,
  );
  // 3. missing campaignId -> denied
  assert.equal(
    isAuditReportWrite({ ...write(target), auditRoot: ROOT, workingDirectory: "V:\\repo" }),
    false,
  );
  // 4. empty campaignId -> denied
  assert.equal(
    isAuditReportWrite({ ...write(target), auditRoot: ROOT, workingDirectory: "V:\\repo", campaignId: "  " }),
    false,
  );
});

// ---------------------------------------------------------------------------
// T-686 / SAIHANDOFF MODE 2 §5: the audit may run verification commands
// ---------------------------------------------------------------------------

test("T-686: the audit diagnostic policy accepts real verification commands", () => {
  for (const command of [
    "pnpm typecheck",
    "pnpm test",
    "cd packages/ui && pnpm typecheck",
    "pnpm --filter @zcode/ui exec node --import tsx --test test/zaicodeT686.test.ts",
    "node --import tsx --test test/zaicodeAuditAutopilot.test.ts",
    "node --test --test-concurrency=4 test/foo.test.ts",
    "npx tsc --noEmit -p packages/ui/tsconfig.json",
    "cargo test",
    "cargo fmt --check",
    "go test ./...",
    "pytest -q",
    "python -m pytest tests/",
    "dotnet test",
    "make check",
  ]) {
    assert.equal(isZaicodAuditDiagnosticCommand(command), true, command);
  }
});

test("T-686: the audit diagnostic policy refuses commands that could write or run arbitrary code", () => {
  for (const command of [
    "rm -rf src",
    "pnpm add left-pad",
    "pnpm install",
    "git reset --hard",
    "git checkout -- src",
    "node -e \"require('fs').writeFileSync('src/x.ts','')\"",
    "node scripts/bundle-zaicode.mjs",
    "python -c \"open('src/x','w')\"",
    "pnpm typecheck > report.txt",
    "pnpm test && rm -rf src",
    "echo hi; pnpm add left-pad",
    "pnpm test | tee out.txt",
    "cat $(echo secret)",
    "cat `whoami`",
    "bash -lc 'pnpm test'",
    "pnpm lint --fix",
    "pnpm test -u",
    "pnpm test --updateSnapshot",
    "pnpm test --write",
    "pnpm typecheck && git commit -m sneaky",
    "",
  ]) {
    assert.equal(isZaicodAuditDiagnosticCommand(command), false, command);
  }
});

test("T-686: an audit turn may run an authorized verification command in plan mode", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const decision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      toolName: "Bash",
      input: { command: "pnpm typecheck" },
    },
    { readOnly: false },
  );
  assert.equal(decision.decision, "allow");
  assert.equal(decision.ruleId, AUDIT_DIAGNOSTIC_RULE_ID);
});

test("T-686: an audit turn's source-mutating command is refused with its own rule", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const bash = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      toolName: "Bash",
      input: { command: "rm -rf src" },
    },
    { readOnly: false, destructive: true },
  );
  assert.equal(bash.decision, "deny");
  assert.equal(bash.ruleId, AUDIT_DIAGNOSTIC_REFUSED_RULE_ID);

  const sourceWrite = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      auditCampaignId: CAMPAIGN,
      ...write("V:\\repo\\src\\index.ts"),
    },
    { readOnly: false },
  );
  assert.equal(sourceWrite.decision, "deny");
  assert.equal(sourceWrite.ruleId, "mode.plan.nonReadOnly");
});

test("T-686: a plain plan-mode session (no audit campaign) still cannot run the same command", () => {
  const service = new PermissionService({
    allowedTools: new Set(),
    disallowedTools: new Set(),
    autoApproveHighRisk: false,
    allowMediumRiskInAutoMode: false,
    auditStoreRoot: () => ROOT,
  });
  const decision = service.checkPermission(
    {
      mode: "plan",
      workingDirectory: "V:\\repo",
      riskLevel: "medium",
      toolName: "Bash",
      input: { command: "pnpm typecheck" },
    },
    { readOnly: false },
  );
  assert.equal(decision.decision, "deny");
  assert.equal(decision.ruleId, "mode.plan.nonReadOnly");
});
