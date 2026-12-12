import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Structured verification-command analysis (SAIHANDOFF MODE 2 §4).
 *
 * A regular expression answering "does this look like a test command" collapsed
 * facts that the quality gate must keep separate:
 *
 *   verification intent   what the model asked for
 *   oracle identity       the runner and the workspace artifacts it judges
 *   command settlement    whether an exit status was reported at all
 *   oracle result         the status attributable to that oracle
 *
 * `npm --version`, a `node -e` snippet with no assertions, a masked `|| true`
 * failure and a runner bound to nothing in the workspace all name a command, and
 * none of them certifies engineering behaviour.
 */

export type VerificationOracleKind = "test" | "typecheck" | "lint" | "build" | "none";

export interface VerificationCommandAnalysis {
  /** The command names a verification runner at all. */
  isVerification: boolean;
  oracleKind: VerificationOracleKind;
  /** The single segment whose exit status is the oracle's. */
  oracleCommand: string | null;
  /** Workspace artifacts the oracle was shown to judge. */
  oracleTargets: readonly string[];
  /** Non-null when the observed status cannot be attributed to the oracle. */
  maskedBy: string | null;
  /** Non-null when the command cannot prove anything about behaviour. */
  notProven: string | null;
  detail: string;
}

export interface ShellSegment {
  operator: string;
  text: string;
}

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".css",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".java",
  ".js",
  ".jsx",
  ".json",
  ".kt",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".vue",
  ".yaml",
  ".yml",
]);

/** Split a shell command line on unquoted control operators. */
export function splitShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current = "";
  let operator = "";
  let quote: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (quote) {
      current += character;
      if (character === "\\" && quote === '"') {
        current += command[index + 1] ?? "";
        index += 1;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      current += character;
      continue;
    }
    if (character === "\\") {
      current += character + (command[index + 1] ?? "");
      index += 1;
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === "&&" || pair === "||") {
      segments.push({ operator, text: current.trim() });
      current = "";
      operator = pair;
      index += 1;
      continue;
    }
    if (character === "|" || character === ";" || character === "\n") {
      segments.push({ operator, text: current.trim() });
      current = "";
      operator = character === "\n" ? ";" : character;
      continue;
    }
    current += character;
  }
  segments.push({ operator, text: current.trim() });
  return segments.filter((segment) => segment.text.length > 0);
}

/** A shell no-op: its success says nothing about the command before it. */
const NOOP_SEGMENT_RE = /^(?:true|:|\/bin\/true|exit\s+0|echo(?:\s.*)?)$/i;

/** `npm --version`, `node -v`, `--help`: a probe, never an oracle. */
const VERSION_PROBE_RE = /^(?:[\w.@/-]+\s+)*(?:--version|-v|-V|--help|-h|version|help)$/i;

const NODE_EVAL_RE = /(?:^|\s)node\s+(?:-e|--eval)\s+(?:'([^']*)'|"([^"]*)"|(\S+))/;
const NODE_EVAL_SIGNAL_RE =
  /\b(?:require|import|assert|expect|describe|it|test|readFileSync|readFile|createHash)\b|[a-zA-Z0-9_./-]+\.(?:js|mjs|cjs|ts|tsx|json|py)\b/;

interface RunnerRule {
  kind: VerificationOracleKind;
  re: RegExp;
  label: string;
  requires: readonly string[];
  packageScript?: boolean;
}

