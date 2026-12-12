import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ZaicodeAuditLoopOwnershipAnswer } from "./zaicodeAuditLoopService.js";
import { runSaipenStatus } from "./zaicodeSaipenStatusShare.js";
import { projectHasSaipen } from "./zaicodeSaipenSwitch.js";

/**
 * Canonical SAIPEN Ownership & Admission Adapter (T-291, Workstream 1).
 *
 * Connects the ZAICODE Audit Loop to SAIPEN's authoritative launcher query
 * (`saipen status --json`), ensuring governed projects mutate source only when
 * proven unowned or authorized.
 *
 * Rules (SRC-202 / T-291):
 * 1. An unowned authorized SAIPEN project can proceed.
 * 2. A project with a foreign owner refuses remediation (SAIPEN_OWNERSHIP_REJECTED).
 * 3. An unavailable authority fails closed (OWNERSHIP_QUERY_UNAVAILABLE).
 * 4. A stale authority snapshot (drifted disk state or generation) is refused.
 * 5. A non-SAIPEN workspace preserves its existing policy.
 * 6. Never invent approval from the absence of a BOARD row for a claimed ticket.
 * 7. Never compare SAIPEN owner strings directly with unrelated ZAICODE agent IDs.
 * 8. Recheck authority immediately before source-changing remediation.
 */

/**
 * `saipen status` is not a cheap call: the engine validates the checkpoint and
 * walks the board. Measured on the canonical ZAICODE workspace on 2026-12-10:
 * 12.2 s, 17.5 s and 37.8 s for the same command (207 KB of JSON), so a 15 s cap
 * timed out on a HEALTHY engine under ordinary load. Both readers of this call
 * (persistent grant, ownership) treat a timeout as "no authority", so the cap
 * made the audit autopilot stand down at random. The budget is deliberately
 * generous: it bounds a hang, not a slow machine.
 */
export const SAIPEN_STATUS_TIMEOUT_MS = 120_000;
export const SAIPEN_STATUS_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface ZaicodeSaipenOwnershipDeps {
  /** Test/custom hook to execute the launcher. */
  runLauncher?: (launcher: string, args: string[], projectPath: string) => Promise<string>;
  /** Test/custom hook to resolve SAIPEN_HOME. */
  resolveHome?: (projectPath: string) => Promise<string | null>;
  /** Timestamp provider. */
  now?: () => number;
  /** Logger for diagnostics. */
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
  /** Explicitly authorized SAIPEN owner name for this runner, if any. */
  authorizedOwner?: string | null;
}

export interface ParsedBoardDoingTicket {
  id: string;
  description: string;
  owner: string | null;
  claimTime: string | null;
  claimSession: string | null;
}

/**
 * Parse tickets in the ## DOING section of BOARD.md.
 */
export function parseBoardDoingTickets(boardText: string): ParsedBoardDoingTicket[] {
  const doingStart = boardText.indexOf("## DOING");
  if (doingStart < 0) return [];
  const afterDoing = boardText.slice(doingStart + "## DOING".length);
  const nextSectionMatch = /\r?\n## [A-Z]+/.exec(afterDoing);
  const doingSection = nextSectionMatch ? afterDoing.slice(0, nextSectionMatch.index) : afterDoing;

  const lines = doingSection.split(/\r?\n/);
  const tickets: ParsedBoardDoingTicket[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("- [") || !trimmed.includes("]")) continue;
    const match = /^- \[[/ x]\]\s+(T-\d+)\s+([^|]*)(?:\|(.*))?$/.exec(trimmed);
    if (!match) continue;
    const id = match[1];
    const rawDesc = match[2];
    if (!id || rawDesc === undefined) continue;
    const description = rawDesc.trim();
    const fieldsStr = match[3] ?? "";
    const fields: Record<string, string> = {};
    for (const part of fieldsStr.split("|")) {
      const fieldMatch = /^\s*([a-zA-Z0-9_]+)\s*:\s*(.*?)\s*$/.exec(part);
      if (fieldMatch && fieldMatch[1] && fieldMatch[2] !== undefined) {
        fields[fieldMatch[1]] = fieldMatch[2];
      }
    }
    tickets.push({
      id,
      description,
      owner: fields.owner || null,
      claimTime: fields.claim_time || null,
      claimSession: fields.claim_session || null,
    });
  }
  return tickets;
}

