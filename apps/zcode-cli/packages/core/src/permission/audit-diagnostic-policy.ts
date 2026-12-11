// ============================================================
// A3 audit diagnostic policy - which Bash commands a wave may run
// ============================================================
//
// The audit agent is read-only and therefore runs in plan mode. Plan mode allows
// only tools the runtime can prove are read-only, so every verification command
// an audit needs (`pnpm typecheck`, `node --test`, `cargo test`, ...) was denied
// with `mode.plan.nonReadOnly` -- while the wave contract itself says "you may
// run tests or commands to gather evidence". The observable result (a real
// packaged audit, 2026-11-30) was an auditor that reported "Bash is blocked
// entirely in plan mode, so I ran no tests and no build this session": the
// report could not carry the evidence the validator and the Director need, and
// the campaign's verification was worth nothing.
//
// This policy is the missing middle: the audit keeps its read-only role, but a
// small, explicit set of verification commands is authorized. It is a deny-by-
// default allowlist -- a command that does not match a named shape is refused,
// not guessed at -- and it deliberately covers only commands that RUN the
// project's own checks. Anything that writes, installs, deletes or executes
// arbitrary code (`rm`, `git reset`, `pnpm add`, `node -e`, redirects, command
// substitution) stays refused, so the read-only role is still enforced by the
// runtime and not by the prompt alone.

/** Rule id reported when an audit wave runs an authorized verification command. */
export const AUDIT_DIAGNOSTIC_RULE_ID = "mode.plan.auditDiagnostic";

/** Rule id reported when an audit wave tries anything outside that allowlist. */
export const AUDIT_DIAGNOSTIC_REFUSED_RULE_ID = "mode.plan.auditDiagnosticRefused";

/**
 * One command segment shape the audit may run.
 *
 * Matched against a single shell segment after `&&`, `||`, `;` and `|` are
 * split, so `pnpm typecheck && rm -rf src` is judged as two commands and the
 * second one is refused. Anchored at the start; trailing arguments are the
 * command's own.
 */
interface AuditDiagnosticShape {
  /** Human name used in the refusal reason, never parsed. */
  readonly label: string;
  readonly pattern: RegExp;
}

/**
 * Package-manager and compiler verification entry points.
 *
 * `pnpm <script>` is matched only for the script names the repository declares
 * as checks (test / typecheck / lint / build / verify and their variants).
 * `pnpm add|install|remove|update|run postinstall` are NOT here on purpose: an
 * audit may verify the tree, never change its dependency graph.
 */
const PACKAGE_MANAGER_SCRIPTS =
  "(?:test|tests|typecheck|lint|build|check|verify)(?:[:\\w.-]*)?(?:\\s.*)?";

