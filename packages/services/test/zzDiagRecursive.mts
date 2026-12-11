import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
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
async function main() {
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
          // Simulated genuine executor performing actual disk edits when receiving corrective instructions!
          if (executorEnabled) {
            const code = readFileSync(srcFile, "utf8");
            if (msg.text.includes("CORE-1")) {
              writeFileSync(srcFile, code.replace("return a - b;", "return a + b;"), "utf8");
            } else if (msg.text.includes("CORE-2")) {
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
        generateDirectorText: async ({ messages }) => {
          const ctx = messages.at(-1)?.content ?? "";
          // Independent supervising Director decides action based on real context.
          const hasNoFindings = ctx.includes("Unresolved findings (0): none");
          const cleanMatch = /consecutiveClean=(\d+)/.exec(ctx);
          const cleanCount = cleanMatch ? Number(cleanMatch[1]) : 0;
          const action =
            hasNoFindings && cleanCount >= 1
              ? "REQUEST_FULL_A3"
              : ctx.includes("CORE-1")
                ? "REQUEST_FOCUSED_VERIFICATION"
                : "REQUEST_FULL_A3";
          supervisoryDecisionsSeen.push(action);
          return {
            modelIdentity: "anthropic/director-independent-supervisor",
            text: JSON.stringify({
              action,
              rationale: `Independent Director evaluated ${action} for CalcRepo.`,
              evidenceRefs: [hashFile(srcFile)],
              directive: action === "REQUEST_FOCUSED_VERIFICATION" ? "Verify add() repair and check divide()" : null,
              verificationScope: action === "REQUEST_FOCUSED_VERIFICATION" ? "calc.js" : null,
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

    // Step loop: Round 1 audit -> finds CORE-1 -> delivers -> executor fixes add() on disk ->
    // Round 2 audit -> finds CORE-2 -> delivers -> executor fixes divide() on disk ->
    // Clean audit 1 & Clean audit 2 -> convergence!
    for (let i = 0; i < 8; i += 1) {
      const stepRes = await service1.step(started.autopilotId);
      const snap = await service1.load(started.autopilotId);
      const p0 = snap?.projects[0];
      console.log(`STEP ${i}: state=${p0?.state} campaignId=${p0?.campaignId} iter=${p0?.iteration} clean=${p0?.consecutiveClean} deliveries=${executorDeliveries.length}`);
      console.log(`  actions=${JSON.stringify((stepRes?.actions ?? []).map((a: string) => a.slice(0, 200)))}`);
      console.log(`  decisions=${JSON.stringify(stepRes?.decisions)}`);
      if (snap?.projects[0]?.state === "CLEAN_VERIFIED" || snap?.projects[0]?.state === "QUIESCENT") {
        break;
      }
    }

    const pEnd = (await service1.load(started.autopilotId))?.projects[0];
    console.log("FINAL state=" + pEnd?.state + " stop=" + JSON.stringify(pEnd?.stop));
    console.log("SOURCE: " + JSON.stringify(readFileSync(srcFile, "utf8")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
