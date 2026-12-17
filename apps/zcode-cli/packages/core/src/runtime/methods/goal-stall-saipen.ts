/**
 * T-825: what in a SAIPEN 0.x project means progress, read from SAIPEN's own
 * snapshot (`saipen json`): the goal's status and blocker, every task's status,
 * the checkpoint's next step, how many steps it records done and the commit it
 * was taken at. A clock time alone is never progress.
 */
import { readSaipenV1, saipenRebirthGoverns, type SaipenV1ReadResult } from "@zcode/shared/node";
import type { AgentRuntimeInternal } from "../internal.js";
import { saipenProgressIdentity } from "./saipen-goal-verdict.js";

/** No SAIPEN 0.x store governs the folder: there is no board, and that is no failure. */
export const SAIPEN_PROGRESS_ABSENT = "-";
/** A store governs the folder but did not answer: no proof of progress, and none of standing still. */
export const SAIPEN_PROGRESS_UNKNOWN = "?";

/** The same text while nothing moved; absent without a store, unknown when the store cannot be read. */
export async function saipenProgressStamp(
  workspaceRoot: string,
  read: (workspaceRoot: string) => Promise<SaipenV1ReadResult> = readSaipenV1,
): Promise<string> {
  try {
    if (!workspaceRoot || !saipenRebirthGoverns(workspaceRoot)) return SAIPEN_PROGRESS_ABSENT;
    const snapshot = (await read(workspaceRoot)).snapshot;
    return snapshot?.present ? saipenProgressIdentity(snapshot) : SAIPEN_PROGRESS_UNKNOWN;
  } catch {
    return SAIPEN_PROGRESS_UNKNOWN;
  }
}

/** The runtime's configured stamp, or SAIPEN's own; a resolver that throws answers unknown. */
export async function resolveSaipenProgressStamp(
  runtime: Pick<AgentRuntimeInternal, "config">,
  workspaceRoot: string,
): Promise<string> {
  try {
    return runtime.config?.resolveSaipenProgressStamp
      ? await runtime.config.resolveSaipenProgressStamp(workspaceRoot)
      : await saipenProgressStamp(workspaceRoot);
  } catch {
    return SAIPEN_PROGRESS_UNKNOWN;
  }
}
