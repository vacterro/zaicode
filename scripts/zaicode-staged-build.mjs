import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * T-591 staged-build contract shared by bundle-zaicode.mjs and its tests.
 *
 * The known electron-builder failure (winCodeSign symlink extraction) can leave
 * a complete win-unpacked without an installer. That is only usable when the
 * bytes belong to THIS build generation and the boot gate actually PASSED.
 * Size/mtime receipts and inherited staging are not evidence.
 */

export const BOOT_RECEIPT_SCHEMA = "zaicode-boot-receipt/2";
export const STAGED_RECEIPT_FILE = "boot-receipt.json";
export const STAGED_BUILD_START_FILE = "build-started.json";
export const STAGED_BUILD_COMPLETE_FILE = "build-complete.json";
export const STAGED_BUILD_COMPLETION_SCHEMA = "zaicode-build-complete/1";

/** True only when app.asar and build-meta were written by this build run. */
export function stagedGenerationFresh(distRoot, startedMs, toleranceMs = 5_000) {
  const builtRoot = resolve(distRoot, "win-unpacked");
  const stale = [];
  for (const file of [
    resolve(builtRoot, "resources", "app.asar"),
    resolve(builtRoot, "resources", "build-meta.json"),
  ]) {
    try {
      if (statSync(file).mtimeMs < startedMs - toleranceMs) stale.push(file);
    } catch {
      stale.push(file);
    }
  }
  return { ok: stale.length === 0, stale };
}

/**
 * Validate the v2 receipt against the final staged bytes. The caller supplies
 * the digests it computed itself; this function never trusts the receipt's own
 * hashes as proof of the bytes. The launcher re-hashes both app.asar and
 * ZAICODE.exe before swapping, so a receipt that covers only the asar can
 * report a build as swap-ready that the launcher then refuses (T-655).
 */
export function verifyBootReceipt(distRoot, expected) {
  const problems = [];
  let receipt = null;
  try {
    receipt = JSON.parse(readFileSync(resolve(distRoot, STAGED_RECEIPT_FILE), "utf8"));
  } catch {
    return { ok: false, receipt: null, problems: ["receipt-missing-or-unreadable"] };
  }
  if (receipt?.schema !== BOOT_RECEIPT_SCHEMA) problems.push("receipt-schema");
  if (receipt?.ok !== true) problems.push("receipt-not-ok");
  if (receipt?.bootAction !== "passed") problems.push("boot-not-passed");
  if (receipt?.appAsarSha256 !== expected.appAsarSha256) problems.push("app-asar-digest");
  if (receipt?.appAsarBytes !== expected.appAsarBytes) problems.push("app-asar-bytes");
  if (!expected.executableSha256 || receipt?.executableSha256 !== expected.executableSha256) {
    problems.push("executable-digest");
  }
  if (!receipt?.buildMeta || typeof receipt.buildMeta !== "object") {
    problems.push("build-meta-missing");
    return { ok: false, receipt, problems };
  }
  // The receipt must describe THIS staged generation, not a sibling build whose
  // app.asar happened to be swapped under it.
  let meta = null;
  try {
    meta = JSON.parse(
      readFileSync(resolve(distRoot, "win-unpacked", "resources", "build-meta.json"), "utf8"),
    );
  } catch {
    meta = null;
  }
  if (!meta) {
    problems.push("staged-build-meta-missing");
  } else {
    for (const key of ["sourceRevision", "sourceFingerprint", "buildTime", "runtimePackageIdentity"]) {
      if (receipt.buildMeta[key] !== meta[key]) problems.push(`build-generation-${key}`);
    }
  }
  return { ok: problems.length === 0, receipt, problems };
}

/**
 * PACKAGING_ONLY_FAILURE may still yield a swap-ready unpacked build.
 * Anything that cannot prove freshness is BUILD_INCOMPLETE/BUILD_UNKNOWN.
 */
export function classifyStagedBytes({ packaged, fresh }) {
  if (fresh) return null;
  return {
    status: packaged ? "BUILD_UNKNOWN" : "BUILD_INCOMPLETE",
    exitCode: 1,
    detail: packaged
      ? "packaging reported success but the staged bytes are not from this generation"
      : "packaging failed before this generation's win-unpacked was complete",
  };
}

