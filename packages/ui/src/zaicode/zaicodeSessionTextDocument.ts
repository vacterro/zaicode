import { normalizeZaicodeSessionText } from "./zaicodeSessionTextNormalize.js";
import { zaicodeSessionTextDefaults, type ZaicodeSessionTextPrefs } from "./zaicodeSessionTextModel.js";
import { normalizeZaicodeSessionTextPresets, type ZaicodeSessionTextPreset } from "./zaicodeSessionTextPresets.js";

/**
 * The exported Session-text artifact (SRC-062, Wave 2): ONE versioned file
 * holding every supported setting, so Save/Export/Import has a single model
 * instead of a preset-shaped half of it.
 *
 * Import is total: it either returns a complete, normalized, ready-to-apply
 * document or throws. Nothing is written anywhere on the way, so a bad file
 * cannot leave half of itself applied.
 */

export const ZAICODE_SESSION_TEXT_DOCUMENT_KIND = "zaicode.session-text";
export const ZAICODE_SESSION_TEXT_DOCUMENT_VERSION = 1;

export interface ZaicodeSessionTextDocument {
  kind: typeof ZAICODE_SESSION_TEXT_DOCUMENT_KIND;
  version: number;
  exportedAt: string;
  prefs: ZaicodeSessionTextPrefs;
  presets: ZaicodeSessionTextPreset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function exportZaicodeSessionTextDocument(
  prefs: ZaicodeSessionTextPrefs,
  presets: readonly ZaicodeSessionTextPreset[],
  now: Date = new Date(),
): string {
  const document_: ZaicodeSessionTextDocument = {
    kind: ZAICODE_SESSION_TEXT_DOCUMENT_KIND,
    version: ZAICODE_SESSION_TEXT_DOCUMENT_VERSION,
    exportedAt: now.toISOString(),
    prefs: normalizeZaicodeSessionText(prefs),
    presets: normalizeZaicodeSessionTextPresets(presets.filter((preset) => !preset.builtIn)),
  };
  return `${JSON.stringify(document_, null, 2)}\n`;
}

export type ZaicodeFmt = (id: string, values?: Record<string, string | number>) => string;

const DOC_EN: Record<string, (values?: Record<string, string | number>) => string> = {
  "zaicode.sessionText.doc.notJson": () => "Not a readable JSON file: nothing was changed.",
  "zaicode.sessionText.doc.notFile": () => "Not a ZAICODE session-text file: nothing was changed.",
  "zaicode.sessionText.doc.wrongKind": (v) => `This file is not a ZAICODE session-text file (kind: ${v?.kind ?? ""}). Nothing was changed.`,
  "zaicode.sessionText.doc.wrongVersion": (v) => `Version ${v?.version ?? ""} is not version ${v?.expected ?? ""} of this file. Nothing was changed.`,
  "zaicode.sessionText.doc.noSettings": () => "The file has no settings in it. Nothing was changed.",
  "zaicode.sessionText.doc.presetsNotList": () => "The file's preset list is not a list. Nothing was changed.",
  "zaicode.sessionText.doc.notPresetFile": () => "This file is not a ZAICODE session-text preset file.",
  "zaicode.sessionText.doc.storageRefused": () => "storage refused the write",
};

/** The English mirror of a document error id (tests pin English; the UI formats the id). */
export function zaicodeSessionTextDocErrorText(id: string, fmt?: ZaicodeFmt, values?: Record<string, string | number>): string {
  if (fmt) return fmt(id, values);
  return DOC_EN[id]?.(values) ?? id;
}

/** Throws with an operator-readable reason. Returns only a complete document. */
export function parseZaicodeSessionTextDocument(text: string): ZaicodeSessionTextDocument {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("zaicode.sessionText.doc.notJson");
  }
  if (!isRecord(data)) throw new Error("zaicode.sessionText.doc.notFile");
  if (data.kind !== ZAICODE_SESSION_TEXT_DOCUMENT_KIND) {
    throw new ZaicodeSessionTextDocError("zaicode.sessionText.doc.wrongKind", { kind: String(data.kind ?? "missing") });
  }
  const version = typeof data.version === "number" ? data.version : Number.NaN;
  if (version !== ZAICODE_SESSION_TEXT_DOCUMENT_VERSION) {
    throw new ZaicodeSessionTextDocError("zaicode.sessionText.doc.wrongVersion", {
      version: String(data.version),
      expected: ZAICODE_SESSION_TEXT_DOCUMENT_VERSION,
    });
  }
  if (!isRecord(data.prefs)) throw new Error("zaicode.sessionText.doc.noSettings");
  if (data.presets !== undefined && !Array.isArray(data.presets)) {
    throw new Error("zaicode.sessionText.doc.presetsNotList");
  }
  return {
    kind: ZAICODE_SESSION_TEXT_DOCUMENT_KIND,
    version,
    exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : "",
    prefs: normalizeZaicodeSessionText(data.prefs),
    presets: normalizeZaicodeSessionTextPresets(data.presets),
  };
}

