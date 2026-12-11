/**
 * T-613: build the standard, user-confirmed UAC elevation command for the
 * ZAICODE launcher. This module is a read-only command builder: it never
 * starts a process, changes a token, disables UAC or stores credentials.
 * The returned script is meant for the operator to run explicitly.
 */

import type { WindowsPrivilegeState } from "./windowsPrivilegeDiagnostics.js";

export interface WindowsElevatedStartTarget {
  executablePath: string;
  arguments?: readonly string[];
}

export interface ElevatedStartCommand {
  verb: "RunAs";
  executablePath: string;
  arguments: readonly string[];
  script: string;
}

/** PowerShell single-quoted string: only the quote itself needs doubling. */
function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function isAbsoluteWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/**
 * Template consumed by buildElevatedStartCommand. Placeholders are replaced
 * with PowerShell-quoted literals; no operator or model text is interpolated
 * as code.
 */
export const ELEVATED_START_SCRIPT = [
  "$exe = __EXECUTABLE__",
  "$args = __ARGUMENTS__",
  "Start-Process -FilePath $exe -ArgumentList $args -Verb RunAs",
].join("\n");

export function buildElevatedStartCommand(target: WindowsElevatedStartTarget): ElevatedStartCommand {
  const path = (target.executablePath || "").trim();
  if (!isAbsoluteWindowsPath(path)) {
    throw new Error("elevated start requires an absolute Windows executable path");
  }
  const args = [...(target.arguments ?? [])];
  const script = ELEVATED_START_SCRIPT.replace("__EXECUTABLE__", quotePowerShell(path)).replace(
    "__ARGUMENTS__",
    `[string[]] @(${args.map(quotePowerShell).join(", ")})`,
  );
  return { verb: "RunAs", executablePath: path, arguments: args, script };
}

/** Truthful operator guidance: elevation always needs an interactive UAC "Yes". */
export function elevatedRestartDiagnostic(state: WindowsPrivilegeState): string {
  if (state === "ELEVATED") {
    return "ZAICODE already runs with an elevated token. No restart is needed.";
  }
  if (state === "NOT_ELEVATED") {
    return [
      "ZAICODE is not elevated. Use the standard UAC-confirmed elevated restart:",
      "run the generated Start-Process -Verb RunAs command and confirm the Windows UAC prompt.",
    ].join(" ");
  }
  if (state === "QUERY_FAILED") {
    return "Privilege query failed. Fix the probe before attempting an elevated restart; no UAC prompt was requested.";
  }
  return "Privilege state is unavailable. No elevated restart was requested; verify the token first.";
}