/** Exit/stage contract after freshness, boot and receipt checks. */
export function classifyStagedOutcome({
  isWin,
  packaged,
  gateAction,
  receiptOk,
  publishableArtifacts,
}) {
  if (!isWin) {
    // No receipt-based launcher swap exists off Windows; packaging decides.
    return packaged
      ? { status: "PUBLISHABLE_PACKAGE", exitCode: 0 }
      : { status: "UNSUPPORTED_NON_WINDOWS_FAILURE", exitCode: 1 };
  }
  if (gateAction !== "passed" || !receiptOk) {
    return { status: "BOOT_FAILED", exitCode: 1 };
  }
  if (!packaged) return { status: "VERIFIED_UNPACKED_ONLY", exitCode: 3 };
  if (!publishableArtifacts) return { status: "VERIFIED_UNPACKED_ONLY", exitCode: 3 };
  return { status: "PUBLISHABLE_PACKAGE", exitCode: 0 };
}

/**
 * Any post-boot rejection (artifact, privacy, missing exe, receipt mismatch,
 * stale bytes) must leave evidence AND a veto: a valid v2 receipt lying beside
 * a rejected build would otherwise let the launcher swap it.
 */
export function rejectStagedBuild(distRoot, reason, now = () => new Date()) {
  let receiptArchived = false;
  let markerWritten = false;
  const receipt = resolve(distRoot, STAGED_RECEIPT_FILE);
  if (existsSync(receipt)) {
    const stamp = now().toISOString().replace(/\D/g, "").slice(0, 14);
    try {
      renameSync(receipt, resolve(distRoot, `boot-receipt.invalid-${stamp}.json`));
      receiptArchived = true;
    } catch {
      receiptArchived = false;
    }
  }
  try {
    writeFileSync(
      resolve(distRoot, "boot-failed.json"),
      `${JSON.stringify({ staged: true, failedAt: now().toISOString(), reason }, null, 2)}
`,
    );
    markerWritten = true;
  } catch {
    markerWritten = false;
  }
  return { receiptArchived, markerWritten };
}

/** True when distRoot has an installer and its blockmap for this platform. */
export function hasPublishableArtifacts(distRoot) {
  let names;
  try {
    names = statSync(distRoot).isDirectory() ? readdirSync(distRoot) : [];
  } catch {
    return false;
  }
  return names.some(
    (name) =>
      /^ZAICODE-.*-win-x64.*\.exe$/i.test(name) &&
      !name.includes("__uninstaller") &&
      existsSync(resolve(distRoot, `${name}.blockmap`)),
  );
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * T-660: the post-gate completion marker.
 *
 * `build-started.json` is written before electron-builder and proves only that a
 * generation began. The boot receipt is published inside runBootGate, while the
 * artifact and privacy gates run AFTER it -- so a launcher start in that window
 * could swap a build those gates never accepted. This marker is written only
 * after every gate passed, and it carries the same `startedAt` as the start
 * marker so an in-flight or failed rebuild is distinguishable from a finished
 * one.
 */
export function writeStagedBuildCompletion(distRoot, startedAt, outcome, now = () => new Date()) {
  const completion = {
    schema: STAGED_BUILD_COMPLETION_SCHEMA,
    startedAt: new Date(startedAt).toISOString(),
    completedAt: now().toISOString(),
    outcome,
  };
  writeFileSync(
    resolve(distRoot, STAGED_BUILD_COMPLETE_FILE),
    `${JSON.stringify(completion, null, 2)}\n`,
  );
  return completion;
}

/**
 * Null when the staging may be considered finished, otherwise the exact reason
 * it may not. No start marker means a legacy staging (pre-T-660) that never had
 * this contract; the receipt rule still governs it.
 */
export function stagedBuildCompletionProblem(distRoot) {
  const started = readJsonFile(resolve(distRoot, STAGED_BUILD_START_FILE));
  if (!started) return null;
  if (typeof started.startedAt !== "string" || !started.startedAt) {
    return "completion-start-unreadable";
  }
  const complete = readJsonFile(resolve(distRoot, STAGED_BUILD_COMPLETE_FILE));
  if (!complete) return "completion-marker-missing";
  if (complete.schema !== STAGED_BUILD_COMPLETION_SCHEMA) return "completion-schema";
  if (complete.startedAt !== started.startedAt) return "completion-generation-mismatch";
  if (
    typeof complete.completedAt !== "string" ||
    Date.parse(complete.completedAt) < Date.parse(started.startedAt)
  ) {
    return "completion-before-start";
  }
  return null;
}
