/**
 * T-723 §3 / SAIHANDOFF-14: explicit workspace source scope.
 *
 * A source fingerprint may exclude a path only for a NAMED policy reason. The
 * categories below are the whole policy:
 *
 * A. generated SAIPEN evidence: `.saipen/evidence`, recovery, archive, kitchen,
 *    saitranslate and scratch;
 * B. operational runtime state: `.saipen/cache`, locks, gc and the state files
 *    STATE/BOARD/GC_STATE/MANIFEST/IDENTITY;
 * C. historical logs: `.saipen/LOG.md` and `.saipen/logs`;
 * D. generated build output: the project's own `.gitignore`, with or without Git.
 *    The no-Git fallback adds unambiguous toolchain directory names.
 *
 * Categories E (product source), F (acceptance and verification definitions)
 * and G (project configuration) are INCLUDED. In particular a tracked file
 * under `build/`, `vendor/`, `audit/`, `work/`, `release/` or `target/` is
 * maintained source, not "generated" because of its directory name. SAIPEN
 * acceptance material under `.saipen/intake` stays inside the fingerprint, so
 * a changed requirement cannot become invisible; SAIPEN state, authority and
 * trusted receipts also keep their separate canonical verification.
 */

/**
 * Bumped whenever the inclusion policy changes. The value seeds every content
 * hash, so a receipt computed under an older policy can never certify a tree
 * fingerprinted under a newer one.
 */
export const WORKSPACE_SOURCE_SCOPE_VERSION = "tracked-source-v2";

/**
 * The no-Git fallback's own policy version: it started honouring `.gitignore`
 * (T32), which changes nothing for a Git workspace, so only its receipts expire.
 */
export const WORKSPACE_NO_GIT_SOURCE_SCOPE_VERSION = "tracked-source-v2+ignore-files-v1";

/** Source roots for the desktop build-metadata producer. */
export const WORKSPACE_SOURCE_ROOTS = [
  "packages",
  "apps",
  "scripts",
  "tools",
  "install",
  "src",
  "spec",
  "specs",
  "config",
  "patches",
  "package.json",
  "pnpm-lock.yaml",
  "architecture-policy.yaml",
  "REBUILD.cmd",
] as const;

const SAIPEN_GENERATED_SUBTREES: ReadonlySet<string> = new Set([
  "archive",
  "cache",
  "evidence",
  "gc",
  "kitchen",
  "locks",
  "logs",
  "recovery",
  "saitranslate",
  "scratch",
]);

const SAIPEN_STATE_ROOT_FILES: ReadonlySet<string> = new Set([
  "board.md",
  "gc_state.json",
  "identity.md",
  "log.md",
  "manifest.json",
  "state.md",
]);

export function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function saipenRemainder(path: string): string | null {
  const normalized = toPosix(path);
  if (!normalized.toLowerCase().startsWith(".saipen/")) return null;
  return normalized.slice(".saipen/".length);
}

/** True when a Git-listed path belongs to an explicitly excluded category. */
export function isExcludedTrackedSourcePath(name: string): boolean {
  const remainder = saipenRemainder(name);
  if (remainder === null) return false;
  const lower = remainder.toLowerCase();
  if (SAIPEN_STATE_ROOT_FILES.has(lower)) return true;
  return SAIPEN_GENERATED_SUBTREES.has(lower.split("/")[0] ?? "");
}

/**
 * Directories the repository-discovery walk does not need to enter. This list
 * is deliberately narrower than the old exclusion set: a nested repository can
 * live under `build/`, `vendor/`, `audit/` or `work/`, and skipping those names
 * silently dropped its source. Dependency trees and output caches are safe to
 * skip because a repository inside them is not product source.
 */
export const REPOSITORY_DISCOVERY_EXCLUDED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".cache",
  ".git",
  ".next",
  ".parcel-cache",
  ".saipen",
  ".turbo",
  ".venv",
  ".zaicode",
  "__pycache__",
  "coverage",
  "dist",
  "dist-next",
  "node_modules",
  "out",
]);

/**
 * A workspace without Git may carry no `.gitignore` at all, so the fallback also
 * classifies unambiguous toolchain output by name. Generic names such as `build`, `vendor`,
 * `audit`, `work`, `release` and `target` are NOT excluded: without Git there
 * is no way to tell maintained source in them from output, and dropping source
 * is the worse error.
 */
const FALLBACK_GENERATED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".cache",
  ".git",
  ".next",
  ".parcel-cache",
  ".turbo",
  ".venv",
  ".zaicode",
  "__pycache__",
  "coverage",
  "dist",
  "dist-next",
  "node_modules",
  "out",
]);

/** Fallback-walk decision for a directory path relative to the workspace root. */
export function isExcludedFallbackDirectory(relativePath: string): boolean {
  const segments = toPosix(relativePath).split("/");
  const name = (segments[segments.length - 1] ?? "").toLowerCase();
  if (FALLBACK_GENERATED_DIRECTORY_NAMES.has(name)) return true;
  return isExcludedTrackedSourcePath(relativePath);
}
