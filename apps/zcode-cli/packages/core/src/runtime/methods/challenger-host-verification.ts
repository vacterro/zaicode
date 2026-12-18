import { exec } from "node:child_process";
import type { IndependentChallengerCommandReceipt } from "./independent-challenger.js";

/**
 * SAIHANDOFF MODE 2 §9 — Host-side settlement of a reviewer's claimed checks.
 *
 * A reviewer that merely DESCRIBES a deterministic check is not evidence that
 * the check ran. The reviewer's `deterministicChecks` entry is a claim; the Host
 * re-executes it in the workspace it controls and only the observed subset
 * becomes evidence. A contradictory claim refuses approval, and a check that
 * cannot safely run is a recorded limitation -- never an approval.
 */

const CHALLENGER_CHECK_TIMEOUT_MS = 120_000;
export const MAX_HOST_VERIFIED_CHECKS = 5;

/**
 * A verification check may not change the implementation it judges. The Host
 * runs the reviewer's command, so obvious mutation and package installation are
 * refused instead of executed.
 */
const MUTATING_COMMAND_RE =
  /(?:^|[\s;&|(])(?:rm|rmdir|del|erase|mv|move|copy|cp|ren|rename|sed\s+-i|perl\s+-i|tee|touch|mkdir|git\s+(?:add|commit|push|reset|checkout|clean|stash|merge|rebase)|npm\s+(?:i|install|ci)|pnpm\s+(?:i|install|add)\s|yarn\s+(?:install|add)\s|bun\s+(?:install|add)\s)(?:\s|$)|>>?\s*(?!&)\S/i;

export interface ChallengerCommandOutcome {
  /** The observed process exit status, or null when it could not be observed. */
  exitCode: number | null;
  detail?: string;
}

export type ChallengerCommandRunner = (
  command: string,
  cwd: string,
) => Promise<ChallengerCommandOutcome>;

export const runCommandWithShell: ChallengerCommandRunner = (command, cwd) =>
  new Promise((resolve) => {
    exec(
      command,
      {
        cwd,
        timeout: CHALLENGER_CHECK_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error) => {
        if (!error) {
          resolve({ exitCode: 0 });
          return;
        }
        const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
        if (typeof code === "number") {
          resolve({ exitCode: code });
          return;
        }
        resolve({ exitCode: null, detail: error.message });
      },
    );
  });

export interface HostVerificationOutcome {
  verified: IndependentChallengerCommandReceipt[];
  /** A claim contradicted by the Host's own execution. */
  mismatch: string | null;
  /** A claim the Host could not safely or reliably execute. */
  unverifiable: string | null;
}

/**
 * Re-execute the reviewer's claimed checks and keep only what the Host observed.
 * The reviewer describes; the Host verifies claims about its own tool execution.
 */
export async function verifyClaimedChecks(input: {
  claims: readonly { command: string; exitCode: number }[];
  workspaceRoot: string;
  runner: ChallengerCommandRunner;
}): Promise<HostVerificationOutcome> {
  const verified: IndependentChallengerCommandReceipt[] = [];
  if (input.claims.length > MAX_HOST_VERIFIED_CHECKS) {
    return {
      verified,
      mismatch: null,
      unverifiable: `too-many-claimed-checks:${input.claims.length}`,
    };
  }
  for (const claim of input.claims) {
    const command = claim.command.trim();
    if (!command) {
      return { verified, mismatch: null, unverifiable: "empty-claimed-check" };
    }
    if (MUTATING_COMMAND_RE.test(command)) {
      return {
        verified,
        mismatch: null,
        unverifiable: `refused-mutating-check:${command}`,
      };
    }
    const outcome = await input.runner(command, input.workspaceRoot);
    if (outcome.exitCode === null) {
      return {
        verified,
        mismatch: null,
        unverifiable: `check-not-executable:${command}${outcome.detail ? ` (${outcome.detail})` : ""}`,
      };
    }
    if (outcome.exitCode !== claim.exitCode) {
      return {
        verified,
        mismatch: `claimed exit ${claim.exitCode}, the Host observed ${outcome.exitCode}: ${command}`,
        unverifiable: null,
      };
    }
    verified.push({ command, exitCode: outcome.exitCode });
  }
  return { verified, mismatch: null, unverifiable: null };
}