/**
 * Resolve SAIPEN_HOME from process environment or `.saipen/STATE.md`.
 */
export async function resolveSaipenHome(
  projectPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (env.SAIPEN_HOME?.trim()) return env.SAIPEN_HOME.trim();
  try {
    const statePath = join(projectPath, ".saipen", "STATE.md");
    if (!existsSync(statePath)) return null;
    const state = readFileSync(statePath, "utf8");
    const match = /^saipen_home:\s*"?([^"\r\n]+)"?\s*$/m.exec(state);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Locate the saipen launcher executable in SAIPEN_HOME.
 */
export function resolveSaipenLauncher(home: string): string | null {
  const launcherName = process.platform === "win32" ? "saipen.cmd" : "saipen";
  const primary = join(home, "bin", launcherName);
  if (existsSync(primary)) return primary;

  // Well-known machine installation path fallback on Windows
  if (process.platform === "win32") {
    const machineFallback = "C:\\ProgramData\\SAI\\SAIPEN\\bin\\saipen.cmd";
    if (existsSync(machineFallback)) return machineFallback;
  }
  return null;
}

const invocations = new Set<{ cancel?: () => void; closed: Promise<void> }>();
const activeWrites = new Set<string>();
let quiescing = false;
let cleanupFailed = false;
export class SaipenWriteUnconfirmed extends Error {}

export async function shutdownSaipenLaunchers(): Promise<void> {
  quiescing = true;
  const pending = [...invocations];
  for (const item of pending) item.cancel?.();
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.all(pending.map((item) => item.closed)),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("SAIPEN shutdown still pending")), 2200);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
  if (cleanupFailed) throw new Error("SAIPEN cleanup unverified");
}

/**
 * Default production launcher runner invoking `saipen status --json`.
 *
 * `env` lets a caller that names its target explicitly
 * (`--project-root <path>`) drop an inherited `SAIPEN_PROJECT_ROOT` /
 * `SAIPEN_PROJECT_LINEAGE` pair before spawning. That is not an admission
 * bypass: the explicit root is still proved to be a real SAIPEN project by the
 * launcher itself, and the ambient pair exists to stop a *guessed* root, not a
 * named one. Left in place, a desktop launched from project A could not
 * publish into project B's inbox, which is exactly the multi-project case this
 * API serves.
 */
export function runLauncherDefault(
  launcher: string,
  args: string[],
  projectPath: string,
  timeoutMs = SAIPEN_STATUS_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (quiescing) throw new Error("SAIPEN launcher is shutting down");
    if ([launcher, projectPath, ...args].some((arg) => /["%\r\n]/.test(arg))) {
      throw new Error("path contains characters that cannot be passed to the SAIPEN launcher safely");
    }
    const windows = process.platform === "win32";
    // 只把只读查询放入私有作业。写操作和持久服务不能随查询一起销毁。
    const read = args[0] === "status" || (args[0] === "audit" && args[1] === "status");
    const managed = windows && read;
    const writeKey = JSON.stringify([launcher, projectPath, args]);
    if (!read && activeWrites.has(writeKey)) throw new SaipenWriteUnconfirmed("SAIPEN write still pending");
    const command = '"' + [launcher, ...args].map((arg) => '"' + arg + '"').join(" ") + '"';
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const helper = managed && resources && existsSync(join(resources, "tools", "owned-read.exe"))
      ? join(resources, "tools", "owned-read.exe")
      : managed ? fileURLToPath(new URL("../../../desktop/bundled-tools/owned-read.exe", import.meta.url)) : "";
    const child = spawn(
      managed ? helper : windows ? process.env.ComSpec || "cmd.exe" : launcher,
      managed ? [command] : windows ? ["/d", "/v:off", "/s", "/c", command] : args,
      {
        cwd: projectPath, env, windowsHide: true,
        windowsVerbatimArguments: windows && !managed,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child.stdin!.on("error", () => {});
    const done = Promise.withResolvers<void>();
    const item = { cancel: read ? () => abort() : undefined, closed: done.promise };
    invocations.add(item);
    if (!read) activeWrites.add(writeKey);
    child.once("close", () => {
      invocations.delete(item);
      if (!read) activeWrites.delete(writeKey);
      done.resolve();
    });
    if (!managed) child.stdin!.end();
    child.stderr!.resume();
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let fallback: NodeJS.Timeout | undefined;
    let settled = false;
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      if (error?.message.includes("cleanup unverified") || error?.message.includes("containment failed")) {
        cleanupFailed = true;
        console.warn("[SAIPEN] launcher cleanup unverified");
      }
      clearTimeout(timer);
      clearTimeout(fallback);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    }
    function cancel(reason: Error) {
      if (failure || settled) return;
      failure = reason;
      if (managed) child.stdin!.end();
      else if (read) child.kill();
      else {
        // 已提交的写操作必须允许完成，继续排空管道。
        finish(new SaipenWriteUnconfirmed(reason.message));
        return;
      }
      fallback = setTimeout(() => {
        if (managed) child.kill();
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish(new Error(reason.message + " (cleanup unverified)"));
      }, 2000);
    }
    const abort = () => cancel(new Error("SAIPEN read aborted"));
    const timer = setTimeout(() => cancel(new Error("saipen status did not answer in " + timeoutMs / 1000 + "s")), timeoutMs);
    if (read) signal?.addEventListener("abort", abort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= SAIPEN_STATUS_MAX_OUTPUT_BYTES) chunks.push(chunk);
      else cancel(new Error("SAIPEN output limit exceeded"));
    });
    child.once("error", finish);
    child.once("close", (code) => {
      if (failure) {
        finish(new Error(failure.message + (managed && code === 124 ? " (job empty)" : " (cleanup unverified)")));
      } else if (managed && code === 125) {
        finish(new Error("SAIPEN process containment failed"));
      } else if (code !== 0 && !Buffer.concat(chunks).includes(123)) {
        finish(new Error("saipen launcher exited with code " + code));
      } else finish();
    });
  });
}

