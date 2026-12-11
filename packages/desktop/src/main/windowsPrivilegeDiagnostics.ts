/**
 * T-615: read-only Windows privilege diagnostics for the real ZAICODE process.
 *
 * This module never elevates, disables UAC, changes ACLs or starts a privileged
 * listener. It asks the operating system for the current process token's
 * identity, administrator role and enabled privileges, and returns a typed
 * verdict so the caller can diagnose insufficient rights before an operation
 * that needs them.
 */

export const WINDOWS_PRIVILEGE_STATES = [
  "ELEVATED",
  "NOT_ELEVATED",
  "UNAVAILABLE",
  "QUERY_FAILED",
] as const;

export type WindowsPrivilegeState = (typeof WINDOWS_PRIVILEGE_STATES)[number];

export interface WindowsPrivilegeSnapshot {
  state: WindowsPrivilegeState;
  isAdministrator: boolean | null;
  integrityLevel: string | null;
  principal: string | null;
  enabledPrivileges: readonly string[];
  reason: string;
  queriedAt: string;
}

/** Injection seam: real runner calls PowerShell; tests supply a bounded fake. */
export type PrivilegeProbe = (script: string) => Promise<{ stdout: string; stderr: string }>;

export const WINDOWS_PRIVILEGE_PROBE_SCRIPT = [
  "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
  "$principal = [Security.Principal.WindowsPrincipal]::new($id)",
  "$admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  "$groups = whoami /groups /fo csv",
  "$level = 'unknown'",
  "foreach ($line in ($groups -split \"`r?`n\")) {",
  "  if ($line -match 'Mandatory Label\\\\([^,\"]+)') { $level = $Matches[1] }",
  "}",
  "Write-Output (\"PRINCIPAL=\" + $id.Name)",
  "Write-Output (\"ADMIN=\" + $admin)",
  "Write-Output (\"INTEGRITY=\" + $level)",
  "whoami /priv /fo csv",
].join("\n");

function parseLine(lines: string[], prefix: string): string | null {
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trim() || null;
}

/** Enabled privileges are the CSV rows whose State column says Enabled. */
export function parseEnabledPrivileges(privOutput: string): string[] {
  const names: string[] = [];
  for (const line of privOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^\s*Privilege Name/i.test(trimmed)) continue;
    const columns = trimmed.split(",").map((cell) => cell.replace(/^"|"$/g, "").trim());
    if (columns.length < 2 || !/^Se[A-Za-z]+Privilege$/i.test(columns[0]!)) continue;
    if (columns.some((cell) => /^Enabled$/i.test(cell))) names.push(columns[0]!);
  }
  return names;
}

export async function probeWindowsPrivileges(
  probe: PrivilegeProbe,
  now: () => Date = () => new Date(),
): Promise<WindowsPrivilegeSnapshot> {
  const queriedAt = now().toISOString();
  let result: { stdout: string; stderr: string };
  try {
    result = await probe(WINDOWS_PRIVILEGE_PROBE_SCRIPT);
  } catch (error) {
    return {
      state: "QUERY_FAILED",
      isAdministrator: null,
      integrityLevel: null,
      principal: null,
      enabledPrivileges: [],
      reason: `privilege probe failed: ${error instanceof Error ? error.message : String(error)}`,
      queriedAt,
    };
  }
  const lines = result.stdout.split(/\r?\n/);
  const principal = parseLine(lines, "PRINCIPAL=");
  const adminText = parseLine(lines, "ADMIN=");
  const integrityLevel = parseLine(lines, "INTEGRITY=");
  if (!principal || (adminText !== "True" && adminText !== "False")) {
    return {
      state: "UNAVAILABLE",
      isAdministrator: null,
      integrityLevel,
      principal,
      enabledPrivileges: [],
      reason: "privilege probe returned no usable identity or role",
      queriedAt,
    };
  }
  const isAdministrator = adminText === "True";
  return {
    state: isAdministrator ? "ELEVATED" : "NOT_ELEVATED",
    isAdministrator,
    integrityLevel,
    principal,
    enabledPrivileges: parseEnabledPrivileges(result.stdout),
    reason: isAdministrator
      ? "process token carries the Windows administrator role"
      : "process token does not carry the Windows administrator role",
    queriedAt,
  };
}

/** True when a child process can inherit the parent's elevated token. */
export function canInheritElevatedContext(snapshot: WindowsPrivilegeSnapshot): boolean {
  return snapshot.state === "ELEVATED" && snapshot.isAdministrator === true;
}