const RUNNER_RULES: readonly RunnerRule[] = [
  { kind: "test", re: /\bnode\s+(?:--import\s+\S+\s+|--loader\s+\S+\s+)*--test\b/, label: "node-test", requires: [] },
  { kind: "test", re: /\bnode\s+[\w./-]+\.(?:mjs|cjs|js|ts|tsx)\b/, label: "node-script", requires: [] },
  { kind: "test", re: /\bnode\s+(?:-e|--eval)\b/, label: "node-eval", requires: [] },
  { kind: "typecheck", re: /\b(?:tsc|vue-tsc|tsgo)\b/, label: "typecheck", requires: [] },
  {
    kind: "lint",
    re: /\b(?:eslint|oxlint|ruff|flake8|pylint|golangci-lint)\b/,
    label: "lint",
    requires: [],
  },
  {
    kind: "test",
    re: /\b(?:pytest|py\.test)\b|\bpython(?:3)?\s+-m\s+(?:pytest|unittest)\b/,
    label: "pytest",
    requires: ["pytest.ini", "pyproject.toml", "setup.cfg", "tox.ini"],
  },
  { kind: "test", re: /\bcargo\s+test\b/, label: "cargo-test", requires: ["Cargo.toml"] },
  { kind: "test", re: /\bgo\s+test\b/, label: "go-test", requires: ["go.mod"] },
  {
    kind: "test",
    re: /\bdotnet\s+test\b/,
    label: "dotnet-test",
    requires: ["*.csproj", "*.sln", "*.fsproj"],
  },
  { kind: "test", re: /\b(?:vitest|jest|mocha|ava|uvu)\b/, label: "js-test-runner", requires: [] },
  {
    kind: "build",
    re: /\bcargo\s+build\b|\bgo\s+build\b|\bdotnet\s+build\b|\bmake(?:\s|$)|\bcmake\s+--build\b/,
    label: "build",
    requires: [],
  },
  {
    kind: "test",
    re: /\b(?:npm|pnpm|yarn|bun)\b(?:\s+(?:-{0,2}[\w-]+(?:=\S+)?))*\s+(?:run\s+)?(?:test|tests|t)\b/,
    label: "package-test",
    requires: [],
    packageScript: true,
  },
  {
    kind: "typecheck",
    re: /\b(?:npm|pnpm|yarn|bun)\b(?:\s+(?:-{0,2}[\w-]+(?:=\S+)?))*\s+(?:run\s+)?(?:typecheck|type-check|check-types)\b/,
    label: "package-typecheck",
    requires: [],
    packageScript: true,
  },
  {
    kind: "lint",
    re: /\b(?:npm|pnpm|yarn|bun)\b(?:\s+(?:-{0,2}[\w-]+(?:=\S+)?))*\s+(?:run\s+)?lint\b/,
    label: "package-lint",
    requires: [],
    packageScript: true,
  },
  {
    kind: "build",
    re: /\b(?:npm|pnpm|yarn|bun)\b(?:\s+(?:-{0,2}[\w-]+(?:=\S+)?))*\s+(?:run\s+)?(?:build|bundle)\b/,
    label: "package-build",
    requires: [],
    packageScript: true,
  },
];

const TEST_PATH_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.py$/i;

function unquote(token: string): string {
  return token.replace(/^['"]|['"]$/g, "");
}

function hasSourceExtension(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && SOURCE_EXTENSIONS.has(lower.slice(dot));
}

function resolveWithin(root: string, candidate: string): string | undefined {
  const cleaned = unquote(candidate);
  if (!cleaned || cleaned.startsWith("-")) return undefined;
  const absolute = isAbsolute(cleaned) ? cleaned : resolve(root, cleaned);
  try {
    return statSync(absolute).isFile() ? absolute : undefined;
  } catch {
    return undefined;
  }
}

/** A manifest glob is satisfied when a matching file exists in the workspace root. */
function manifestSatisfied(root: string, pattern: string): boolean {
  if (!pattern.includes("*")) return existsSync(join(root, pattern));
  const suffix = pattern.slice(pattern.indexOf("*") + 1);
  try {
    return readdirSync(root).some((name) => name.endsWith(suffix));
  } catch {
    return false;
  }
}

function packageHasTestScript(root: string): boolean {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: unknown };
    const scripts = parsed?.scripts;
    if (!scripts || typeof scripts !== "object") return false;
    const test = (scripts as Record<string, unknown>).test;
    return typeof test === "string" && test.trim().length > 0;
  } catch {
    return false;
  }
}

function pathTokens(segment: string): string[] {
  return segment
    .split(/\s+/)
    .map(unquote)
    .filter((token) => token.length > 0 && !token.startsWith("-"));
}

function findVerificationRunner(segments: readonly ShellSegment[]) {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const text = segments[index]!.text;
    if (VERSION_PROBE_RE.test(text)) continue;
    const rule = RUNNER_RULES.find((candidate) => candidate.re.test(text));
    if (rule) return { oracleIndex: index, rule };
  }
  return { oracleIndex: -1, rule: undefined };
}

/** Admission checks syntax only. Artifact and exit checks still run after execution. */
export function mayProduceVerificationReceipt(command: string): boolean {
  return findVerificationRunner(splitShellSegments(command)).rule !== undefined;
}

