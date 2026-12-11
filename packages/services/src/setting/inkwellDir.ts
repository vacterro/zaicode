import { constants as fsConstants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { resolveInkwellDir, validateDataBaseDirTarget } from "../paths.js";

/**
 * Validate and create the agent inkwell directory before persisting
 * `inkwellDir` to bootstrap setting.json.
 *
 * The inkwell is a scratch root, not a data store: nothing is copied into it,
 * no database lives in it, and clearing it is always safe. What it does need is
 * the same guardrails as the sessions directory - an absolute path, a real
 * directory rather than a file, and no location inside the Windows install
 * directory that an update would replace.
 */
export async function prepareInkwellDirUpdate(
  newDir: string | undefined,
  options: { log?: (...args: unknown[]) => void } = {},
): Promise<{ dir: string; created: boolean; isDefault: boolean }> {
  const trimmed = newDir?.trim() ?? "";
  if (trimmed) {
    if (!isAbsolute(trimmed)) {
      throw new Error("Inkwell directory must be an absolute path.");
    }
    const validation = validateDataBaseDirTarget(trimmed);
    if (!validation.ok) {
      const error = new Error(`${validation.code}: ${validation.forbiddenDir}`);
      (error as Error & { code: string }).code = validation.code;
      throw error;
    }
    const target = resolve(trimmed);
    let created = false;
    try {
      const existing = await stat(target);
      if (!existing.isDirectory()) {
        throw new Error(`Inkwell path exists and is not a folder: ${target}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      options.log?.("creating inkwell directory", target);
      await mkdir(target, { recursive: true });
      created = true;
    }
    await access(target, fsConstants.W_OK);
    return { dir: target, created, isDefault: false };
  }

  // Reset default: the default root still has to exist before agents write.
  const fallback = resolveInkwellDir();
  let created = false;
  try {
    await access(fallback, fsConstants.W_OK);
  } catch {
    await mkdir(fallback, { recursive: true });
    created = true;
  }
  return { dir: fallback, created, isDefault: true };
}

/**
 * Prepare the folder and persist the setting in one step: a custom path is
 * stored trimmed, an empty input clears the key so the default root applies.
 */
export async function applyInkwellDirUpdate(
  newDir: string | undefined,
  update: (patch: { inkwellDir?: string }) => Promise<void>,
  log?: (...args: unknown[]) => void,
): Promise<{ dir: string; created: boolean }> {
  const prepared = await prepareInkwellDirUpdate(newDir, { log });
  await update({ inkwellDir: prepared.isDefault ? undefined : prepared.dir });
  return { dir: prepared.dir, created: prepared.created };
}
