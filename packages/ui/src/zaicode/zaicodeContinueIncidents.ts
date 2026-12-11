/**
 * Handoff 31 (§4): durable per-session/per-step Auto Continue incident ledger.
 *
 * Replaces the volatile renderer `useRef` + 10-minute `AUTO_TERMINAL_TTL_MS`
 * loop with persisted state that survives reload and application restart.
 * An unchanged missing/failed session stays quarantined until EITHER:
 *   1. The session's persisted `updatedAt` advances (verified recovery), OR
 *   2. The operator explicitly acts (Reconnect / CONTINUE ALL / clear).
 * Sibling healthy projects are never blocked by one quarantined step.
 */

const STORAGE_KEY = "zaicode.autoContinue.durableIncidents.v1";

export interface ZaicodeContinueDurableIncident {
  stepKey: string;
  sessionId: string | null;
  projectKey: string;
  classification: string;
  operatorAction: string;
  observedUpdatedAt: number | null;
  recordedAt: number;
}

type IncidentMap = Record<string, ZaicodeContinueDurableIncident>;

function readMap(): IncidentMap {
  if (typeof globalThis.localStorage === "undefined") return {};
  try {
    const raw = globalThis.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as IncidentMap;
  } catch {
    return {};
  }
}

function writeMap(map: IncidentMap): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

export function readZaicodeContinueIncidents(): IncidentMap {
  return readMap();
}

export function recordZaicodeContinueIncident(incident: ZaicodeContinueDurableIncident): void {
  const map = readMap();
  map[incident.stepKey] = incident;
  writeMap(map);
}

export function clearZaicodeContinueIncident(stepKey: string): void {
  const map = readMap();
  if (!(stepKey in map)) return;
  delete map[stepKey];
  writeMap(map);
}

export function clearZaicodeContinueIncidentForSession(sessionId: string): void {
  const map = readMap();
  let changed = false;
  for (const [key, entry] of Object.entries(map)) {
    if (entry.sessionId === sessionId || key.includes(sessionId)) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) writeMap(map);
}

export function clearAllZaicodeContinueIncidents(): void {
  writeMap({});
}

/**
 * Returns true if this step is durably quarantined and must NOT be retried
 * automatically. Automatically releases quarantine if the session's persisted
 * `updatedAt` moved forward (verified recovery).
 */
export function isZaicodeContinueStepQuarantined(
  stepKey: string,
  currentSessionUpdatedAt: number | null,
): boolean {
  const map = readMap();
  const entry = map[stepKey];
  if (!entry) return false;
  if (
    currentSessionUpdatedAt !== null &&
    entry.observedUpdatedAt !== null &&
    currentSessionUpdatedAt > entry.observedUpdatedAt
  ) {
    delete map[stepKey];
    writeMap(map);
    return false;
  }
  return true;
}
