import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";

function validWaveReport(
  waveId: string,
  runId: string,
  tickets: readonly { id: string; title: string; defect: string; repair: string }[],
  predecessor?: string,
): string {
  const wave = ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((entry) => entry.id === waveId)!;
  const lines: string[] = [`# AUDIT ${waveId.toUpperCase()}`, `Project: CalcRepo`, `Run: ${runId}`];
  if (predecessor) lines.push(`Predecessor: ${predecessor}`);
  lines.push(`${wave.doneMarker} verified inspection complete.`);
  for (const ticket of tickets) {
    lines.push(`### ${ticket.id} ${ticket.title}`);
    lines.push("EVIDENCE: calc.js:1-2");
    lines.push(wave.id === "performance" ? `ISSUE: ${ticket.defect}` : `DEFECT: ${ticket.defect}`);
    lines.push(wave.id === "performance" ? `OPTIMIZE: ${ticket.repair}` : `REPAIR: ${ticket.repair}`);
    if (wave.id === "performance") lines.push("GUARDRAIL: keep linear time");
    if (wave.classifications) lines.push(`CLASSIFICATION: ${wave.classifications[0]}`);
    lines.push("VERIFY: run unit check on calc.js");
  }
  if (tickets.length === 0) lines.push(wave.noFindingsMarker);
  lines.push(wave.terminalLine);
  return `${lines.join("\n")}\n`;
}

