import { projectHasSaipen0 } from "./zaicodeSaipenSwitch.js";
import { readSaipen0MissionSnapshot, type Saipen0MissionDeps } from "./zaicodeSaipen0Mission.js";
import type { ReadSaipenMissionOptions, ZaicodeSaipenMissionSnapshot } from "./zaicodeSaipenMissionFormat.js";

export * from "./zaicodeSaipenMissionFormat.js";

export interface ZaicodeSaipenMissionDeps {
  /** Options for the SAIPEN 0.x (`saipen json`) read. */
  saipen0?: Saipen0MissionDeps;
}

/**
 * The Director's mission snapshot of a project. SAIPEN 0.x governs it (a
 * `.saipen/` marked `saipen-rebirth 1` or a `.saipen0/` at or above it, and
 * SAIPEN is switched on): the facts come from ONE `saipen json` document.
 * Anything else is a plain project: not governed, no mission.
 */
export async function readSaipenMissionSnapshot(
  workspacePath: string,
  options: ReadSaipenMissionOptions = {},
  deps: ZaicodeSaipenMissionDeps = {},
): Promise<ZaicodeSaipenMissionSnapshot> {
  if (projectHasSaipen0(workspacePath)) {
    return readSaipen0MissionSnapshot(workspacePath, deps.saipen0, { ownSessions: options.ownSessions });
  }
  return {
    governed: false, ok: true, projectIdentity: null, projectRoot: workspacePath, runtime: null,
    missionCard: null, autonomy: null, authority: null, ticketStates: {},
    telemetry: { durationMs: 0, payloadBytes: 0, cacheHit: false },
  };
}
