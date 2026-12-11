/**
 * T-653: build the Host-readable Auto Retry mirror from the operator's durable
 * settings document.
 *
 * The renderer stores its preferences as a JSON string under
 * `zaicode-ui-prefs-v1` inside `zaicode-private-settings.json`. The Host owns
 * retry timing, so it parses that durable document once into the protocol
 * snapshot instead of reading a renderer store or guessing a value.
 *
 * The resolution order is the renderer's: session override > project override
 * > global. This module only TRANSPORTS the three levels; the CLI resolves the
 * effective answer per session.
 */
import {
  zcodeAutoRetryPolicySnapshotSchema,
  type ZCodeAutoRetryPolicySnapshot,
} from "./zcode-protocol/index.js";

/** The subset of the renderer prefs this mirror depends on. */
interface ZaicodeUiPrefsAutoRetryShape {
  autoRetry?: unknown;
  autoRetryIntervalSec?: unknown;
  autoRetryMaxAttempts?: unknown;
  autoRetryProjects?: unknown;
  autoRetrySessions?: unknown;
}

function boundedInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(value)));
}

function enabledMap(value: unknown): Record<string, { enabled: boolean }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: Record<string, { enabled: boolean }> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === "boolean") entries[key] = { enabled: raw };
  }
  return entries;
}

/** Parse the durable private-settings document; anything unreadable is null. */
export function parseZaicodePrivateSettingsAutoRetrySnapshot(
  document: unknown,
): ZCodeAutoRetryPolicySnapshot | null {
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const settings = (document as { settings?: unknown }).settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const rawPrefs = (settings as Record<string, unknown>)["zaicode-ui-prefs-v1"];
  let prefs: ZaicodeUiPrefsAutoRetryShape;
  try {
    prefs =
      typeof rawPrefs === "string"
        ? (JSON.parse(rawPrefs) as ZaicodeUiPrefsAutoRetryShape)
        : ((rawPrefs ?? {}) as ZaicodeUiPrefsAutoRetryShape);
  } catch {
    return null;
  }
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return null;
  const parsed = zcodeAutoRetryPolicySnapshotSchema.safeParse({
    version: 1,
    global: {
      enabled: prefs.autoRetry === undefined ? true : prefs.autoRetry === true,
      intervalSec: boundedInt(prefs.autoRetryIntervalSec, 60, 3600),
      maxAttempts: boundedInt(prefs.autoRetryMaxAttempts, 5, 100),
    },
    projects: enabledMap(prefs.autoRetryProjects),
    sessions: enabledMap(prefs.autoRetrySessions),
  });
  return parsed.success ? parsed.data : null;
}
