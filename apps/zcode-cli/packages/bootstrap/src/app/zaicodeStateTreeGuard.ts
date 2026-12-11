import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "@zcode/contracts";

/**
 * T-683 / SAIHANDOFF_ZAICODE_SILENT_STATE_REINIT (R1-R3): the CLI state tree.
 *
 * Incident: `~/.zcode` was restored intact (41,031 files), then ZAICODE created
 * an EMPTY `cli\` tree beside the restored one and logged nothing. The session
 * database still held 163 sessions, so the UI looked like a first launch while
 * every per-session agent directory was gone. Silent re-initialisation is the
 * defect: a tree recreated while the store still has sessions is evidence of a
 * broken restore, not of a new profile.
 *
 * R1 asks for a refusal. An unconditional refusal is unsafe -- a profile can
 * hold sessions that never created an agent directory, and bricking that profile
 * is worse than a loud warning. The compromise implemented here: report what
 * happened on every start (R2), name the backup and the robocopy recipe when
 * sessions exist but the tree was just created (R3), and refuse only when the
 * operator opts in with `ZCODE_STATE_TREE_GUARD=refuse`.
 */

export const STATE_TREE_GUARD_ENV = "ZCODE_STATE_TREE_GUARD";

/** The app's own logger contract, so the call site needs no cast. */
type StateTreeLogger = Pick<Logger, "info" | "warn">;

export type ZaicodeStateTreeGuardMode = "warn" | "refuse";

export interface ZaicodeStateTreeGuardInput {
  /** `<storageRoot>/agents` existed before this process touched the tree. */
  agentsTreeExisted: boolean;
  /** Sessions the store holds right now. */
  sessionCount: number;
  /** The session database path, named in the message so a repair is possible. */
  dbPath: string;
  /** `<storageRoot>/agents`, the directory that is missing. */
  agentsPath: string;
  /** Default: warn. `refuse` throws, per R1, when the operator asks for it. */
  mode?: ZaicodeStateTreeGuardMode;
}

export type ZaicodeStateTreeGuardEvent =
  | "state_tree_reused"
  | "state_tree_created"
  | "state_tree_recreated";

export interface ZaicodeStateTreeGuardVerdict {
  event: ZaicodeStateTreeGuardEvent;
  /** Whether the caller must stop starting up. */
  refuse: boolean;
  code: "OK" | "STATE_TREE_CREATED" | "STATE_TREE_RECREATED";
  message: string;
  hint: string | null;
}

const BACKUP_RECIPE =
  'restore the previous profile with: robocopy "<backup>\\.zcode" "%USERPROFILE%\\.zcode" /E /B /COPY:DAT /DCOPY:T /XJ /R:1 /W:1 /MT:16';

export function inspectZcodeStateTree(
  input: ZaicodeStateTreeGuardInput,
): ZaicodeStateTreeGuardVerdict {
  const mode: ZaicodeStateTreeGuardMode = input.mode === "refuse" ? "refuse" : "warn";
  if (input.agentsTreeExisted) {
    return {
      event: "state_tree_reused",
      refuse: false,
      code: "OK",
      message: `state tree reused: ${input.agentsPath}`,
      hint: null,
    };
  }
  if (input.sessionCount <= 0) {
    return {
      event: "state_tree_created",
      refuse: false,
      code: "STATE_TREE_CREATED",
      message: `state tree created for the first run: ${input.agentsPath} (0 sessions in ${input.dbPath})`,
      hint: null,
    };
  }
  return {
    event: "state_tree_recreated",
    refuse: mode === "refuse",
    code: "STATE_TREE_RECREATED",
    message:
      `state tree was recreated while the session database still holds ${input.sessionCount} session(s): ` +
      `${input.agentsPath} is missing (db: ${input.dbPath}). This is a damaged or partial restore, not a new profile.`,
    hint: `Stop ZAICODE, then ${BACKUP_RECIPE}`,
  };
}

/**
 * Report one startup observation. Keeping the wiring here means the app itself
 * grows by a single call, and the rule stays testable on its own.
 */
export function reportZcodeStateTree(
  input: ZaicodeStateTreeGuardInput & { logger?: StateTreeLogger },
): ZaicodeStateTreeGuardVerdict {
  const verdict = inspectZcodeStateTree(input);
  const context = {
    event: verdict.event,
    code: verdict.code,
    message: verdict.message,
    ...(verdict.hint ? { hint: verdict.hint } : {}),
    module: "bootstrap.state-tree",
  };
  if (verdict.code === "STATE_TREE_RECREATED") input.logger?.warn("zcode state tree", context);
  else input.logger?.info("zcode state tree", context);
  if (verdict.refuse) {
    throw new Error(`${verdict.code}: ${verdict.message}. ${verdict.hint ?? ""}`.trim());
  }
  return verdict;
}

/** Sessions the store reports, or 0 when the store cannot answer. */
export function readStoredSessionCount(store: unknown): number {
  const debugCounts = (store as { debugCounts?: () => { sessions: number } }).debugCounts;
  if (typeof debugCounts !== "function") return 0;
  try {
    return debugCounts.call(store).sessions;
  } catch {
    return 0;
  }
}

/** The tree's pre-start existence, for the caller's single read. */
export function agentsTreeExists(storageRoot: string): boolean {
  return existsSync(join(storageRoot, "agents"));
}

/** Does the agents tree hold at least one per-session directory? */
export function agentsTreeHasSessionState(agentsDir: string): boolean {
  if (!existsSync(agentsDir)) return false;
  try {
    return readdirSync(agentsDir, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && entry.name.startsWith("sess_"),
    );
  } catch {
    return false;
  }
}
