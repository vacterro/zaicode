import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  runLauncherDefault,
  SaipenWriteUnconfirmed,
} from "./zaicodeSaipenOwnership.js";
import { projectHasSaipen } from "./zaicodeSaipenSwitch.js";

/**
 * T-635 / SRC-474 §14: the machine-readable collect outcome.
 *
 * `recordCollectOutcome` existed but had no production caller, so the renderer
 * could only know that the Host ACCEPTED a chat command — never whether SAIPEN
 * integrated the package, found it stale, or had already consumed it. The
 * launcher's own `collect --json` answer carries exactly that classification.
 * This module runs the fixed grammar (top-level `collect` for the two
 * complete-package producers, `sub collect` for the four core-review roles) and
 * maps the answer to the closed outcome vocabulary. A model never parses it.
 */
export type SaipenCollectOutcome =
  | "INTEGRATED"
  | "ALREADY_CONSUMED"
  | "STALE"
  | "NOT_READY"
  | "ROLE_NOT_RUN"
  | "AUTHORITY_BLOCKED"
  | "RETRYABLE_FAILURE"
  | "UNKNOWN_OUTCOME";

export const ZAICODE_SAIPEN_COLLECT_PRODUCERS = ["saitranslate", "saiwiki"] as const;
export const ZAICODE_SUB_COLLECT_ROLES = ["saihunt", "saitest", "saipython", "saiui"] as const;

export interface SaipenCollectResult {
  ok: boolean;
  outcome: SaipenCollectOutcome;
  /** Raw launcher code, preserved for evidence. */
  code?: string;
  detail?: string;
}

/** The one grammar the launcher admits; anything else is refused, never guessed. */
export function saipenCollectArgv(producer: string): string[] | null {
  if ((ZAICODE_SAIPEN_COLLECT_PRODUCERS as readonly string[]).includes(producer)) {
    return ["collect", producer, "--json"];
  }
  if ((ZAICODE_SUB_COLLECT_ROLES as readonly string[]).includes(producer)) {
    return ["sub", "collect", producer, "--json"];
  }
  return null;
}

export function mapSaipenCollectAnswer(
  ok: boolean,
  code: string | undefined,
  detail: string | undefined,
): SaipenCollectOutcome {
  if (ok) {
    if (code === "SUB_COLLECT") return "INTEGRATED";
    if (code === "ALREADY_COLLECTED") return "ALREADY_CONSUMED";
    return "UNKNOWN_OUTCOME";
  }
  switch (code) {
    case "ALREADY_COLLECTED":
      return "ALREADY_CONSUMED";
    case "PACKAGE_INCOMPLETE":
      // "stale READY package(s)" is a freshness refusal; the empty-queue form is
      // a genuine not-ready. Both must not re-dispatch the same generation.
      return detail && /stale/i.test(detail) ? "STALE" : "NOT_READY";
    case "TICKET_NOT_FOUND":
      return "ROLE_NOT_RUN";
    case "CORRUPT_JOURNAL":
    case "INVALID_MANIFEST":
      return "AUTHORITY_BLOCKED";
    case "MALFORMED_PACKAGE":
      return "RETRYABLE_FAILURE";
    default:
      return "UNKNOWN_OUTCOME";
  }
}

export interface SaipenCollectDeps {
  runLauncher?: (launcher: string, args: string[], cwd: string) => Promise<string>;
  resolveHome?: (projectPath: string) => Promise<string | null>;
  resolveLauncher?: (home: string) => string | null;
  exists?: (path: string) => boolean;
}

function parseLauncherJson(output: string): { ok?: unknown; code?: unknown; detail?: unknown } | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(output.slice(start, end + 1)) as {
      ok?: unknown;
      code?: unknown;
      detail?: unknown;
    };
  } catch {
    return null;
  }
}

export async function collectSaipenProducer(
  request: { workspacePath: string; producer: string },
  deps: SaipenCollectDeps = {},
): Promise<SaipenCollectResult> {
  const exists = deps.exists ?? existsSync;
  const workspacePath = request.workspacePath?.trim() ?? "";
  if (!workspacePath || !isAbsolute(workspacePath) || !exists(workspacePath)) {
    return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "WORKSPACE_UNAVAILABLE" };
  }
  if (!projectHasSaipen(workspacePath, exists)) {
    return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "NOT_SAIPEN_PROJECT" };
  }
  const argv = saipenCollectArgv(request.producer.trim());
  if (!argv) {
    return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "UNKNOWN_PRODUCER" };
  }
  if (/["%\r\n]/.test(workspacePath)) {
    return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "PATH_UNSAFE_FOR_LAUNCHER" };
  }
  const home = await (deps.resolveHome ?? resolveSaipenHome)(workspacePath);
  if (!home) return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "SAIPEN_HOME_UNAVAILABLE" };
  const launcher = (deps.resolveLauncher ?? resolveSaipenLauncher)(home);
  if (!launcher) {
    return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "SAIPEN_LAUNCHER_UNAVAILABLE" };
  }
  const run = deps.runLauncher ?? ((path, args, cwd) => runLauncherDefault(path, args, cwd, 120_000));
  try {
    const output = await run(launcher, argv, workspacePath);
    const parsed = parseLauncherJson(output);
    if (!parsed) {
      return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "UNREADABLE_LAUNCHER_ANSWER" };
    }
    const code = typeof parsed.code === "string" ? parsed.code : undefined;
    const detail = typeof parsed.detail === "string" ? parsed.detail : undefined;
    const ok = parsed.ok === true;
    return {
      ok,
      outcome: mapSaipenCollectAnswer(ok, code, detail),
      ...(code ? { code } : {}),
      ...(detail ? { detail } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      outcome: error instanceof SaipenWriteUnconfirmed ? "UNKNOWN_OUTCOME" : "RETRYABLE_FAILURE",
      code: "LAUNCHER_FAILED",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