const ALLOWED: readonly AuditDiagnosticShape[] = [
  // A directory change only moves the shell inside the command line; it names
  // no target of its own and is always followed by one of the checks below.
  { label: "cd <path>", pattern: /^cd\s+\S+(?:\s.*)?$/u },
  // Test runners that the canonical commands in this repo actually use.
  { label: "node --test", pattern: /^node\s+(?:--import\s+\S+\s+)?--test(?:[=\s].*)?$/u },
  { label: "pnpm test/typecheck/lint/build", pattern: new RegExp(`^pnpm\\s+${PACKAGE_MANAGER_SCRIPTS}$`, "u") },
  {
    label: "pnpm --filter ... test/typecheck/build",
    pattern: new RegExp(
      `^pnpm\\s+--filter\\s+\\S+\\s+(?:exec\\s+node\\s+(?:--import\\s+\\S+\\s+)?--test(?:[=\\s].*)?|${PACKAGE_MANAGER_SCRIPTS})$`,
      "u",
    ),
  },
  {
    label: "pnpm --dir ... test/build",
    pattern: new RegExp(`^pnpm\\s+--dir\\s+\\S+\\s+${PACKAGE_MANAGER_SCRIPTS}$`, "u"),
  },
  { label: "npm test/run <check>", pattern: new RegExp(`^npm\\s+(?:test|run\\s+${PACKAGE_MANAGER_SCRIPTS})(?:\\s.*)?$`, "u") },
  { label: "yarn test/build", pattern: new RegExp(`^yarn\\s+${PACKAGE_MANAGER_SCRIPTS}$`, "u") },
  { label: "tsc --noEmit", pattern: /^npx\s+tsc\s+--noEmit(?:\s.*)?$/u },
  { label: "tsc --noEmit", pattern: /^tsc\s+--noEmit(?:\s.*)?$/u },
  // Non-JS ecosystems: the same verification intent, explicit per toolchain.
  { label: "cargo verify", pattern: /^cargo\s+(?:test|build|check|clippy|nextest|fmt\s+--check)(?:\s.*)?$/u },
  { label: "go test/build/vet", pattern: /^go\s+(?:test|build|vet)(?:\s.*)?$/u },
  { label: "pytest", pattern: /^pytest(?:\s.*)?$/u },
  { label: "python -m pytest/unittest", pattern: /^(?:python3?|py)\s+-m\s+(?:pytest|unittest)(?:\s.*)?$/u },
  { label: "dotnet test/build", pattern: /^dotnet\s+(?:test|build)(?:\s.*)?$/u },
  { label: "maven verify", pattern: /^mvn\s+(?:.*\s)?(?:test|verify)(?:\s.*)?$/u },
  { label: "gradle test/check", pattern: /^(?:gradle|\.\/gradlew)\s+(?:test|check)(?:\s.*)?$/u },
  { label: "make test/check", pattern: /^make\s+(?:test|check|verify)(?:\s.*)?$/u },
  { label: "just test/check", pattern: /^just\s+(?:test|check|verify)(?:\s.*)?$/u },
];

/**
 * Characters that let one segment run a different command or write a file.
 *
 * The parser below splits on the four ordinary control operators and nothing
 * else. Redirection (`>`/`<`), command substitution (`$(...)`, backticks) and
 * variable expansion of a command (`$CMD`) can each escape that reading, so any
 * segment containing one is refused outright: the allowlist is what makes this
 * policy safe, and an escape hatch would bypass it.
 */
const UNSAFE_SEGMENT_TOKENS = /[<>`]|\$\(/u;

/**
 * Flags and subcommands that mutate tracked source, snapshots, or git state
 * even when passed to an otherwise read-only verification runner (SAIHANDOFF §12).
 */
const MUTATING_DIAGNOSTIC_FLAGS =
  /(?:^|\s)(?:--write|--fix|--fix-dry-run=false|--update|--updateSnapshot|--update-snapshots|--in-place|--auto-fix|--apply|-w|-u|-i)(?=\s|$|=)|(?:^|\s)git\s+(?:commit|push|reset|checkout|clean|rebase|merge|cherry-pick|apply|am|stash\s+(?:drop|pop|clear|apply))(?=\s|$)/iu;

/** Split a command line into the segments a shell would execute in order. */
function segments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|]/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * True when this exact command line is an audit wave's authorized verification
 * run. Every segment must match: one refused segment refuses the whole line,
 * because a shell would still execute the allowed prefix and then the refused
 * one -- the audit must not be able to smuggle a write behind a passing test.
 */
export function isZaicodAuditDiagnosticCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (UNSAFE_SEGMENT_TOKENS.test(trimmed)) return false;
  if (MUTATING_DIAGNOSTIC_FLAGS.test(trimmed)) return false;
  const parts = segments(trimmed);
  if (parts.length === 0) return false;
  return parts.every((part) => ALLOWED.some((shape) => shape.pattern.test(part)));
}

/** The stable reason an audit turn sees when it asks for more than the policy allows. */
export const AUDIT_DIAGNOSTIC_REFUSAL_REASON =
  "An audit wave may run only authorized verification commands (tests, typecheck, lint, build and their " +
  "package-manager/compiler forms). This command could change the tree or run arbitrary code, so the " +
  "runtime refused it. Report the limitation in the audit artifact instead of working around it.";
