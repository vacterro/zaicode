import { posix, win32 } from "node:path";
import { resolveSaipen0Executable } from "./saipenV1Reader.js";

/**
 * SAIPEN's own continuity hooks, exactly as `saipen init --claude` writes them
 * into `.claude/settings.local.json`: `"<SAIPEN home>/bin/saipen.exe" hook claude`
 * on SessionStart, UserPromptSubmit and Stop.
 *
 * Such a hook runs the operator's installed SAIPEN binary (the one ZAICODE
 * itself resolves) with fixed arguments: nothing the project supplies is
 * executed, so ZAICODE admits it without a per-project trust prompt. The
 * composer's SAIPEN switch governs it (core `isSaipenHook` / runner
 * `saipenOff`). Anything else (another path, extra arguments, a shell
 * override, another event, a `process` hook) stays an ordinary project hook
 * that needs trust.
 */
export const SAIPEN_MANAGED_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"] as const;

const MANAGED_COMMAND = /^\s*(?:"([^"]+)"|([^\s"]+))\s+hook\s+claude\s*$/;

export interface SaipenManagedHookCandidate {
  event: string;
  type: string;
  command: string;
  shell?: unknown;
}

export interface SaipenManagedHookOptions {
  /** The SAIPEN binary to match; undefined resolves it (resolveSaipen0Executable). */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}

/**
 * Only a fully qualified path names the same file wherever the hook runs. A
 * relative or drive/root-relative one is compared from this process's folder
 * but executed from the project's, where the project decides what it finds.
 */
function fullyQualified(path: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(path) : posix.isAbsolute(path);
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  return posix.resolve(a) === posix.resolve(b);
}

export function isManagedSaipenHook(
  hook: SaipenManagedHookCandidate,
  options: SaipenManagedHookOptions = {},
): boolean {
  if (hook.type !== "command" || hook.shell !== undefined) return false;
  if (!(SAIPEN_MANAGED_HOOK_EVENTS as readonly string[]).includes(hook.event)) return false;
  const match = MANAGED_COMMAND.exec(hook.command);
  const path = match?.[1] ?? match?.[2];
  if (!path) return false;
  const platform = options.platform ?? process.platform;
  if (!fullyQualified(path, platform)) return false;
  const exe =
    options.exe === undefined
      ? resolveSaipen0Executable({ env: options.env, platform, exists: options.exists })
      : options.exe;
  return exe ? samePath(path, exe, platform) : false;
}
