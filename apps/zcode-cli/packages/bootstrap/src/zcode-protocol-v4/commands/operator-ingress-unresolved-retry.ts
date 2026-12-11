// T-756 / MODE2-42 §3: retry belongs to a trusted Host boundary, not to a timer
// and not to the model. This module replays the durable obligations through the
// same fence contract; it never mints authority and never bypasses SAIPEN.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  revokeOperatorIngressReceipts,
  type OperatorIngressRevocationDeps,
  type OperatorIngressRevocationFailure,
} from "./operator-ingress-revocation.js";
import {
  operatorIngressUnresolvedDir,
  type OperatorIngressUnresolvedObligation,
} from "./operator-ingress-revocation-obligation.js";

export interface OperatorIngressUnresolvedRetryReport {
  attempted: number;
  resolved: number;
  remaining: number;
  failures: Array<{ messageId: string; failures: OperatorIngressRevocationFailure[] }>;
}

const DEFAULT_READERS = { exists: existsSync, readdir, readFile } as const;

export async function retryUnresolvedOperatorIngressRevocations(
  projectPath: string,
  deps?: OperatorIngressRevocationDeps,
): Promise<OperatorIngressUnresolvedRetryReport> {
  const report: OperatorIngressUnresolvedRetryReport = {
    attempted: 0,
    resolved: 0,
    remaining: 0,
    failures: [],
  };
  const readers = deps ?? DEFAULT_READERS;
  const dir = operatorIngressUnresolvedDir(projectPath);
  if (!readers.exists(dir)) return report;
  let names: string[];
  try {
    names = await readers.readdir(dir);
  } catch {
    report.failures.push({
      messageId: "",
      failures: [
        {
          stage: "enumerate",
          path: dir,
          code: "UNRESOLVED_DIRECTORY_UNREADABLE",
          detail: "unresolved revocation directory unreadable",
        },
      ],
    });
    return report;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let obligation: Partial<OperatorIngressUnresolvedObligation> | null = null;
    try {
      obligation = JSON.parse(
        await readers.readFile(join(dir, name), "utf8"),
      ) as Partial<OperatorIngressUnresolvedObligation>;
    } catch {
      obligation = null;
    }
    const messageId = typeof obligation?.message_id === "string" ? obligation.message_id.trim() : "";
    if (!messageId || (obligation?.reason !== "cancelled" && obligation?.reason !== "superseded")) {
      // An unreadable obligation stays on disk: a damaged authority record is
      // not proof that the operator may proceed.
      report.remaining += 1;
      continue;
    }
    report.attempted += 1;
    const result = await revokeOperatorIngressReceipts(
      projectPath,
      messageId,
      {
        reason: obligation.reason,
        keepDigest: typeof obligation.keep_digest === "string" ? obligation.keep_digest : undefined,
        supersededByRevisionId:
          typeof obligation.keep_revision_id === "string" ? obligation.keep_revision_id : undefined,
        source: typeof obligation.source === "string" ? obligation.source : undefined,
      },
      deps,
    );
    if (result.admissionAuthoritative) {
      report.resolved += 1;
    } else {
      report.remaining += 1;
      report.failures.push({ messageId, failures: result.failures });
    }
  }
  return report;
}