/**
 * What an import would replace, in words, BEFORE it replaces it. The operator
 * sees this in the confirmation; an import that says nothing about what it
 * overwrites is the defect Wave 2 was written about.
 */
export class ZaicodeSessionTextDocError extends Error {
  readonly messageId: string;
  readonly values?: Record<string, string | number>;
  constructor(messageId: string, values?: Record<string, string | number>) {
    super(messageId);
    this.name = "ZaicodeSessionTextDocError";
    this.messageId = messageId;
    this.values = values;
  }
}

/** The operator-readable text for a thrown document/store error: formatted when a formatter is present. */
export function zaicodeSessionTextErrorText(error: unknown, fmt?: ZaicodeFmt): string {
  if (error instanceof ZaicodeSessionTextDocError) return zaicodeSessionTextDocErrorText(error.messageId, fmt, error.values);
  const raw = error instanceof Error ? error.message : String(error);
  return fmt && raw.startsWith("zaicode.") ? zaicodeSessionTextDocErrorText(raw, fmt) : raw;
}

export function zaicodeSessionTextDescribeValues(document_: ZaicodeSessionTextDocument): {
  when: string;
  modeId: string;
  count: number;
} {
  const exported = document_.exportedAt ? new Date(document_.exportedAt) : null;
  return {
    when: exported && !Number.isNaN(exported.getTime()) ? exported.toISOString().slice(0, 16).replace("T", " ") + " UTC" : "zaicode.sessionText.doc.unknownDate",
    modeId: document_.prefs.userMessage.mode === "separate" ? "zaicode.sessionText.doc.yoursSeparate" : "zaicode.sessionText.doc.yoursShared",
    count: document_.presets.length,
  };
}

export function describeZaicodeSessionTextDocument(document_: ZaicodeSessionTextDocument, fmt?: ZaicodeFmt): string {
  const values = zaicodeSessionTextDescribeValues(document_);
  const when = values.when.startsWith("zaicode.sessionText.") ? (fmt ? fmt(values.when) : "an unknown date") : values.when;
  const modeText = fmt ? fmt(values.modeId) : values.modeId === "zaicode.sessionText.doc.yoursSeparate" ? "their own style" : "following the shared theme";
  if (!fmt) {
    return [
      `Session text settings from ${when}.`,
      `Your messages: ${modeText}.`,
      `Presets in the file: ${values.count}.`,
      `Importing REPLACES your current Session text settings (${values.count} preset(s) from the file replace your own) and cannot be undone from here. Export first if you want to keep the current ones.`,
    ].join("\n");
  }
  return [
    fmt("zaicode.sessionText.doc.describeFrom", { when }),
    fmt("zaicode.sessionText.doc.yoursLine", { mode: modeText }),
    fmt("zaicode.sessionText.doc.presetsCountLine", { count: values.count }),
    fmt("zaicode.sessionText.doc.replacesWarning", { count: values.count }),
  ].join("\n");
}

/** Deep value equality on the normalized shape; the dirty flag must not lie about a no-op edit. */
export function sameZaicodeSessionText(left: ZaicodeSessionTextPrefs, right: ZaicodeSessionTextPrefs): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The "Default" button: back to the app's own look, which is also what an empty import yields. */
export function resetZaicodeSessionText(): ZaicodeSessionTextPrefs {
  return zaicodeSessionTextDefaults();
}