/**
 * Query SAIPEN ownership and authority for a workspace.
 */
export async function querySaipenOwnership(
  workspacePath: string,
  deps: ZaicodeSaipenOwnershipDeps = {},
): Promise<ZaicodeAuditLoopOwnershipAnswer> {
  if (!projectHasSaipen(workspacePath)) {
    // Non-SAIPEN workspace preserves its existing policy
    return {
      authoritative: true,
      foreign: false,
      detail: "workspace is not governed by SAIPEN (no .saipen memory)",
    };
  }

  const statePath = join(workspacePath, ".saipen", "STATE.md");
  const boardPath = join(workspacePath, ".saipen", "BOARD.md");
  if (!existsSync(statePath)) {
    return {
      authoritative: false,
      foreign: false,
      detail: "governed workspace is missing .saipen/STATE.md",
    };
  }
  if (!existsSync(boardPath)) {
    return {
      authoritative: false,
      foreign: false,
      detail: "governed workspace is missing .saipen/BOARD.md",
    };
  }

  // Pre-query snapshot for freshness validation
  let stateStatBefore;
  let boardStatBefore;
  let stateContent: string;
  try {
    stateStatBefore = statSync(statePath);
    boardStatBefore = statSync(boardPath);
    stateContent = readFileSync(statePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      authoritative: false,
      foreign: false,
      detail: `failed to read pre-query workspace state: ${detail}`,
    };
  }

  const lastEventMatch = /^last_event:\s*"?(\d+)"?\s*$/m.exec(stateContent);
  const stateLastEvent = lastEventMatch?.[1] ?? null;

  // Resolve launcher
  const home = deps.resolveHome
    ? await deps.resolveHome(workspacePath)
    : await resolveSaipenHome(workspacePath);

  const launcher = home ? resolveSaipenLauncher(home) : null;
  if (!launcher) {
    return {
      authoritative: false,
      foreign: false,
      detail: `SAIPEN launcher executable could not be resolved (home=${home ?? "none"})`,
    };
  }

  // Run launcher query
  const runner = deps.runLauncher ?? runLauncherDefault;
  let output: string;
  try {
    output = await runSaipenStatus(runner, runLauncherDefault, launcher, workspacePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    deps.logger?.warn?.(`ZAICODE audit loop: SAIPEN status query failed: ${detail}`);
    return {
      authoritative: false,
      foreign: false,
      detail: `SAIPEN status query failed: ${detail}`,
    };
  }

  // Extract JSON payload
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return {
      authoritative: false,
      foreign: false,
      detail: "SAIPEN launcher output contains no valid JSON object",
    };
  }

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return {
      authoritative: false,
      foreign: false,
      detail: "SAIPEN launcher output JSON is unparsable",
    };
  }

  // Gate on SAIPEN response validity
  if (raw.ok !== true) {
    const code = typeof raw.code === "string" ? raw.code : "UNKNOWN";
    const reason = typeof raw.detail === "string" ? raw.detail : typeof raw.reason === "string" ? raw.reason : "failed";
    return {
      authoritative: false,
      foreign: false,
      detail: `SAIPEN reported ok: false (${code}: ${reason})`,
    };
  }

  if (raw.recovery_pending === true || raw.recovery_conflict === true) {
    return {
      authoritative: false,
      foreign: false,
      detail: "SAIPEN has an unfinished recovery operation in progress",
    };
  }

  if (Array.isArray(raw.board_errors) && raw.board_errors.length > 0) {
    return {
      authoritative: false,
      foreign: false,
      detail: `SAIPEN reports board error(s): ${raw.board_errors.join("; ")}`,
    };
  }

  // Post-query freshness check: ensure files did not drift while querying
  try {
    const stateStatAfter = statSync(statePath);
    const boardStatAfter = statSync(boardPath);
    if (
      stateStatAfter.mtimeMs !== stateStatBefore.mtimeMs ||
      stateStatAfter.size !== stateStatBefore.size ||
      boardStatAfter.mtimeMs !== boardStatBefore.mtimeMs ||
      boardStatAfter.size !== boardStatBefore.size
    ) {
      return {
        authoritative: false,
        foreign: false,
        detail: "workspace state was modified concurrently during authority query (stale snapshot)",
      };
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      authoritative: false,
      foreign: false,
      detail: `failed to verify post-query freshness: ${detail}`,
    };
  }

  // Execution generation freshness
  if (stateLastEvent && raw.log_tail_event != null && String(raw.log_tail_event) !== String(stateLastEvent)) {
    return {
      authoritative: false,
      foreign: false,
      detail: `stale status response: log tail event (${raw.log_tail_event}) does not match STATE.md last_event (${stateLastEvent})`,
    };
  }

  // Evaluate ownership from BOARD and status
  let boardText: string;
  try {
    boardText = readFileSync(boardPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      authoritative: false,
      foreign: false,
      detail: `failed to re-read BOARD.md: ${detail}`,
    };
  }

  const doingTickets = parseBoardDoingTickets(boardText);
  const claimedTicket =
    typeof raw.claimed_ticket === "string" &&
    raw.claimed_ticket.trim() &&
    raw.claimed_ticket.trim().toLowerCase() !== "none"
      ? raw.claimed_ticket.trim()
      : null;

  if (claimedTicket) {
    const matching = doingTickets.find((t) => t.id === claimedTicket);
    if (!matching) {
      // Invariant 8: Do not invent approval from the absence of a BOARD row
      return {
        authoritative: false,
        foreign: false,
        detail: `claimed ticket ${claimedTicket} is absent from BOARD.md ## DOING`,
      };
    }

    const owner = matching.owner;
    const claimTime = matching.claimTime;

    if (deps.authorizedOwner && owner === deps.authorizedOwner) {
      return {
        authoritative: true,
        foreign: false,
        detail: `${claimedTicket} is claimed by authorized owner '${owner}'`,
      };
    }

    if (owner) {
      return {
        authoritative: true,
        foreign: true,
        detail: `${claimedTicket} is claimed by owner '${owner}'${claimTime ? ` at ${claimTime}` : ""}`,
      };
    }

    return {
      authoritative: true,
      foreign: false,
      detail: `${claimedTicket} is in ## DOING without an owner`,
    };
  }

  // No claimed ticket reported by status
  if (doingTickets.length > 0) {
    return {
      authoritative: false,
      foreign: false,
      detail: `status reports no claimed ticket, but BOARD.md contains ${doingTickets.length} ticket(s) in ## DOING`,
    };
  }

  // Genuinely unowned and authorized
  return {
    authoritative: true,
    foreign: false,
    detail: "unowned authorized SAIPEN project (no active claim in ## DOING)",
  };
}

/**
 * Factory for injecting into ZaicodeAuditLoopService dependencies.
 */
export function createZaicodeSaipenOwnershipQuery(
  deps: ZaicodeSaipenOwnershipDeps = {},
): (workspacePath: string) => Promise<ZaicodeAuditLoopOwnershipAnswer> {
  return (workspacePath: string) => querySaipenOwnership(workspacePath, deps);
}
