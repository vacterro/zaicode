import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionPort, HookStopAwait } from "@zcode/contracts";
import { isLegacySaipenProject } from "@zcode/shared/node";

/**
 * SAIHANDOFF XXVII: the host reads the canonical SAIPEN background-wait lane
 * from the engine itself (`saipen status --json` -> `inflight`). The hook may
 * already carry it as `saipenAwait`; this probe is the host-owned fallback so
 * the gate is enforced even when the installed hook is older than the engine.
 *
 * Read-only and fail-open: a project without `.saipen/`, an unreadable STATE,
 * a missing launcher or any engine failure returns null and the ordinary
 * continuation proceeds. A probe failure must never trap the turn.
 */

export interface SaipenLauncher {
  home: string;
  launcher: string;
}

export function resolveSaipenLauncher(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): SaipenLauncher | null {
  // Only a project that carries SAIPEN 8.x memory alone (SAIPEN's Discover
  // table: no 0.x store here or above); the host never probes an unrelated home.
  if (!isLegacySaipenProject(cwd)) return null;
  // SAIPEN 8.x is retired: only the home the operator names in SAIPEN_HOME;
  // a `saipen_home:` line in the project's old STATE.md binds nothing any more.
  const home = String(env.SAIPEN_HOME ?? "").trim();
  if (!home) return null;
  const launcher = join(home, "bin", process.platform === "win32" ? "saipen.cmd" : "saipen");
  return existsSync(launcher) ? { home, launcher } : null;
}

function projectTask(cwd: string): string | null {
  try {
    const state = readFileSync(join(cwd, ".saipen", "STATE.md"), "utf8");
    const match = /^task:\s*"?([^"\r\n]+)"?\s*$/m.exec(state);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function asAwait(lane: Record<string, unknown>, expectedTask: string | null): HookStopAwait | null {
  const ticket = typeof lane.ticket === "string" ? lane.ticket : null;
  // The engine already scopes the lane to the project; the task check keeps a
  // sibling ticket's gate from parking an unrelated current objective.
  if (expectedTask && ticket && ticket !== expectedTask) return null;
  if (lane.tree_frozen !== true && lane.refusal_code !== "TREE_UNDER_TEST") return null;
  return {
    ...(typeof lane.kind === "string" && lane.kind ? { kind: lane.kind } : {}),
    ticket,
    pid: typeof lane.pid === "number" && Number.isInteger(lane.pid) ? lane.pid : null,
    since: typeof lane.since === "string" ? lane.since : null,
    treeFrozen: lane.tree_frozen === true,
    refusalCode: typeof lane.refusal_code === "string" ? lane.refusal_code : null,
    awaitRule: typeof lane.await === "string" ? lane.await : null,
  };
}

export async function readSaipenBackgroundAwait(
  executionPort: Pick<ExecutionPort, "run"> | undefined,
  cwd: string,
  signal?: AbortSignal,
): Promise<HookStopAwait | null> {
  if (!executionPort) return null;
  const resolved = resolveSaipenLauncher(cwd);
  if (!resolved) return null;
  try {
    const result = await executionPort.run(
      {
        command: { mode: "shell", command: `"${resolved.launcher}" status --json` },
        cwd,
        env: { set: { SAIPEN_HOME: resolved.home } },
        timeoutMs: 20_000,
        outputLimit: { maxBufferBytes: 512 * 1024, maxInlineBytes: 512 * 1024, persistOutput: "none" },
      },
      { signal },
    );
    if (result.status !== "completed" || result.exitCode !== 0) return null;
    const parsed = JSON.parse(result.stdout.text) as { inflight?: unknown };
    const lane = parsed?.inflight;
    if (!lane || typeof lane !== "object" || Array.isArray(lane)) return null;
    return asAwait(lane as Record<string, unknown>, projectTask(cwd));
  } catch {
    return null;
  }
}
