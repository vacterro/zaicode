import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ZaicodeAuditAutopilotGrantAnswer } from "./zaicodeAuditAutopilotService.js";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  runLauncherDefault,
  type ZaicodeSaipenOwnershipDeps,
} from "./zaicodeSaipenOwnership.js";
import { runSaipenStatus } from "./zaicodeSaipenStatusShare.js";
import { projectHasSaipen } from "./zaicodeSaipenSwitch.js";

/**
 * Read the persistent continuation grant SAIPEN itself verifies.
 *
 * This is the authority boundary for A3 repair work: an audit finding is
 * evidence, never permission, so the autopilot may edit source only while the
 * engine that owns authority answers `persistent_verified` for this workspace.
 *
 * A READER, never an issuer. There is deliberately no parameter through which a
 * caller could supply or widen a grant, and the answer is rebuilt from the
 * launcher on every ask instead of being cached from an earlier run.
 */

/**
 * Independently re-declared so this module carries no dependency on the port
 * declaration; the service imports this answer type, which keeps one shape.
 */
export type ZaicodeSaipenGrantAnswer = ZaicodeAuditAutopilotGrantAnswer;

/**
 * Conservatism, in order: only `persistent_verified` counts (bounded,
 * protocol-home, inactive and invalid all cover nothing); a stale or
 * concurrently-modified STATE.md covers nothing; and SAIPEN's scope and source
 * are validated against SAIPEN's own vocabularies rather than accepted as-is.
 */
export async function readSaipenPersistentGrant(
  workspacePath: string,
  deps: ZaicodeSaipenOwnershipDeps = {},
): Promise<ZaicodeSaipenGrantAnswer> {
  const statePath = join(workspacePath, ".saipen", "STATE.md");
  if (!projectHasSaipen(workspacePath) || !existsSync(statePath)) {
    return { granted: false, detail: "workspace is not governed by SAIPEN (no .saipen/STATE.md)" };
  }

  let stateContent: string;
  let before: { mtimeMs: number; size: number };
  try {
    const stat = statSync(statePath);
    before = { mtimeMs: stat.mtimeMs, size: stat.size };
    stateContent = readFileSync(statePath, "utf8");
  } catch (error) {
    return { granted: false, detail: `failed to read STATE.md: ${describeError(error)}` };
  }

  const home = deps.resolveHome
    ? await deps.resolveHome(workspacePath)
    : await resolveSaipenHome(workspacePath);
  const launcher = home ? (deps.resolveLauncher ?? resolveSaipenLauncher)(home) : null;
  if (!launcher) {
    return {
      granted: false,
      detail: `SAIPEN launcher executable could not be resolved (home=${home ?? "none"})`,
    };
  }

  const runner = deps.runLauncher ?? runLauncherDefault;
  let output: string;
  try {
    output = await runSaipenStatus(runner, runLauncherDefault, launcher, workspacePath);
  } catch (error) {
    const detail = describeError(error);
    deps.logger?.warn?.(`ZAICODE autopilot: SAIPEN status query failed: ${detail}`);
    return { granted: false, detail: `SAIPEN status query failed: ${detail}` };
  }

  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return { granted: false, detail: "SAIPEN launcher output contains no JSON object" };
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return { granted: false, detail: "SAIPEN launcher output JSON is unparsable" };
  }

  if (raw.ok !== true) return { granted: false, detail: "SAIPEN reported ok: false" };
  if (raw.recovery_pending === true || raw.recovery_conflict === true) {
    return { granted: false, detail: "SAIPEN has an unfinished recovery operation in progress" };
  }
  if (Array.isArray(raw.board_errors) && raw.board_errors.length > 0) {
    return { granted: false, detail: `SAIPEN reports board error(s): ${raw.board_errors.join("; ")}` };
  }

  // The answer must describe the STATE.md on disk NOW. Checking after the query
  // is what stops a grant that changed mid-read from being believed.
  const lastEvent = /^last_event:\s*"?(\d+)"?\s*$/m.exec(stateContent)?.[1] ?? null;
  if (lastEvent && raw.log_tail_event != null && String(raw.log_tail_event) !== lastEvent) {
    return {
      granted: false,
      detail: `stale status response: log tail ${String(raw.log_tail_event)} != STATE.md last_event ${lastEvent}`,
    };
  }
  try {
    const after = statSync(statePath);
    if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
      return { granted: false, detail: "STATE.md was modified concurrently during the authority query" };
    }
  } catch (error) {
    return { granted: false, detail: `failed to verify freshness: ${describeError(error)}` };
  }

  const authority = raw.goal_authority;
  if (!authority || typeof authority !== "object") {
    return { granted: false, detail: "SAIPEN reported no goal_authority block" };
  }
  const block = authority as Record<string, unknown>;
  if (block.state !== "persistent_verified") {
    return {
      granted: false,
      detail: `SAIPEN goal authority is ${String(block.state ?? "unknown")}: ${String(block.detail ?? "no detail")}`,
    };
  }

  const scope = raw.authority_until;
  if (scope !== "goal_complete" && scope !== "continuous_maintenance") {
    return {
      granted: false,
      detail: `SAIPEN grant scope ${String(scope ?? "(none)")} is not one of its own grant scopes`,
    };
  }
  const authoritySource = typeof raw.authority_source === "string" ? raw.authority_source : "";
  if (!/^(?:E|SRC)-0*[1-9][0-9]*$/.test(authoritySource)) {
    return {
      granted: false,
      detail: `SAIPEN authority source ${authoritySource || "(none)"} is not an event or source id`,
    };
  }
  const goalIngress = /^goal_ingress:\s*"?([^"\s]+)"?\s*$/m.exec(stateContent)?.[1] ?? "";
  if (!/^goal-[0-9a-f]{16}$/.test(goalIngress)) {
    return { granted: false, detail: "STATE.md carries no valid goal_ingress" };
  }

  return {
    granted: true,
    grant: {
      authoritySource,
      scope,
      goalIngress,
      checkpointDue: block.checkpoint_due === true,
      detail: String(block.detail ?? "SAIPEN verified a persistent operator grant"),
    },
    detail: "SAIPEN verified a persistent operator grant",
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
