import type { ZaicodeAuditAutopilotExecutorObservation } from "@zcode/shared";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  runLauncherDefault,
  type ZaicodeSaipenOwnershipDeps,
} from "./zaicodeSaipenOwnership.js";
import { projectHasSaipen } from "./zaicodeSaipenSwitch.js";

/**
 * Read the state of ONE published audit layer from the project's own SAIPEN inbox.
 *
 * This is the read half of the wait the autopilot enters after it publishes an
 * audit. SAIPEN owns the layer from the moment `audit enqueue` commits it: its
 * inbox classifier decides whether the layer is NEW (not picked up), ACTIVE
 * (admitted as Work) or CLOSED_PENDING_DELETE (the Work closed), and its
 * receipts carry the linked Work id. ZAICODE must not decide any of that itself
 * -- a second opinion here would let this application end a campaign on a layer
 * SAIPEN still considers open.
 *
 * Deliberately narrow: it reads one layer, by the rel path the delivery receipt
 * proved, and it never consumes, closes or mutates anything. `unknown` is a
 * first-class answer, because a launcher that did not answer has told us
 * nothing, and "nothing" must never be read as "closed".
 */

/** The subset of SAIPEN's `audit status --json` answer this reader consumes. */
interface AuditStatusAnswer {
  ok?: boolean;
  clean?: boolean;
  pending?: Array<{ path?: string; state?: string; work?: string | null }>;
  closed_pending_delete?: Array<string | number>;
  orphans?: Array<{ rel?: string; state?: string; linked_work?: string | null }>;
  detail?: string;
}

export interface ReadSaipenAuditLayerOptions extends ZaicodeSaipenOwnershipDeps {
  /** Test hook: overrides the launcher arguments. Must stay a read-only command. */
  runStatus?: (
    launcher: string,
    args: string[],
    projectPath: string,
  ) => Promise<string>;
}

/**
 * Map one layer from SAIPEN's own state names onto the wait vocabulary.
 *
 * `closed_pending_delete` is SAIPEN's closure verdict for a layer whose receipt
 * is closed but whose file it has not cleaned up yet. It is CLOSED: the Work is
 * over, and treating a merely-uncollected file as unfinished work would leave
 * the campaign waiting forever on a settled receipt.
 */
export function zaicodeSaipenLayerPhase(
  answer: AuditStatusAnswer,
  layerRel: string,
): { phase: "pending" | "working" | "closed" | "unknown"; workRef: string | null; detail: string } {
  if (answer.ok !== true) {
    return { phase: "unknown", workRef: null, detail: answer.detail ?? "SAIPEN did not report ok" };
  }
  const closed = Array.isArray(answer.closed_pending_delete) ? answer.closed_pending_delete : [];
  const closedKeys = closed.map((entry) => String(entry));
  if (closedKeys.some((key) => key === layerRel)) {
    return { phase: "closed", workRef: null, detail: `${layerRel} is closed and awaiting cleanup` };
  }
  const pending = Array.isArray(answer.pending) ? answer.pending : [];
  const layer = pending.find((entry) => entry.path === layerRel);
  if (!layer) {
    const orphan = (answer.orphans ?? []).find((entry) => entry.rel === layerRel);
    // Absent from every list is NOT closure. Either the layer was consumed and
    // is now an orphan record, or the inbox does not have it at all; both are
    // "I cannot prove it closed" and must be reported as such.
    if (orphan?.state === "DELETED") {
      return { phase: "closed", workRef: orphan.linked_work ?? null, detail: `${layerRel} was consumed` };
    }
    return {
      phase: "unknown",
      workRef: null,
      detail: `SAIPEN's inbox does not list ${layerRel} as pending or closed`,
    };
  }
  const workRef = layer.work ?? null;
  if (layer.state === "CLOSED_PENDING_DELETE") {
    return { phase: "closed", workRef, detail: `${layerRel} is closed` };
  }
  if (layer.state === "ACTIVE") {
    return { phase: "working", workRef, detail: workRef ? `owned as ${workRef}` : "admitted as Work" };
  }
  if (layer.state === "NEW") {
    // A NEW layer is committed but not yet captured as a Source Receipt, so no
    // executor has it. Still a wait: it is the owner's queue, not a failure.
    return { phase: "pending", workRef: null, detail: "committed; not captured as Work yet" };
  }
  return { phase: "unknown", workRef, detail: `unrecognized layer state ${String(layer.state)}` };
}

export async function readSaipenAuditLayer(
  projectPath: string,
  layerRel: string,
  sourceIdentity: string,
  at: string,
  deps: ReadSaipenAuditLayerOptions = {},
): Promise<ZaicodeAuditAutopilotExecutorObservation> {
  const unknown = (detail: string): ZaicodeAuditAutopilotExecutorObservation => ({
    phase: "unknown",
    sourceIdentity,
    detail,
    at,
  });
  if (!projectHasSaipen(projectPath)) {
    return unknown("the project is not governed by SAIPEN, so no executor can own this audit");
  }
  const home = deps.resolveHome ? await deps.resolveHome(projectPath) : await resolveSaipenHome(projectPath);
  const launcher = home ? (deps.resolveLauncher ?? resolveSaipenLauncher)(home) : null;
  if (!launcher) return unknown(`SAIPEN launcher could not be resolved (home=${home ?? "none"})`);

  const runner = deps.runStatus ?? ((bin, args, cwd) => runLauncherDefault(bin, args, cwd));
  let output: string;
  try {
    output = await runner(launcher, ["audit", "status", "--json", "--project-root", projectPath], projectPath);
  } catch (error) {
    return unknown(`SAIPEN audit status failed: ${describeError(error)}`);
  }

  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return unknown("SAIPEN audit status returned no JSON object");
  let parsed: AuditStatusAnswer;
  try {
    parsed = JSON.parse(output.slice(start, end + 1)) as AuditStatusAnswer;
  } catch {
    return unknown("SAIPEN audit status returned unparsable JSON");
  }
  const mapped = zaicodeSaipenLayerPhase(parsed, layerRel);
  return { phase: mapped.phase, sourceIdentity, detail: mapped.detail, at };
}

/**
 * The Work reference for one layer, when SAIPEN has recorded it.
 *
 * Kept separate from the phase read so the caller can attach it to a wait that
 * is still running. Reading is the only effect, and a missing reference is
 * simply null -- an unlinked layer is a layer the owner has not filed Work for.
 */
export function zaicodeSaipenLayerWorkRef(answer: unknown, layerRel: string): string | null {
  if (!answer || typeof answer !== "object") return null;
  const pending = (answer as AuditStatusAnswer).pending;
  if (!Array.isArray(pending)) return null;
  return pending.find((entry) => entry.path === layerRel)?.work ?? null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
