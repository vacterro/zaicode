import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  runLauncherDefault,
} from "./zaicodeSaipenOwnership.js";
import { projectHasSaipen } from "./zaicodeSaipenSwitch.js";

/**
 * T-640 / SRC-474 §5: the operator's explicit "register this file with SAIPEN"
 * ingress.
 *
 * The model must never turn an operator document into a one-line paraphrase,
 * and ZAICODE must never mint a receipt from a file the operator did not point
 * at. This is the one route: the caller names a real local file and the project
 * that owns it, and the SAIPEN launcher stores the bytes through its own
 * original-byte transport (`source capture --file`). Content integrity and
 * authority stay separate facts; the receipt records what SAIPEN can prove.
 */
export interface SaipenSourceCaptureRequest {
  /** Canonical project root; the receipt belongs to this SAIPEN project. */
  workspacePath: string;
  /** Absolute path of the operator's file on the Host. */
  filePath: string;
}

export interface SaipenSourceCaptureResult {
  ok: boolean;
  receipt?: string;
  sourceSha256?: string;
  code?: string;
  detail?: string;
}

export interface SaipenSourceCaptureDeps {
  /** Injected for tests: answers the launcher output for the fixed argv. */
  runLauncher?: (launcher: string, args: string[], cwd: string) => Promise<string>;
  resolveHome?: (projectPath: string) => Promise<string | null>;
  resolveLauncher?: (home: string) => string | null;
  exists?: (path: string) => boolean;
  isDirectory?: (path: string) => boolean;
}

/**
 * The one fixed argv this capability may run. `--file` carries the operator's
 * own bytes; nothing here is assembled from renderer text beyond the path, and
 * no shell string is ever built.
 */
export function saipenSourceCaptureArgv(filePath: string): string[] {
  return ["source", "capture", "--file", filePath, "--kind", "user_instruction", "--json"];
}

/** The launcher cannot receive these characters safely through cmd.exe. */
function unsafeForLauncher(value: string): boolean {
  return /["%\r\n]/.test(value);
}

function parseLauncherAnswer(output: string): SaipenSourceCaptureResult {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return { ok: false, code: "UNREADABLE_LAUNCHER_ANSWER", detail: output.trim().slice(0, 300) };
  }
  try {
    const parsed = JSON.parse(output.slice(start, end + 1)) as {
      ok?: unknown;
      code?: unknown;
      receipt?: unknown;
      source_sha256?: unknown;
      detail?: unknown;
    };
    if (parsed.ok === true && typeof parsed.receipt === "string") {
      return {
        ok: true,
        receipt: parsed.receipt,
        ...(typeof parsed.source_sha256 === "string" ? { sourceSha256: parsed.source_sha256 } : {}),
      };
    }
    return {
      ok: false,
      ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
      ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
    };
  } catch {
    return { ok: false, code: "UNREADABLE_LAUNCHER_ANSWER", detail: output.trim().slice(0, 300) };
  }
}

export async function captureSaipenSource(
  request: SaipenSourceCaptureRequest,
  deps: SaipenSourceCaptureDeps = {},
): Promise<SaipenSourceCaptureResult> {
  const exists = deps.exists ?? existsSync;
  const workspacePath = request.workspacePath?.trim() ?? "";
  const filePath = request.filePath?.trim() ?? "";
  if (!workspacePath || !isAbsolute(workspacePath) || !exists(workspacePath)) {
    return { ok: false, code: "WORKSPACE_UNAVAILABLE", detail: "the project root does not exist" };
  }
  if (!projectHasSaipen(workspacePath, exists)) {
    return {
      ok: false,
      code: "NOT_SAIPEN_PROJECT",
      detail: "the project has no .saipen directory; a receipt cannot be attached to it",
    };
  }
  if (!filePath || !isAbsolute(filePath)) {
    return { ok: false, code: "PATH_UNAVAILABLE", detail: "the attachment has no local path" };
  }
  if (!exists(filePath)) {
    return { ok: false, code: "PATH_UNAVAILABLE", detail: "the file is no longer on disk" };
  }
  const isDirectory = deps.isDirectory ?? ((path: string) => statSync(path).isDirectory());
  try {
    if (isDirectory(filePath)) {
      return { ok: false, code: "PATH_UNAVAILABLE", detail: "the attachment is a directory" };
    }
  } catch {
    return { ok: false, code: "PATH_UNAVAILABLE", detail: "the file could not be inspected" };
  }
  if (unsafeForLauncher(filePath) || unsafeForLauncher(workspacePath)) {
    return {
      ok: false,
      code: "PATH_UNSAFE_FOR_LAUNCHER",
      detail: "the path contains characters the SAIPEN launcher cannot receive safely",
    };
  }

  const home = await (deps.resolveHome ?? resolveSaipenHome)(workspacePath);
  if (!home) {
    return { ok: false, code: "SAIPEN_HOME_UNAVAILABLE", detail: "SAIPEN 8.x is retired and runs only from the home named in SAIPEN_HOME" };
  }
  const launcher = (deps.resolveLauncher ?? resolveSaipenLauncher)(home);
  if (!launcher) {
    return { ok: false, code: "SAIPEN_LAUNCHER_UNAVAILABLE", detail: `no launcher under ${home}` };
  }

  const run = deps.runLauncher ?? ((path, args, cwd) => runLauncherDefault(path, args, cwd, 60_000));
  try {
    const output = await run(launcher, saipenSourceCaptureArgv(filePath), workspacePath);
    return parseLauncherAnswer(output);
  } catch (error) {
    return {
      ok: false,
      code: "LAUNCHER_FAILED",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
