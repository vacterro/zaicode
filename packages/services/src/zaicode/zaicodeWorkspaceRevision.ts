import { execFile } from "node:child_process";

/**
 * T52: the project's Git HEAD, read without optional locks so it never takes the index lock of a
 * repository its agents commit in (see T45). Null for a project without Git or an unreadable one.
 */
export function readZaicodeWorkspaceRevision(workspacePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["rev-parse", "HEAD"],
      {
        cwd: workspacePath,
        timeout: 5_000,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    );
  });
}
