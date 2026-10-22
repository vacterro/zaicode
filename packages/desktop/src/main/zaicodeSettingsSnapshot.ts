/**
 * ZAICODE dev "Save all settings" used to write the operator's snapshot into
 * `packages/ui/src/zaicode/zaicodeSettingsDefaults.json` -- a tracked file that
 * every build packaged. That turned one developer's profile name, avatar and
 * absolute workspace paths into the shipped defaults of every installer.
 *
 * The writer keeps its IPC contract but now has exactly one destination: the
 * private store in userData (see zaicodePrivateSettings.ts). It cannot write
 * into a repository, so a contaminated defaults document cannot be produced by
 * this build again. Publishing defaults is a separate, deliberate step.
 */
import { savePrivateZaicodeSettings } from "./zaicodePrivateSettings.js";

export function saveZaicodeSettingsSnapshot(json: string): {
  ok: boolean;
  message: string;
  sourcePath: string | null;
  backupPath: string | null;
} {
  return savePrivateZaicodeSettings(json);
}