function directorConfig(project: { workspaceKey: string; workspacePath: string; projectName: string }): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "anthropic/director-independent-supervisor",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: "high",
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{ ...project, watching: true, acceptanceCriteria: "calc() handles both add and divide-by-zero" }],
    budgets: {
      auditDepth: "quick",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 100,
      unlimitedModelCalls: false,
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

function hashFile(filePath: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 16)}`;
}

/**
 * Primary Acceptance Scenario (SAIHANDOFF §20, service-level real-file integration):
 * 1. Disposable workspace starts with incomplete implementation (2 real defects).
 * 2. Executor completes turn 1 -> Director binds existing executor without interruption.
 * 3. Independent Director model reasons -> dispatches verification -> Round 1 defect found.
 * 4. Host delivers corrective instruction -> executor repairs Defect #1 on disk (digest changes).
 * 5. Director re-reasons -> dispatches Round 2 verification -> Residual Defect #2 found.
 * 6. Host delivers second corrective instruction -> executor repairs Defect #2 on disk (digest changes).
 * 7. Independent verification confirms clean -> Director enters persistent watching.
 * 8. Restart (fresh service instance on same durable store) -> new work arrives -> automatically supervised.
 * 9. Negative control: disabling executor prevents source mutation and prevents convergence.
 */
test("Primary recursive acceptance: 2 substantive corrective rounds + real disk repairs + restart + negative control", async () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-recursive-acc-"));
  const storeRoot = join(root, "store");
  const repoDir = join(root, "disposable-repo");
  const srcFile = join(repoDir, "calc.js");
  try {
    writeFileSync(
      join(root, "README.md"),
      "recursive acceptance temp root\n",
      "utf8",
    );
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });
    // Initial incomplete implementation: bug 1 (add subtracts), bug 2 (divide doesn't guard 0).
    writeFileSync(
      srcFile,
      "export function add(a, b) { return a - b; }\nexport function divide(a, b) { return a / b; }\n",
      "utf8",
    );
    const initialDigest = hashFile(srcFile);
    writeFileSync(join(repoDir, "calc.check.mjs"), [
      'import assert from "node:assert/strict";',
      'import { add, divide } from "./calc.js";',
      'assert.equal(add(3, 2), 5);',
      'assert.throws(() => divide(1, 0), RangeError);',
    ].join("\n"));

    const project = { workspaceKey: "ws-calc", workspacePath: repoDir, projectName: "CalcRepo" };
    let auditSeq = 0;
    const audits = new Map<string, ZaicodeAuditCampaign>();
    const waveReports = new Map<string, string>();
    const supervisoryDecisionsSeen: string[] = [];
    const executorDeliveries: string[] = [];
    let executorEnabled = true;

    const buildService = () => {
      const store = createZaicodeAuditAutopilotStore({ rootDir: () => storeRoot });
      return new ZaicodeAuditAutopilotService({
        store,
        audit: {
          async settle() {},
          async generate(_proj, opts) {
            auditSeq += 1;
            const id = `ac-${auditSeq}`;
            const runId = `run-${auditSeq}`;
            const rev = hashFile(srcFile);
            const code = readFileSync(srcFile, "utf8");
            const hasBug1 = code.includes("return a - b");
            const hasBug2 = !code.includes("if (b === 0)");
            const coreTickets = hasBug1
              ? [{ id: "CORE-1", title: "add subtracts instead of adding", defect: "add(a, b) returns a - b", repair: "change to return a + b" }]
              : hasBug2
                ? [{ id: "CORE-2", title: "divide lacks zero guard", defect: "divide(a, 0) returns Infinity", repair: "throw RangeError when b === 0" }]
                : [];
            // 修复依据:校验门 (zaicode-audit-validate.ts §4) 要求 dependsOn 波的报告
            // 内嵌前一 artifact 的 sha256 (predecessor.resultSha256),写文件名会被拒收,
            // 导致第一轮审计永远 AUDIT_INCOMPLETE、修复循环无法启动。
            const sha = (s: string) => createHash("sha256").update(s).digest("hex");
            const coreText = validWaveReport("core", runId, coreTickets);
            const secondText = validWaveReport("second", runId, [], sha(coreText));
            const perfText = validWaveReport("performance", runId, [], sha(secondText));
            // 修复依据:evidence 校验 (zaicodeAuditAutopilotEvidence.ts) 要求 readCombined
            // 返回的字节 sha256 与 campaign.combined.sha256 完全一致,只回 core 文本会被
            // 判为 "combined handoff artifact changed",循环无法进入迭代记录。
            const combinedText = `${coreText}${secondText}${perfText}`;
            waveReports.set(`${id}:core`, coreText);
            waveReports.set(`${id}:second`, secondText);
            waveReports.set(`${id}:performance`, perfText);
            waveReports.set(`${id}:combined`, combinedText);
            const camp = {
              schemaVersion: 2,
              campaignId: id,
              profileId: "quick3",
              runId,
              projectName: "CalcRepo",
              workspaceKey: "ws-calc",
              workspacePath: repoDir,
              status: "complete",
              postAuditPolicy: "REPORTS_ONLY",
              sourceIdentity: rev,
              modelIdentity: "anthropic/auditor-model",
              effectiveModelIdentity: "anthropic/auditor-model",
              directorPrompt: opts?.directorPrompt,
              waves: [
                { waveId: "core", status: "done", reportFile: "core.md", resultSha256: sha(coreText), attempt: 1, findings: coreTickets.length, rejectReason: null },
                { waveId: "second", status: "done", reportFile: "second.md", resultSha256: sha(secondText), attempt: 1, findings: 0, rejectReason: null },
                { waveId: "performance", status: "done", reportFile: "performance.md", resultSha256: sha(perfText), attempt: 1, findings: 0, rejectReason: null },
              ],
              combined: { file: "combined.md", sha256: sha(combinedText) },
              findings: coreTickets.length,
              delivery: {
                state: "delivered",
                rel: `audit/layer-${auditSeq}.md`,
                bodySha256: sha(coreText),
              },
            } as unknown as ZaicodeAuditCampaign;
            audits.set(id, camp);
            return camp;
          },
          async work(id) {
            return audits.get(id) ?? null;
          },
          async getCampaign(id) {
            return audits.get(id) ?? null;
          },
          async cancel(id) {
            const c = audits.get(id);
            if (c) c.status = "cancelled";
            return c ?? null;
          },
          async retry(id) {
            return audits.get(id) ?? null;
          },
          async fixWithSaipen(id) {
            return audits.get(id) ?? null;
          },
          async readReport(id, waveId) {
            return waveReports.get(`${id}:${waveId}`) ?? null;
          },
          async readCombined(id) {
            return waveReports.get(`${id}:combined`) ?? null;
          },
          async sourceIdentityOf() {
            return hashFile(srcFile);
          },
        },
        jobs: { async get() { return null; } },
        readGrant: async () => ({
          granted: true,
          detail: "authorized",
          grant: {
            authoritySource: "E-500",
            scope: "goal_complete",
            goalIngress: "goal-fedcba9876543210",
            checkpointDue: false,
            detail: "authorized",
          },
        }),
        readLayer: async (_path, _rel, sourceIdentity, at) => ({
          phase: "closed",
          sourceIdentity,
          detail: "executor finished repair",
          at,
        }),
        resolveDirectorSession: async () => ({
          status: "RESOLVED",
          workspaceIdentity: "ws-calc",
          sessionId: "sess-exec-live",
          executorIdentity: "agent-exec",
          goalGeneration: "goal-fedcba9876543210",
          relatedWorkId: null,
          resolutionSource: "work_executor_session",
        }),
        postDirectorSessionMessage: async (msg) => {
          executorDeliveries.push(msg.text);
          // Controlled executor applies only the current finding's requested implementation.
          if (executorEnabled) {
            const code = readFileSync(srcFile, "utf8");
            const fixes = [...msg.text.matchAll(/\*\*Required Implementation:\*\*\s*\n\s*- ([^\n]+)/g)].map((hit) => hit[1]);
            if (fixes.includes("change to return a + b")) {
              writeFileSync(srcFile, code.replace("return a - b;", "return a + b;"), "utf8");
            } else if (fixes.includes("throw RangeError when b === 0")) {
              writeFileSync(
                srcFile,
                code.replace(
                  "return a / b;",
                  "if (b === 0) throw new RangeError('div0'); return a / b;",
                ),
                "utf8",
              );
            }
          }
          return {
            queued: true,
            admissionState: "ADMITTED",
            pendingInputId: msg.inputId,
            authoritativeCommandId: `cmd-${executorDeliveries.length}`,
          };
        },
        // 修复依据:conclusion 门 (D3, zaicodeDirectorEvidenceTrust.ts) 只信任
        // Host 写在 receipts 根下的执行回执,executor 的 claim 只是指认。
        // 模拟 executor 在自己 workspace 发布 claim 文件,与生产同构;
        // 过期 claim 由下游 resolver 拒绝,这里不做美化。
        readVerificationEvidence: async (_workspacePath, _sourceIdentity) => {
          try {
            const raw = readFileSync(join(repoDir, "director-verification.json"), "utf8");
            return JSON.parse(raw) as ZaicodeDirectorVerificationReceipt;
          } catch {
            return null;
          }
        },
        generateDirectorText: async () => {
          const action = "REQUEST_FULL_A3";
          supervisoryDecisionsSeen.push(action);
          return {
            modelIdentity: "anthropic/director-independent-supervisor",
            text: JSON.stringify({
              action,
              rationale: `Independent Director evaluated ${action} for CalcRepo.`,
              evidenceRefs: [hashFile(srcFile)],
              directive: null,
              verificationScope: null,
              strategyChange: null,
            }),
          };
        },
      });
    };

    const service1 = buildService();
    const started = await service1.start({
      operatorActionId: "op-recursive-1",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig(project),
      projects: [project],
    });
    // Bind already-running executor without interruption.
    await service1.reconcileExecutorSession({
      autopilotId: started.autopilotId,
      workspaceKey: "ws-calc",
      candidateSessionId: "sess-exec-live",
      reason: "initial_bind",
    });

    // Host runner: durable trusted receipts OUTSIDE the audited workspace (D3),
    // recorded for each observed revision, exactly as the production Host
    // records the executor's declared verification commands.
    let receiptSeq = 0;
    let lastReceiptDigest: string | null = null;
    const hostRecordsTrustedReceipts = (digest: string) => {
      if (digest === lastReceiptDigest) return;
      lastReceiptDigest = digest;
      const testRun = spawnSync(process.execPath, ["--test", "calc.check.mjs"], { cwd: repoDir, windowsHide: true });
      const buildRun = spawnSync(process.execPath, ["--check", "calc.js"], { cwd: repoDir, windowsHide: true });
      if (testRun.status !== 0 || buildRun.status !== 0) return;
      receiptSeq += 1;
      const receiptsDir = join(storeRoot, started.autopilotId, "receipts");
      mkdirSync(receiptsDir, { recursive: true });
      const stamp = new Date().toISOString();
      const base = { workspacePath: repoDir, sourceIdentity: digest, exitCode: 0, startedAt: stamp, finishedAt: stamp };
      writeFileSync(
        join(receiptsDir, `test-r${receiptSeq}.json`),
        JSON.stringify({ kind: "TEST_EXECUTION", command: "node --test calc.check.mjs", ...base }, null, 2),
        "utf8",
      );
      writeFileSync(
        join(receiptsDir, `build-r${receiptSeq}.json`),
        JSON.stringify({ kind: "BUILD", command: "node --check calc.js", ...base }, null, 2),
        "utf8",
      );
      // Executor publishes its claim inside its own workspace.
      writeFileSync(
        join(repoDir, "director-verification.json"),
        JSON.stringify(
          {
            sourceIdentity: digest,
            workType: "IMPLEMENTATION_WORK",
            testsPassed: true,
            testReceiptRef: `test-r${receiptSeq}`,
            buildMatches: true,
            buildReceiptRef: `build-r${receiptSeq}`,
            packagedAcceptanceRequired: false,
            packagedAcceptancePassed: null,
            packagedReceiptRef: null,
            ticketTerminal: null,
            ticketId: null,
            verifiedCriteria: ["calc() handles both add and divide-by-zero"],
            blockers: [],
            provenance: ["executor ran unit check on calc.js (RED before repair, GREEN after)"],
          },
          null,
          2,
        ),
        "utf8",
      );
    };

    // Step loop: Round 1 audit -> finds CORE-1 -> delivers -> executor fixes add() on disk ->
    // Round 2 audit -> finds CORE-2 -> delivers -> executor fixes divide() on disk ->
    // Clean audit 1 & Clean audit 2 -> convergence!
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      await service1.step(started.autopilotId);
      // Host runner records trusted receipts for the revision it just observed.
      hostRecordsTrustedReceipts(hashFile(srcFile));
      const snap = await service1.load(started.autopilotId);
      if (snap?.projects[0]?.state === "CLEAN_VERIFIED" || snap?.projects[0]?.state === "QUIESCENT") {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }

    const finalDigest = hashFile(srcFile);
    assert.notEqual(finalDigest, initialDigest, "real disk source file must have been repaired");
    const finalSource = readFileSync(srcFile, "utf8");
    assert.match(finalSource, /return a \+ b;/, "Round 1 substantive repair landed");
    assert.match(finalSource, /if \(b === 0\)/, "Round 2 substantive repair landed");
    assert.ok(executorDeliveries.length >= 2, "at least two corrective deliveries reached executor");
    assert.ok(supervisoryDecisionsSeen.length >= 2, "independent Director model reasoned across rounds");
    const converged = await service1.load(started.autopilotId);
    assert.equal(converged?.projects[0]?.directorConclusionStatus, "CLEAN_VERIFIED");

    // Restart: instantiate fresh service over the SAME durable store, inject new work -> auto-supervised!
    const service2 = buildService();
    const afterRestart = await service2.load(started.autopilotId);
    assert.ok(afterRestart, "campaign survived restart");
    await service2.admitDirectorLifecycle(started.autopilotId, {
      eventId: "post-restart-turn-1",
      at: new Date().toISOString(),
      kind: "EXECUTOR_HAND_BACK",
      workspaceKey: "ws-calc",
      sourceIdentity: finalDigest,
      outcome: "completed",
      executorSessionId: "sess-exec-live",
      executorReplySummary: "Added subtract() helper after restart",
      evidence: ["post-restart turn completed"],
    });
    const reopened = await service2.load(started.autopilotId);
    assert.equal(reopened?.projects[0]!.lastExecutorReplySummary, "Added subtract() helper after restart");

    // Negative control: disabling executor prevents source mutation and prevents convergence on a buggy file!
    executorEnabled = false;
    writeFileSync(srcFile, "export function add(a, b) { return a - b; }\n", "utf8");
    const negDigestBefore = hashFile(srcFile);
    const negCamp = await service2.start({
      operatorActionId: "op-negative-control",
      mode: "BOUNDED",
      maxIterations: 2,
      directorConfig: {
        ...directorConfig(project),
        mode: "BOUNDED",
        budgets: { ...directorConfig(project).budgets, maxIterations: 2 },
      },
      projects: [project],
    });
    await service2.step(negCamp.autopilotId);
    await service2.step(negCamp.autopilotId);
    const negAfter = await service2.load(negCamp.autopilotId);
    assert.equal(hashFile(srcFile), negDigestBefore, "negative control: source stays broken when executor disabled");
    assert.notEqual(negAfter?.projects[0]!.state, "CLEAN_VERIFIED", "negative control must NOT converge");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
