import { readFileSync, statSync } from "node:fs";
import {
  normalizeZaicodePersonaSettings,
  ZAICODE_PERSONA_DEFAULT,
  type ZaicodePersonaSettings,
} from "@zcode/shared";

/**
 * Host side of optional conversational personality presets (§13).
 * Electron main writes the operator's settings file; the Host reads it with
 * mtime caching and mirrors changes into the CLI runtime via qualityMirror.
 */
type PersonaReader = () => ZaicodePersonaSettings;

let readPersona: PersonaReader = () => ZAICODE_PERSONA_DEFAULT;

export function setZaicodePersonaReader(reader: PersonaReader | null): void {
  readPersona = reader ?? (() => ZAICODE_PERSONA_DEFAULT);
}

export function zaicodePersonaNow(): ZaicodePersonaSettings {
  return readPersona();
}

export function createZaicodePersonaFileReader(path: string): PersonaReader {
  let stamp = "";
  let current = ZAICODE_PERSONA_DEFAULT;
  return () => {
    try {
      const info = statSync(path);
      const next = `${info.size}:${info.mtimeMs}`;
      if (next !== stamp) {
        current = normalizeZaicodePersonaSettings(JSON.parse(readFileSync(path, "utf8")));
        stamp = next;
      }
    } catch {
      // Missing or mid-write file preserves safe default / last good settings.
    }
    return current;
  };
}
