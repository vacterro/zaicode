import {
  discoverDurableDirectorChallengeReceipts,
  type QualityEvidenceResolverPort,
} from "@zcode/core";
import type { SessionId, SessionStorePort } from "@zcode/contracts";
import type { ZaicodeQualityEvidenceReceipt } from "@zcode/shared";

/**
 * Host-owned authoritative evidence resolver wired into every protocol session.
 * Reads durable tool/session receipts and existing Director/AuditLoop artifacts
 * without creating an unconnected evidence store.
 */
export function createHostQualityEvidenceResolver(input: {
  sessionStore?: SessionStorePort;
  workspacePath?: string;
  /** Test seam for the durable audit store; production uses the operator profile. */
  auditsRoot?: string;
}): QualityEvidenceResolverPort {
  return async ({ sessionId, targetId, objective, workspaceRoot, sourceFingerprint, policyVersion }) => {
    const receipts: ZaicodeQualityEvidenceReceipt[] = [];
    const root = workspaceRoot ?? input.workspacePath;
    if (root) {
      receipts.push(
        ...discoverDurableDirectorChallengeReceipts({
          workspaceRoot: root,
          goalId: targetId,
          ...(objective ? { objective } : {}),
          sourceFingerprint,
          ...(policyVersion !== undefined ? { policyVersion } : {}),
          ...(input.auditsRoot ? { auditsRoot: input.auditsRoot } : {}),
        }),
      );
    }
    const store = input.sessionStore;
    if (store?.sessionEntries) {
      try {
        const entries = await store.sessionEntries({
          sessionID: sessionId as SessionId,
          type: "v4/quality_evidence",
        });
        for (const entry of entries) {
          const data = entry.data as Partial<ZaicodeQualityEvidenceReceipt> | null | undefined;
          if (!data || typeof data.obligationId !== "string" || typeof data.evidenceId !== "string") {
            continue;
          }
          receipts.push(data as ZaicodeQualityEvidenceReceipt);
        }
      } catch {
        // Fail closed: unreadable entry adds no synthetic receipt.
      }
    }
    return receipts;
  };
}
