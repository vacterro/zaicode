/**
 * D3 trust boundary: an executor's CLAIM is not evidence.
 *
 * `readWorkspaceVerificationReceipt` reads a JSON file that lives inside the
 * audited workspace. The executor that can change the sources can change that
 * file too, so on its own it proves only that someone wrote a file: it is
 * CLAIMED_EVIDENCE. This module lifts a claim into VERIFIED_* facts only by
 * resolving references against sources the executor cannot author:
 *
 * - a durable execution receipt written outside the workspace (kind, workspace,
 *   source generation, command and exit status all must match),
 * - an optional artifact hash for build receipts,
 * - the authoritative SAIPEN board for TICKET_TERMINAL.
 *
 * It is a resolver, not a second verification engine: it runs no tests and
 * measures no build. Absence of proof resolves to UNVERIFIED, never FAILED, and
 * never to a pass.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ZaicodeDirectorVerificationReceipt } from "@zcode/shared";
import {
  readSaipenMissionSnapshot,
  type ZaicodeSaipenMissionDeps,
} from "./zaicodeSaipenMissionCard.js";

/** How much a single fact is trusted. `UNVERIFIED` is not a failure. */
export type DirectorTrustLevel = "VERIFIED" | "UNVERIFIED" | "FAILED" | "NOT_APPLICABLE";

/** Ticket terminal is read from SAIPEN, never from the claim's boolean. */
export type DirectorTicketTerminalTrust = "VERIFIED" | "OPEN" | "UNAVAILABLE";

export const DIRECTOR_TRUSTED_RECEIPT_KINDS = [
  "TEST_EXECUTION",
  "BUILD",
  "PACKAGED_ACCEPTANCE",
] as const;

export type DirectorTrustedReceiptKind = (typeof DIRECTOR_TRUSTED_RECEIPT_KINDS)[number];

/** One receipt a trusted runner wrote about one concrete source generation. */
export interface DirectorTrustedReceipt {
  kind: DirectorTrustedReceiptKind;
  workspacePath: string;
  sourceIdentity: string;
  /** Current objective, requirements and handback as bound by the Host. */
  verificationCycleKey?: string;
  exitCode: number;
  command: string;
  startedAt: string;
  finishedAt: string;
  /** Optional artifact the build produced, relative to the receipts root. */
  artifactPath?: string | null;
  /** SHA-256 of that artifact, when the runner measured one. */
  artifactSha256?: string | null;
}

export interface DirectorCriteriaTrust {
  required: readonly string[];
  matched: readonly string[];
  unmatched: readonly string[];
  /** Verified entries that repeat an already-matched criterion. */
  duplicateVerified: readonly string[];
  /** Verified entries that match no required criterion; they never count. */
  unrelatedVerified: readonly string[];
  satisfied: DirectorTrustLevel;
}

export interface DirectorVerificationTrust {
  /** VERIFIED only when the claim describes the exact generation under review. */
  sourceIdentity: DirectorTrustLevel;
  tests: DirectorTrustLevel;
  build: DirectorTrustLevel;
  packagedAcceptance: DirectorTrustLevel;
  ticketTerminal: DirectorTicketTerminalTrust;
  criteria: DirectorCriteriaTrust;
  /** Exact human-readable reasons for every non-VERIFIED fact. */
  notes: readonly string[];
}

export interface DirectorTrustContext {
  workspacePath: string;
  sourceIdentity: string;
  verificationCycleKey?: string;
  /**
   * Directory holding durable receipts written by the Host runner. It must be
   * outside the audited workspace; an absent root resolves every ref to
   * UNVERIFIED rather than trusting the workspace file.
   */
  receiptsRoot?: string | null;
  /** Acceptance criteria the project requires evidence for. */
  requiredCriteria?: readonly string[];
  /** Authoritative ticket-terminal reader. Defaults to the SAIPEN board. */
  readTicketTerminal?: (
    workspacePath: string,
    ticketId: string,
  ) => Promise<DirectorTicketTerminalTrust>;
}

