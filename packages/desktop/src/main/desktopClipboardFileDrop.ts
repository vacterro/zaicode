import { execFile } from "node:child_process";
import { win32 } from "node:path";
import type { WriteClipboardFilesResult } from "@zcode/shared";
import { PlatformChannels } from "@zcode/shared";
import { BrowserWindow, ipcMain } from "electron";
import { createEncodedPowerShellArgs } from "../../scripts/powershell-command.mjs";
import {
  encodeFileDropPaths,
  validateClipboardFileDropPaths,
  WINDOWS_FILE_DROP_SCRIPT,
} from "./zaicodeClipboardFileDrop.js";

/**
 * T-477: the IPC boundary that turns validated host paths into a real Windows
 * file drop.
 *
 * Only Windows has a file-drop clipboard format worth writing (`CF_HDROP`);
 * elsewhere the caller is told `not_supported` rather than left guessing. A
 * non-zero PowerShell exit is reported as a failure with its `reason=` code, so
 * a refused drop is never mistaken for a successful one.
 */

const FILE_DROP_TIMEOUT_MS = 10_000;

interface FileDropDependencies {
  execute(command: string, args: readonly string[], timeoutMs: number): Promise<string>;
  platform: NodeJS.Platform;
  systemRoot: string;
}

/** The Windows PowerShell that always ships with the OS, not a PATH lookup. */
function systemWindowsPowerShell(systemRoot: string): string {
  return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export const defaultFileDropDependencies: FileDropDependencies = {
  execute: (command, args, timeoutMs) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        command,
        [...args],
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            const reason = /reason=([a-z_]+)/.exec(String(stderr ?? ""))?.[1];
            reject(new Error(reason ?? error.message));
            return;
          }
          resolve(stdout);
        },
      );
    }),
  platform: process.platform,
  systemRoot: process.env.SystemRoot ?? "C:\\Windows",
};

/**
 * Publish `paths` as one native file drop. Pure decision first (what may be
 * announced), then one encoded PowerShell call that does the actual Write.
 */
export async function writeClipboardFileDrop(
  paths: unknown,
  dependencies: FileDropDependencies = defaultFileDropDependencies,
): Promise<WriteClipboardFilesResult> {
  const validated = validateClipboardFileDropPaths(paths);
  if (!validated.ok) return { success: false, error: validated.reason };
  if (dependencies.platform !== "win32") {
    return { success: false, error: "not_supported" };
  }
  try {
    const stdout = await dependencies.execute(
      systemWindowsPowerShell(dependencies.systemRoot),
      createEncodedPowerShellArgs(WINDOWS_FILE_DROP_SCRIPT, [encodeFileDropPaths(validated.paths)]),
      FILE_DROP_TIMEOUT_MS,
    );
    const written = Number(/files=(\d+)/.exec(stdout)?.[1] ?? Number.NaN);
    if (!Number.isFinite(written) || written !== validated.paths.length) {
      return { success: false, error: "clipboard_write_failed" };
    }
    return { success: true, files: written };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error && error.message ? error.message : "clipboard_write_failed",
    };
  }
}

export function registerDesktopClipboardFileDropIpcHandler(): void {
  ipcMain.handle(PlatformChannels.WriteClipboardFiles, async (event, paths: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender)) {
      return { success: false, error: "invalid_sender" } satisfies WriteClipboardFilesResult;
    }
    return writeClipboardFileDrop(paths);
  });
}
