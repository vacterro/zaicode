/**
 * T-825: what in a SAIPEN 0.x project means progress, read from SAIPEN's own
 * snapshot (`saipen json`): the goal's status and blocker, every task's status,
 * the checkpoint's next step, how many steps it records done and the commit it
 * was taken at. A clock time alone is never progress.
 */
import { readSaipenV1, saipenRebirthGoverns, type SaipenV1ReadResult } from "@zcode/shared/node";
import { saipenProgressIdentity } from "./saipen-goal-verdict.js";

/** The same text while nothing moved; "-" where no SAIPEN 0.x store governs or SAIPEN cannot answer. */
export async function saipenProgressStamp(
  workspaceRoot: string,
  read: (workspaceRoot: string) => Promise<SaipenV1ReadResult> = readSaipenV1,
): Promise<string> {
  try {
    if (!workspaceRoot || !saipenRebirthGoverns(workspaceRoot)) return "-";
    const snapshot = (await read(workspaceRoot)).snapshot;
    return snapshot?.present ? saipenProgressIdentity(snapshot) : "-";
  } catch {
    return "-";
  }
}
