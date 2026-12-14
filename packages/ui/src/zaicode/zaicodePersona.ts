import { useSyncExternalStore } from "react";
import {
  normalizeZaicodePersonaSettings,
  ZAICODE_PERSONA_DEFAULT,
  type ZaicodePersonaSettings,
} from "@zcode/shared";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";

/**
 * Renderer store for optional conversational personality presets (§13).
 * Persists in both localStorage (profile/snapshot/export compatible) and
 * Main's durable zaicode-persona.json (read by the Host and mirrored into
 * the CLI runtime via qualityMirror). Defaults OFF for ordinary customers.
 */

const STORAGE_KEY = "zaicode-persona-v1";
const CHANGE_EVENT = "zaicode-persona-changed";

interface PersonaBridge {
  getZaicodePersona?(): Promise<ZaicodePersonaSettings>;
  setZaicodePersona?(settings: ZaicodePersonaSettings): Promise<ZaicodePersonaSettings>;
  onZaicodePersonaChanged?(callback: (settings: ZaicodePersonaSettings) => void): () => void;
}

function bridge(): PersonaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { zcode?: PersonaBridge }).zcode;
}

let cached: ZaicodePersonaSettings | null = null;
let hydratedFromHost = false;

export function readZaicodePersona(): ZaicodePersonaSettings {
  if (cached) return cached;
  try {
    const raw = readZaicodeSetting(STORAGE_KEY);
    cached = raw ? normalizeZaicodePersonaSettings(JSON.parse(raw)) : { ...ZAICODE_PERSONA_DEFAULT, sessionOverrides: {} };
  } catch {
    cached = { ...ZAICODE_PERSONA_DEFAULT, sessionOverrides: {} };
  }
  if (!hydratedFromHost && typeof window !== "undefined") {
    hydratedFromHost = true;
    const api = bridge();
    if (api?.getZaicodePersona) {
      void api.getZaicodePersona().then((fromHost) => {
        const normalized = normalizeZaicodePersonaSettings(fromHost);
        const current = cached;
        if (JSON.stringify(current) !== JSON.stringify(normalized)) {
          // If durable settings were empty/default and host has saved settings, adopt host settings.
          if (!readZaicodeSetting(STORAGE_KEY)) {
            applyLocal(normalized, false);
          } else if (current) {
            void api.setZaicodePersona?.(current);
          }
        }
      }).catch(() => undefined);
    }
    api?.onZaicodePersonaChanged?.((next) => {
      applyLocal(normalizeZaicodePersonaSettings(next), false);
    });
  }
  return cached;
}

function applyLocal(next: ZaicodePersonaSettings, syncHost: boolean): void {
  cached = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage disabled; memory + host still persist.
  }
  if (syncHost) {
    void bridge()?.setZaicodePersona?.(next).catch(() => undefined);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

export function setZaicodePersona(next: ZaicodePersonaSettings): ZaicodePersonaSettings {
  const normalized = normalizeZaicodePersonaSettings(next);
  applyLocal(normalized, true);
  return normalized;
}

export function patchZaicodePersona(patch: Partial<ZaicodePersonaSettings>): ZaicodePersonaSettings {
  const current = readZaicodePersona();
  return setZaicodePersona({ ...current, ...patch });
}

export function setZaicodePersonaSessionOverride(
  sessionId: string,
  override: { enabled: boolean; presetId?: string; customPrompt?: string } | null,
): ZaicodePersonaSettings {
  const current = readZaicodePersona();
  const nextOverrides = { ...current.sessionOverrides };
  if (override === null) delete nextOverrides[sessionId];
  else nextOverrides[sessionId] = override;
  return setZaicodePersona({ ...current, sessionOverrides: nextOverrides });
}

export function resetZaicodePersonaDefaults(): ZaicodePersonaSettings {
  return setZaicodePersona({ ...ZAICODE_PERSONA_DEFAULT, sessionOverrides: {} });
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

export function useZaicodePersona(): ZaicodePersonaSettings {
  return useSyncExternalStore(subscribe, readZaicodePersona, readZaicodePersona);
}
