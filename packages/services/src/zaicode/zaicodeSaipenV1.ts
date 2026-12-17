/**
 * SAIPEN 0.x snapshot reader: schema `saipen.v1` (SAIPEN docs/INTERFACE.md).
 *
 * SAIPEN keeps every continuation input in ONE document printed by `saipen
 * json` (parsed in @zcode/shared). This module runs the binary and maps the
 * document to a continuation decision. It never writes: writes go through the `saipen` CLI with `--goal <id>`, so a
 * replaced goal is refused by the engine rather than by a second opinion here.
 *
 * SAIPEN is optional. No binary, a failing binary, `present: false` or an
 * unparsable document is a plain project -- `absent` with the reason -- never
 * an error the Director has to handle specially. An unknown schema is refused
 * by name instead of guessed. `present: false` in a folder a 0.x store
 * governs is the binary's fault (an outdated build), and is named as such.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { saipenRebirthGoverns, saipenStoreProbeFromExists } from "@zcode/shared/node";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { decideSaipenV1, parseSaipenV1, type SaipenV1Decision, type SaipenV1Snapshot } from "@zcode/shared";

export {
  SAIPEN_V1_SCHEMA,
  decideSaipenV1,
  parseSaipenV1,
  saipenV1Next,
  saipenV1ObjectiveLine,
  type SaipenV1Checkpoint,
  type SaipenV1Decision,
  type SaipenV1DecisionKind,
  type SaipenV1Goal,
  type SaipenV1MemoryEntry,
  type SaipenV1ParseResult,
  type SaipenV1Snapshot,
  type SaipenV1Task,
} from "@zcode/shared";

/** A SAIPEN 0.x store governs this folder: `.saipen/` marked `saipen-rebirth 1` or `.saipen0/`, here or above. */
export function hasSaipen0Store(
  workspacePath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return saipenRebirthGoverns(workspacePath, exists === existsSync ? {} : { probe: saipenStoreProbeFromExists(exists) });
}

/**
 * The user's SAIPEN home, as SAIPEN itself resolves it (SAIPEN src/brief.rs
 * `user_home`): `SAIPEN0_HOME`, else `~/.saipen0` only while that older home
 * still exists, else `~/.saipen`. Never creates either.
 */
export function resolveSaipenUserHome(options: {
  env?: NodeJS.ProcessEnv;
  isDir?: (path: string) => boolean;
} = {}): string {
  const env = options.env ?? process.env;
  const isDir = options.isDir ?? ((path: string) => existsSync(path));
  const configured = (env.SAIPEN0_HOME ?? "").trim();
  if (configured) return configured;
  const base = env.USERPROFILE || env.HOME || homedir();
  const older = join(base, ".saipen0");
  return isDir(older) ? older : join(base, ".saipen");
}

/**
 * The 0.x binary, selected explicitly by its own path. The reference place is
 * `<SAIPEN home>/bin/saipen[.exe]` (resolveSaipenUserHome); a PATH hit is
 * accepted only under the native name (`saipen.exe`/`saipen`), never the 8.x
 * `saipen.cmd`.
 */
export function resolveSaipen0Executable(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  home?: string;
} = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const name = platform === "win32" ? "saipen.exe" : "saipen";
  const home = options.home ?? resolveSaipenUserHome({ env, isDir: exists });
  const local = join(home, "bin", name);
  if (exists(local)) return local;
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir.trim()) continue;
    const candidate = join(dir.trim(), name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface SaipenV1ReadOptions {
  /** Explicit executable; otherwise resolved by `resolveSaipen0Executable`. */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Test hook: replace the `<exe> json` process call. */
  run?: (exe: string, args: string[], cwd: string) => Promise<string>;
}

export interface SaipenV1ReadResult {
  decision: SaipenV1Decision;
  /** Why the answer is `absent` (or the parse refusal), null on a good read. */
  reason: string | null;
  snapshot: SaipenV1Snapshot | null;
}

function runSaipenJsonDefault(exe: string, cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ["json"],
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Run `<exe> json` in the project and decide. Any failure (no binary, non-zero
 * exit, timeout, unparsable output) is `absent` with the reason: the Director
 * then treats the project as a plain one and says why.
 */
export async function readSaipenV1(
  projectPath: string,
  options: SaipenV1ReadOptions = {},
): Promise<SaipenV1ReadResult> {
  const exe =
    options.exe === undefined
      ? resolveSaipen0Executable({ env: options.env, platform: options.platform })
      : options.exe;
  if (!exe) {
    return {
      decision: { kind: "absent", reason: "saipen 0.0.1 binary not found" },
      reason: "saipen 0.0.1 binary not found",
      snapshot: null,
    };
  }
  let stdout: string;
  try {
    stdout = options.run
      ? await options.run(exe, ["json"], projectPath)
      : await runSaipenJsonDefault(exe, projectPath, options.timeoutMs ?? 15_000);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const reason = `saipen json failed: ${detail}`;
    return { decision: { kind: "absent", reason }, reason, snapshot: null };
  }
  const parsed = parseSaipenV1(stdout);
  if (!parsed.ok) {
    return { decision: { kind: "absent", reason: parsed.reason }, reason: parsed.reason, snapshot: null };
  }
  if (!parsed.snapshot.present && hasSaipen0Store(projectPath)) {
    // The binary does not see the store this folder has: an earlier 0.0.1
    // build answers `present: false` for a canonical `.saipen/`. Say so
    // instead of reading the project as a plain one.
    const reason =
      `the SAIPEN binary at ${exe} does not see the 0.x store in ${projectPath}: ` +
      "an outdated or incompatible build (ZAICODE Doctor -Repair installs the pinned one)";
    return { decision: { kind: "absent", reason }, reason, snapshot: null };
  }
  const decision = decideSaipenV1(parsed.snapshot);
  return {
    decision,
    reason: decision.kind === "absent" ? (decision.reason ?? null) : null,
    snapshot: parsed.snapshot,
  };
}
