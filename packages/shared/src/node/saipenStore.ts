import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Which SAIPEN store governs a folder, by the SAIPEN 0.0.1 contract:
 *
 * | layout    | on disk                                                    | store      |
 * | canonical | `.saipen/` whose `format` first line is `saipen-rebirth 1` | `.saipen/` |
 * | legacy    | an unmarked (8.x) `.saipen/` only                          | none: look upward |
 * | plain     | no `.saipen/`                                              | none: look upward |
 * | damaged   | `.saipen/` with another `format`, or a file for a folder   | none: the walk stops |
 *
 * An unmarked `.saipen/` is 8.x history and never a REBIRTH store. `.saipen/` is
 * the only active project store; a stray `.saipen0/` directory is ignored.
 */
export type SaipenStoreLayout = "plain" | "legacy" | "canonical" | "damaged";

export const SAIPEN_CANONICAL_STORE = ".saipen";
export const SAIPEN_STORE_FORMAT_MARKER = "format";
export const SAIPEN_REBIRTH_FORMAT = "saipen-rebirth 1";

/** The file system as the classifier sees it; tests may pass their own. */
export interface SaipenStoreProbe {
  /** A directory, another entry (file, broken link...), or nothing. */
  kind(path: string): "dir" | "other" | "none";
  /** The file's text, or null when it cannot be read. */
  readText(path: string): string | null;
  /** The real path, or null when it cannot be resolved. */
  real(path: string): string | null;
}

export const nodeSaipenStoreProbe: SaipenStoreProbe = {
  kind(path) {
    try {
      return statSync(path).isDirectory() ? "dir" : "other";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "none" : "other";
    }
  },
  readText(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  real(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  },
};

/** A probe from a bare `exists` (older injected test worlds): what exists is a folder, no file is readable. */
export function saipenStoreProbeFromExists(exists: (path: string) => boolean): SaipenStoreProbe {
  return {
    kind: (path) => (exists(path) ? "dir" : "none"),
    readText: () => null,
    real: () => null,
  };
}

export interface SaipenStoreOptions {
  env?: NodeJS.ProcessEnv;
  probe?: SaipenStoreProbe;
}

export interface SaipenLayoutResult {
  layout: SaipenStoreLayout;
  /** Why a layout is damaged. */
  reason?: string;
}

/** The layout of `root` only (no walk upward). */
export function saipenStoreLayout(root: string, options: SaipenStoreOptions = {}): SaipenLayoutResult {
  const probe = options.probe ?? nodeSaipenStoreProbe;
  const canonicalPath = join(root, SAIPEN_CANONICAL_STORE);
  const canonicalKind = probe.kind(canonicalPath);
  if (canonicalKind === "none") return { layout: "plain" };
  if (canonicalKind === "other") {
    return { layout: "damaged", reason: `${SAIPEN_CANONICAL_STORE} is not a directory` };
  }
  const markerPath = join(canonicalPath, SAIPEN_STORE_FORMAT_MARKER);
  if (probe.kind(markerPath) === "none") return { layout: "legacy" };
  const text = probe.readText(markerPath);
  if (text === null) {
    return { layout: "damaged", reason: `${SAIPEN_CANONICAL_STORE}/${SAIPEN_STORE_FORMAT_MARKER} cannot be read` };
  }
  const line = text.replace(/^﻿/, "").split("\n")[0]!.trim();
  if (line !== SAIPEN_REBIRTH_FORMAT) {
    return {
      layout: "damaged",
      reason: `${SAIPEN_CANONICAL_STORE}/${SAIPEN_STORE_FORMAT_MARKER} says \`${line}\`; this build reads format \`${SAIPEN_REBIRTH_FORMAT}\``,
    };
  }
  return { layout: "canonical" };
}

export interface SaipenStoreLocation {
  /** The folder that holds the store. */
  root: string;
  layout: Exclude<SaipenStoreLayout, "plain" | "legacy">;
  /** The store folder; null when the layout is damaged. */
  store: string | null;
  reason?: string;
}

/**
 * The nearest store at or above `start`, as `saipen json` finds it, or null
 * when there is none. A damaged layout stops the walk: binding a parent's
 * store instead would be worse.
 */
export function locateSaipenStore(start: string, options: SaipenStoreOptions = {}): SaipenStoreLocation | null {
  if (!start?.trim()) return null;
  let current = resolve(start);
  for (;;) {
    const { layout, reason } = saipenStoreLayout(current, options);
    switch (layout) {
      case "canonical":
        return { root: current, layout, store: join(current, SAIPEN_CANONICAL_STORE) };
      case "damaged":
        return { root: current, layout, store: null, ...(reason ? { reason } : {}) };
      default: {
        const parent = dirname(current);
        if (parent === current) return null;
        current = parent;
      }
    }
  }
}

/** SAIPEN 0.x (REBIRTH) governs `start`: a readable store at or above it. */
export function saipenRebirthGoverns(start: string, options: SaipenStoreOptions = {}): boolean {
  return Boolean(locateSaipenStore(start, options)?.store);
}

/**
 * Only the retired SAIPEN 8.x memory is here: the project's own `.saipen/` is
 * unmarked 8.x history, and no REBIRTH store (nor a damaged one) governs the
 * project from it or from above. Necessary, never sufficient, for the 8.x layer.
 */
export function isLegacySaipenProject(projectPath: string, options: SaipenStoreOptions = {}): boolean {
  if (!projectPath?.trim()) return false;
  if (saipenStoreLayout(projectPath, options).layout !== "legacy") return false;
  return locateSaipenStore(projectPath, options) === null;
}