/** Stable identity for an acceptance criterion, so wording count is not identity. */
export function normalizeDirectorCriterion(criterion: string): string {
  return criterion
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Match verified criteria to required ones by identity, never by count.
 *
 * Two unrelated `verifiedCriteria` entries cannot satisfy two real acceptance
 * requirements, and repeating one entry twice never counts as two.
 */
export function evaluateDirectorCriteria(
  requiredCriteria: readonly string[],
  verifiedCriteria: readonly string[] | undefined,
): DirectorCriteriaTrust {
  const required: string[] = [];
  const requiredKeys = new Set<string>();
  for (const line of requiredCriteria) {
    const key = normalizeDirectorCriterion(line);
    if (!key || requiredKeys.has(key)) continue;
    requiredKeys.add(key);
    required.push(line);
  }

  const verifiedKeys: string[] = [];
  for (const entry of verifiedCriteria ?? []) {
    const key = normalizeDirectorCriterion(entry);
    if (key) verifiedKeys.push(key);
  }
  const verifiedSet = new Set(verifiedKeys);

  const matched = required.filter((line) => verifiedSet.has(normalizeDirectorCriterion(line)));
  const unmatched = required.filter((line) => !verifiedSet.has(normalizeDirectorCriterion(line)));

  const seen = new Set<string>();
  const duplicateVerified = new Set<string>();
  for (const key of verifiedKeys) {
    if (seen.has(key)) duplicateVerified.add(key);
    seen.add(key);
  }
  const unrelatedVerified = [...new Set(verifiedKeys.filter((key) => !requiredKeys.has(key)))];

  const satisfied: DirectorTrustLevel =
    required.length === 0
      ? "NOT_APPLICABLE"
      : unmatched.length === 0
        ? "VERIFIED"
        : "UNVERIFIED";

  return { required, matched, unmatched, duplicateVerified: [...duplicateVerified], unrelatedVerified, satisfied };
}

const RECEIPT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve a receipt reference to a file inside the trusted root.
 *
 * A ref is a bare name, so `..`, absolute paths and separators are refused
 * before touching the filesystem: a claim must not be able to point the reader
 * at an arbitrary file.
 */
export function resolveTrustedReceiptPath(receiptsRoot: string | null | undefined, ref: string): string | null {
  if (!receiptsRoot || !ref.trim()) return null;
  const name = ref.startsWith("receipt:") ? ref.slice("receipt:".length) : ref;
  if (!RECEIPT_REF_PATTERN.test(name)) return null;
  const root = resolve(receiptsRoot);
  const path = resolve(join(root, `${name}.json`));
  if (!path.startsWith(`${root}${sep}`)) return null;
  return existsSync(path) ? path : null;
}

function sha256OfFile(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Read one trusted receipt and prove it describes exactly what the claim says.
 * Any disagreement is a proven falsehood (`FAILED`); an unreadable ref is not.
 */
export function readTrustedDirectorReceipt(
  receiptsRoot: string | null | undefined,
  ref: string | null | undefined,
  expected: { kind: DirectorTrustedReceiptKind; workspacePath: string; sourceIdentity: string; verificationCycleKey?: string },
): { ok: true; receipt: DirectorTrustedReceipt } | { ok: false; level: "UNVERIFIED" | "FAILED"; note: string } {
  if (!ref || !ref.trim()) {
    return { ok: false, level: "UNVERIFIED", note: `no ${expected.kind} receipt reference recorded` };
  }
  const path = resolveTrustedReceiptPath(receiptsRoot, ref);
  if (!path) {
    return {
      ok: false,
      level: "UNVERIFIED",
      note: `${expected.kind} receipt '${ref}' is not resolvable in the trusted receipts root`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { ok: false, level: "FAILED", note: `${expected.kind} receipt '${ref}' is not readable JSON` };
  }
  if (!raw || typeof raw !== "object") {
    return { ok: false, level: "FAILED", note: `${expected.kind} receipt '${ref}' is not an object` };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== expected.kind) {
    return { ok: false, level: "FAILED", note: `${expected.kind} receipt '${ref}' has kind '${String(obj.kind)}'` };
  }
  if (typeof obj.workspacePath !== "string" || resolve(obj.workspacePath) !== resolve(expected.workspacePath)) {
    return { ok: false, level: "FAILED", note: `${expected.kind} receipt '${ref}' belongs to a different workspace` };
  }
  if (obj.sourceIdentity !== expected.sourceIdentity) {
    return {
      ok: false,
      level: "FAILED",
      note: `${expected.kind} receipt '${ref}' is bound to a different source generation`,
    };
  }
  if (expected.verificationCycleKey && obj.verificationCycleKey !== expected.verificationCycleKey) {
    return {
      ok: false,
      level: "UNVERIFIED",
      note: `${expected.kind} receipt '${ref}' has no binding to the current verification objective and handback`,
    };
  }
  if (typeof obj.exitCode !== "number" || !Number.isFinite(obj.exitCode)) {
    return { ok: false, level: "FAILED", note: `${expected.kind} receipt '${ref}' records no exit status` };
  }
  const receipt: DirectorTrustedReceipt = {
    kind: expected.kind,
    workspacePath: obj.workspacePath,
    sourceIdentity: obj.sourceIdentity,
    ...(typeof obj.verificationCycleKey === "string" ? { verificationCycleKey: obj.verificationCycleKey } : {}),
    exitCode: obj.exitCode,
    command: typeof obj.command === "string" ? obj.command : "",
    startedAt: typeof obj.startedAt === "string" ? obj.startedAt : "",
    finishedAt: typeof obj.finishedAt === "string" ? obj.finishedAt : "",
    artifactPath: typeof obj.artifactPath === "string" ? obj.artifactPath : null,
    artifactSha256: typeof obj.artifactSha256 === "string" ? obj.artifactSha256 : null,
  };
  if (receipt.exitCode !== 0) {
    return {
      ok: false,
      level: "FAILED",
      note: `${expected.kind} receipt '${ref}' exited ${receipt.exitCode}`,
    };
  }
  if (receipt.artifactSha256) {
    const artifact = receipt.artifactPath ? resolveTrustedReceiptPath(receiptsRoot, receipt.artifactPath) : null;
    if (!artifact) {
      return { ok: false, level: "UNVERIFIED", note: `${expected.kind} artifact is not resolvable` };
    }
    if (sha256OfFile(artifact) !== receipt.artifactSha256) {
      return { ok: false, level: "FAILED", note: `${expected.kind} artifact hash does not match the receipt` };
    }
  }
  return { ok: true, receipt };
}

function ticketTerminalFromBoard(boardText: string, ticketId: string): DirectorTicketTerminalTrust {
  const id = ticketId.trim();
  if (!/^[A-Za-z]+-\d+$/.test(id)) return "UNAVAILABLE";
  const section = (heading: string): string => {
    const start = boardText.indexOf(heading);
    if (start < 0) return "";
    const after = boardText.slice(start + heading.length);
    const next = /\r?\n## [A-Z]+/.exec(after);
    return next ? after.slice(0, next.index) : after;
  };
  const ticketLine = new RegExp(`^-\\s*\\[[ x/]\\]\\s*${id}\\b`, "m");
  const done = section("## DONE");
  if (ticketLine.test(done)) return "VERIFIED";
  for (const heading of ["## DOING", "## TODO"]) {
    if (ticketLine.test(section(heading))) return "OPEN";
  }
  return "UNAVAILABLE";
}

/**
 * Authoritative SAIPEN ticket-terminal reader (Handoff §2).
 *
 * Queries SAIPEN's own `saipen_engine.board.parse_board` & mission snapshot
 * rather than reconstructing SAIPEN lifecycle truth by regex-parsing `BOARD.md`
 * in ZAICODE. Fails closed (`UNAVAILABLE`) whenever SAIPEN reports board errors
 * or cannot verify a governed workspace (`STATE.md` present).
 */
export async function readSaipenTicketTerminal(
  workspacePath: string,
  ticketId: string,
  deps: ZaicodeSaipenMissionDeps = {},
): Promise<DirectorTicketTerminalTrust> {
  const id = ticketId.trim();
  if (!/^[A-Za-z]+-\d+$/.test(id)) return "UNAVAILABLE";

  const snapshot = await readSaipenMissionSnapshot(workspacePath, { ticketIds: [id] }, deps);
  if (snapshot.governed && snapshot.ok) {
    if ((snapshot.autonomy?.board_errors.length ?? 0) > 0) return "UNAVAILABLE";
    const section = snapshot.ticketStates[id];
    if (section === "DONE") return "VERIFIED";
    if (section === "DOING" || section === "TODO" || section === "BLOCKED") return "OPEN";
    return "UNAVAILABLE";
  }

  // Governed SAIPEN workspace (STATE.md exists) MUST fail closed when SAIPEN
  // cannot verify; never treat raw BOARD.md regex parsing as missing authority.
  if (existsSync(join(workspacePath, ".saipen", "STATE.md"))) {
    return "UNAVAILABLE";
  }

  // Compatibility-only fallback for standalone non-governed unit fixtures that
  // contain only a synthetic `.saipen/BOARD.md` and run on hosts without SAIPEN.
  try {
    const board = readFileSync(join(workspacePath, ".saipen", "BOARD.md"), "utf8");
    return ticketTerminalFromBoard(board, id);
  } catch {
    return "UNAVAILABLE";
  }
}

function claimLevel(
  claimedPassed: boolean | null | undefined,
  ref: string | null | undefined,
  context: DirectorTrustContext,
  kind: DirectorTrustedReceiptKind,
): { level: DirectorTrustLevel; note: string | null } {
  if (claimedPassed === false) {
    return { level: "FAILED", note: `the claim records ${kind} as failed` };
  }
  if (claimedPassed !== true) {
    return { level: "UNVERIFIED", note: `the claim records no ${kind} result` };
  }
  const resolved = readTrustedDirectorReceipt(context.receiptsRoot, ref, {
    kind,
    workspacePath: context.workspacePath,
    sourceIdentity: context.sourceIdentity,
    verificationCycleKey: context.verificationCycleKey,
  });
  if (!resolved.ok) return { level: resolved.level, note: resolved.note };
  return { level: "VERIFIED", note: null };
}

/**
 * Turn a claimed receipt into per-fact trust.
 *
 * The claim's own booleans are never promoted: `testsPassed: true` with no
 * resolvable execution receipt stays UNVERIFIED, and `ticketTerminal: true` is
 * ignored outright in favour of the authoritative board.
 */
export async function resolveDirectorVerificationTrust(
  claim: ZaicodeDirectorVerificationReceipt | null,
  context: DirectorTrustContext,
): Promise<DirectorVerificationTrust> {
  const notes: string[] = [];
  const readTicket = context.readTicketTerminal ?? readSaipenTicketTerminal;

  const claimMatchesSource = Boolean(claim && claim.sourceIdentity === context.sourceIdentity);
  if (!claim) {
    notes.push("no verification receipt was recorded for this source generation");
  } else if (!claimMatchesSource) {
    notes.push("the recorded verification receipt is bound to a different source generation");
  }

  const trustFor = (kind: DirectorTrustedReceiptKind, ref: string | null | undefined, claimed: boolean | null | undefined) =>
    claim && claimMatchesSource
      ? claimLevel(claimed, ref, context, kind)
      : { level: "UNVERIFIED" as DirectorTrustLevel, note: `no claim bound to ${context.sourceIdentity}` };

  const tests = trustFor("TEST_EXECUTION", claim?.testReceiptRef, claim?.testsPassed);
  if (tests.note) notes.push(tests.note);

  const build = trustFor("BUILD", claim?.buildReceiptRef, claim?.buildMatches);
  if (build.note) notes.push(build.note);

  const packagedAcceptance: { level: DirectorTrustLevel; note: string | null } = !claim?.packagedAcceptanceRequired
    ? { level: "NOT_APPLICABLE", note: null }
    : trustFor("PACKAGED_ACCEPTANCE", claim.packagedReceiptRef, claim.packagedAcceptancePassed);
  if (packagedAcceptance.note) notes.push(packagedAcceptance.note);

  let ticketTerminal: DirectorTicketTerminalTrust = "UNAVAILABLE";
  if (!claim?.ticketId) {
    notes.push("the claim names no ticket, so ticket terminal is not applicable");
  } else if (!claimMatchesSource) {
    notes.push("ticket terminal was not read: the claim is stale");
  } else {
    try {
      ticketTerminal = await readTicket(context.workspacePath, claim.ticketId);
    } catch {
      ticketTerminal = "UNAVAILABLE";
    }
    if (ticketTerminal !== "VERIFIED") {
      notes.push(`ticket ${claim.ticketId} is not terminal in the authoritative board (${ticketTerminal})`);
    }
  }

  const criteria = evaluateDirectorCriteria(
    context.requiredCriteria ?? [],
    claimMatchesSource ? claim?.verifiedCriteria : [],
  );
  for (const missing of criteria.unmatched) {
    notes.push(`acceptance criterion has no verified evidence: ${missing}`);
  }

  return {
    sourceIdentity: !claim ? "UNVERIFIED" : claimMatchesSource ? "VERIFIED" : "FAILED",
    tests: tests.level,
    build: build.level,
    packagedAcceptance: packagedAcceptance.level,
    ticketTerminal,
    criteria,
    notes,
  };
}