/**
 * Analyze one shell command: which segment is the oracle, which workspace
 * artifacts it actually judges, and whether its status was observable.
 *
 * Pure and synchronous so the decision is testable without executing anything.
 */
export function analyzeVerificationCommand(
  command: string,
  workspaceRoot: string,
): VerificationCommandAnalysis {
  const root = workspaceRoot || process.cwd();
  const segments = splitShellSegments(command);
  if (segments.length === 0) {
    return {
      isVerification: false,
      oracleKind: "none",
      oracleCommand: null,
      oracleTargets: [],
      maskedBy: null,
      notProven: null,
      detail: "empty command",
    };
  }

  const { oracleIndex, rule } = findVerificationRunner(segments);
  if (!rule || oracleIndex < 0) {
    return {
      isVerification: false,
      oracleKind: "none",
      oracleCommand: null,
      oracleTargets: [],
      maskedBy: null,
      notProven: null,
      detail: "the command names no verification runner",
    };
  }

  const oracleCommand = segments[oracleIndex]!.text;
  const refuse = (notProven: string, detail: string, maskedBy: string | null = null) => ({
    isVerification: true,
    oracleKind: rule!.kind,
    oracleCommand,
    oracleTargets: [] as string[],
    maskedBy,
    notProven,
    detail,
  });

  // A trivial `node -e` snippet is not an oracle for unrelated behaviour.
  const evalMatch = NODE_EVAL_RE.exec(oracleCommand);
  if (evalMatch) {
    const script = evalMatch[1] ?? evalMatch[2] ?? evalMatch[3] ?? "";
    if (!NODE_EVAL_SIGNAL_RE.test(script)) {
      return refuse(
        "trivial-eval",
        "a node -e snippet without assertions or workspace modules proves no behaviour",
      );
    }
  }

  // Status attribution: anything after the oracle hides its own exit status.
  let maskedBy: string | null = null;
  for (let index = oracleIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.operator === "|") {
      maskedBy = "oracle-piped: the pipeline reports the sink's status";
      break;
    }
    if (segment.operator === "||") {
      maskedBy = NOOP_SEGMENT_RE.test(segment.text)
        ? "failure-suppressed: || with a no-op swallows the oracle failure"
        : "failure-masked: || substitutes another command's status";
      break;
    }
    maskedBy = "later-command-decides-exit: the shell reports the last segment's status";
    break;
  }

  const explicitTargets: string[] = [];
  const missingTargets: string[] = [];
  for (const token of pathTokens(oracleCommand)) {
    if (!TEST_PATH_RE.test(token) && !hasSourceExtension(token)) continue;
    if (!TEST_PATH_RE.test(token) && !/[/\\]/.test(token)) continue;
    const resolved = resolveWithin(root, token);
    if (resolved) explicitTargets.push(resolved);
    else missingTargets.push(token);
  }
  if (missingTargets.length > 0) {
    return refuse(
      `oracle-target-missing:${missingTargets[0]}`,
      `the oracle names ${missingTargets[0]}, which does not exist in the workspace`,
      maskedBy,
    );
  }

  const oracleTargets = [...explicitTargets];
  if (oracleTargets.length === 0) {
    if (rule.packageScript) {
      if (!packageHasTestScript(root)) {
        return refuse(
          "no-package-test-script",
          "the package manager command resolves to no test script in this workspace",
          maskedBy,
        );
      }
      oracleTargets.push(join(root, "package.json"));
    }
    if (rule.requires.length > 0) {
      const satisfied = rule.requires.find((pattern) => manifestSatisfied(root, pattern));
      if (!satisfied) {
        return refuse(
          `oracle-manifest-missing:${rule.requires.join("|")}`,
          `the ${rule.label} oracle has no project manifest to bind to`,
          maskedBy,
        );
      }
      oracleTargets.push(join(root, satisfied));
    }
  }

  if (oracleTargets.length === 0) {
    return refuse(
      "oracle-not-bound-to-workspace-artifact",
      "the oracle is not bound to any workspace artifact, so it certifies nothing here",
      maskedBy,
    );
  }

  return {
    isVerification: true,
    oracleKind: rule.kind,
    oracleCommand,
    oracleTargets,
    maskedBy,
    notProven: null,
    detail: `${rule.label} oracle over ${oracleTargets.length} workspace artifact(s)`,
  };
}
