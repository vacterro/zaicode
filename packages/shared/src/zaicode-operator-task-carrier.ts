/**
 * T-749 / MODE2-38: the Host-owned operator task carrier.
 *
 * A mid-turn operator message reaches the model only through a provider-facing
 * system-reminder presentation, never as the authoritative original bytes. The
 * model must not reconstruct the task from that presentation (the 2026-12-06
 * incident burned six minutes brute-forcing digest variants). Instead the Host
 * writes the exact normalized bytes once, at a deterministic per-message path,
 * and names that path as the supported registration route:
 *
 *   saipen start --file "<project>/.saipen/cache/operator-task/<message>/operator-task.txt"
 *
 * The file is Host-written and the SAIPEN engine re-digests it at consumption,
 * so it is transport, never authority: a model that writes its own file still
 * has no sealed operator origin.
 */

/** Directory (relative to the project root) holding per-message carriers. */
export const OPERATOR_TASK_CARRIER_DIR = ".saipen/cache/operator-task";
export const OPERATOR_TASK_CARRIER_FILE = "operator-task.txt";

/**
 * The exact normalization SAIPEN applies before digesting an operator task:
 * CRLF/CR to LF, then outer whitespace removal. A digest computed any other way
 * cannot match the engine's `ingress_digest`.
 */
export function normalizeOperatorTaskText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/** One path segment, safe on every platform and reversible enough to log. */
export function safeOperatorTaskMessageId(messageId: string): string {
  const cleaned = String(messageId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return cleaned || "unknown";
}

/** Relative POSIX path of one message's carrier (project-root relative). */
export function operatorTaskCarrierRelativePath(messageId: string): string {
  return [
    ...OPERATOR_TASK_CARRIER_DIR.split("/"),
    safeOperatorTaskMessageId(messageId),
    OPERATOR_TASK_CARRIER_FILE,
  ].join("/");
}

/**
 * The route a session can actually run, or null when the path cannot be
 * carried literally by the four measured shells (PowerShell 5/7 and cmd treat
 * `%VAR%`/trailing backslash specially; Git Bash expands `$`/backticks; a
 * double quote breaks the quoted form itself).
 */
export function operatorTaskStartRoute(filePath: string): string | null {
  const path = String(filePath ?? "").trim();
  if (!path) return null;
  if (/["\u0000-\u001f]/.test(path)) return null;
  if (/[`$%]/.test(path)) return null;
  if (path.endsWith("\\")) return null;
  return `saipen start --file "${path}"`;
}

/**
 * A runtime-generated goal continuation, not an operator submission.
 * Sealing one as `operator_origin` is the authority defect this ticket fixes:
 * the 2026-12-06 incident's declared digest 76ab5a3f was this wrapper's bytes.
 */
export function isRuntimeGeneratedGoalContinuationText(text: string): boolean {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return false;
  if (trimmed.includes("<untrusted_objective>")) return true;
  return trimmed.includes("Continue working toward the active session goal.");
}
