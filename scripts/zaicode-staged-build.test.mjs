import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyStagedBytes,
  classifyStagedOutcome,
  hasPublishableArtifacts,
  rejectStagedBuild,
  stagedBuildCompletionProblem,
  stagedGenerationFresh,
  verifyBootReceipt,
  writeStagedBuildCompletion,
} from "./zaicode-staged-build.mjs";
import { shouldRetryElectronBuilderFailure } from "../packages/desktop/scripts/bundle.mjs";

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t591-"));
  const resources = join(root, "win-unpacked", "resources");
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, "app.asar"), "asar-bytes");
  writeFileSync(
    join(resources, "build-meta.json"),
    JSON.stringify({
      sourceRevision: "rev-t591",
      sourceFingerprint: "fp-t591",
      buildTime: "2026-11-21T00:00:00Z",
      runtimePackageIdentity: "id-t591",
    }),
  );
  writeFileSync(join(root, "win-unpacked", "ZAICODE.exe"), "exe-bytes");
  return root;
}

function receipt(root, overrides = {}) {
  const value = {
    schema: "zaicode-boot-receipt/2",
    ok: true,
    bootAction: "passed",
    appAsarSha256: "a".repeat(64),
    appAsarBytes: 10,
    executableSha256: "c".repeat(64),
    buildMeta: {
      sourceRevision: "rev-t591",
      sourceFingerprint: "fp-t591",
      buildTime: "2026-11-21T00:00:00Z",
      runtimePackageIdentity: "id-t591",
    },
    ...overrides,
  };
  writeFileSync(join(root, "boot-receipt.json"), JSON.stringify(value));
  return value;
}

test("freshness accepts bytes written by this generation and rejects stale or missing ones", () => {
  const root = workspace();
  const started = Date.now();
  assert.equal(stagedGenerationFresh(root, started - 10_000).ok, true);
  assert.equal(stagedGenerationFresh(root, started + 60_000).ok, false, "old bytes are stale");
  const asar = join(root, "win-unpacked", "resources", "app.asar");
  const old = new Date(started - 120_000);
  utimesSync(asar, old, old);
  const stale = stagedGenerationFresh(root, started);
  assert.equal(stale.ok, false);
  assert.equal(stale.stale.includes(asar), true);
  rmSync(join(root, "win-unpacked", "resources", "build-meta.json"));
  assert.equal(stagedGenerationFresh(root, started - 10_000).ok, false, "missing build-meta is not fresh");
  rmSync(root, { recursive: true, force: true });
});

test("the v2 receipt must attest schema, boot action, digests, size and generation", () => {
  const root = workspace();
  receipt(root);
  const expected = {
    appAsarSha256: "a".repeat(64),
    appAsarBytes: 10,
    executableSha256: "c".repeat(64),
  };
  assert.equal(verifyBootReceipt(root, expected).ok, true);

  for (const [name, override, problem] of [
    ["wrong digest", { appAsarSha256: "b".repeat(64) }, "app-asar-digest"],
    ["wrong size", { appAsarBytes: 11 }, "app-asar-bytes"],
    ["exe changed after the gate", { executableSha256: "d".repeat(64) }, "executable-digest"],
    ["receipt without an exe digest", { executableSha256: undefined }, "executable-digest"],
    ["legacy schema", { schema: "zaicode-boot-receipt/1" }, "receipt-schema"],
    ["ok false", { ok: false }, "receipt-not-ok"],
    ["boot skipped", { bootAction: "skipped" }, "boot-not-passed"],
    ["no generation", { buildMeta: null }, "build-meta-missing"],
    [
      "older generation",
      {
        buildMeta: {
          sourceRevision: "rev-t591",
          sourceFingerprint: "fp-other",
          buildTime: "2026-11-21T00:00:00Z",
          runtimePackageIdentity: "id-t591",
        },
      },
      "build-generation-sourceFingerprint",
    ],
  ]) {
    receipt(root, override);
    const changed = verifyBootReceipt(root, expected);
    assert.equal(changed.ok, false, name);
    assert.equal(changed.problems.includes(problem), true, `${name}: ${changed.problems.join(",")}`);
  }
  receipt(root, {});
  const { executableSha256: _omitted, ...asarOnly } = expected;
  assert.equal(
    verifyBootReceipt(root, asarOnly).ok,
    false,
    "an expected set without the exe digest can never authorize a swap",
  );
  writeFileSync(join(root, "boot-receipt.json"), "not json");
  assert.equal(verifyBootReceipt(root, expected).ok, false);
  rmSync(root, { recursive: true, force: true });
});

test("stale bytes classify as BUILD_UNKNOWN/BUILD_INCOMPLETE, never as verified", () => {
  assert.equal(classifyStagedBytes({ packaged: true, fresh: true }), null);
  assert.equal(classifyStagedBytes({ packaged: true, fresh: false }).status, "BUILD_UNKNOWN");
  assert.equal(classifyStagedBytes({ packaged: false, fresh: false }).status, "BUILD_INCOMPLETE");
  assert.equal(classifyStagedBytes({ packaged: false, fresh: false }).exitCode, 1);
});

test("only boot-passed current bytes may be swap-ready; only installer+blockmap is publishable", () => {
  const base = { isWin: true, packaged: true, gateAction: "passed", receiptOk: true, publishableArtifacts: true };
  assert.deepEqual(classifyStagedOutcome(base), { status: "PUBLISHABLE_PACKAGE", exitCode: 0 });
  assert.deepEqual(classifyStagedOutcome({ ...base, packaged: false }), {
    status: "VERIFIED_UNPACKED_ONLY",
    exitCode: 3,
  });
  assert.deepEqual(classifyStagedOutcome({ ...base, publishableArtifacts: false }), {
    status: "VERIFIED_UNPACKED_ONLY",
    exitCode: 3,
  });
  assert.deepEqual(classifyStagedOutcome({ ...base, gateAction: "skipped" }), {
    status: "BOOT_FAILED",
    exitCode: 1,
  });
  assert.deepEqual(classifyStagedOutcome({ ...base, receiptOk: false }), {
    status: "BOOT_FAILED",
    exitCode: 1,
  });
  assert.deepEqual(classifyStagedOutcome({ ...base, isWin: false, packaged: false }), {
    status: "UNSUPPORTED_NON_WINDOWS_FAILURE",
    exitCode: 1,
  });
});

test("publishable artifacts require both the installer and its blockmap", () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t591-artifacts-"));
  assert.equal(hasPublishableArtifacts(root), false);
  writeFileSync(join(root, "ZAICODE-0.0.3-win-x64.exe"), "installer");
  assert.equal(hasPublishableArtifacts(root), false, "installer without blockmap is not publishable");
  writeFileSync(join(root, "ZAICODE-0.0.3-win-x64.exe.blockmap"), "blockmap");
  assert.equal(hasPublishableArtifacts(root), true);
  rmSync(join(root, "ZAICODE-0.0.3-win-x64.exe"));
  rmSync(join(root, "ZAICODE-0.0.3-win-x64.exe.blockmap"));
  writeFileSync(join(root, "ZAICODE-0.0.3-win-x64.exe.__uninstaller.exe"), "uninstaller");
  writeFileSync(join(root, "ZAICODE-0.0.3-win-x64.exe.__uninstaller.exe.blockmap"), "uninstaller");
  assert.equal(hasPublishableArtifacts(root), false, "the uninstaller is not an installer artifact");
  rmSync(root, { recursive: true, force: true });
});

test("a rejected build archives its receipt and writes the launcher veto", async () => {
  const root = workspace();
  receipt(root);
  const result = rejectStagedBuild(root, "artifact gate rejected the build", () => new Date("2026-11-21T12:00:00Z"));
  assert.equal(result.receiptArchived, true);
  assert.equal(result.markerWritten, true);
  assert.equal(existsSync(join(root, "boot-receipt.json")), false);
  assert.equal(existsSync(join(root, "boot-receipt.invalid-20261121120000.json")), true);
  const veto = JSON.parse(readFileSync(join(root, "boot-failed.json"), "utf8"));
  assert.equal(veto.staged, true);
  assert.match(veto.reason, /artifact gate/);
  rmSync(root, { recursive: true, force: true });
});

test("T-660: a started generation is finished only with a matching completion marker", () => {
  const root = workspace();
  const startedMs = Date.parse("2026-11-21T10:00:00Z");
  assert.equal(stagedBuildCompletionProblem(root), null, "legacy staging without a start marker");
  writeFileSync(
    join(root, "build-started.json"),
    JSON.stringify({ schema: "zaicode-build-start/1", startedAt: new Date(startedMs).toISOString(), pid: 1 }),
  );
  assert.equal(stagedBuildCompletionProblem(root), "completion-marker-missing");

  writeStagedBuildCompletion(root, startedMs, "VERIFIED_UNPACKED_ONLY", () => new Date("2026-11-21T10:10:00Z"));
  assert.equal(stagedBuildCompletionProblem(root), null);
  const marker = JSON.parse(readFileSync(join(root, "build-complete.json"), "utf8"));
  assert.equal(marker.schema, "zaicode-build-complete/1");
  assert.equal(marker.outcome, "VERIFIED_UNPACKED_ONLY");
  assert.equal(marker.startedAt, new Date(startedMs).toISOString());

  // A new build run rewrites the start marker; the old completion no longer matches.
  writeFileSync(
    join(root, "build-started.json"),
    JSON.stringify({ schema: "zaicode-build-start/1", startedAt: "2026-11-21T11:00:00Z", pid: 2 }),
  );
  assert.equal(stagedBuildCompletionProblem(root), "completion-generation-mismatch");

  writeFileSync(join(root, "build-complete.json"), JSON.stringify({ schema: "other" }));
  assert.equal(stagedBuildCompletionProblem(root), "completion-schema");
  rmSync(root, { recursive: true, force: true });
});

test("T-832: bundle retry stops immediately on non-transient Windows symlink privilege errors", () => {
  const symlinkFailure = [
    "downloading url=https://registry.npmmirror.com/-/binary/electron-builder-binaries/winCodeSign-2.6.0/winCodeSign-2.6.0.7z",
    "ERROR: Cannot create symbolic link : A required privilege is not held by the client. : C:\\Users\\user\\AppData\\Local\\electron-builder\\Cache\\winCodeSign\\123\\darwin\\10.12\\lib\\libcrypto.dylib",
    "ERR_ELECTRON_BUILDER_CANNOT_EXECUTE",
  ].join("\n");
  assert.equal(shouldRetryElectronBuilderFailure(symlinkFailure), false);

  const networkFlake = [
    "downloading url=https://registry.npmmirror.com/-/binary/electron-builder-binaries/nsis-resources-3.4.1/nsis-resources-3.4.1.7z",
    "read: connection reset by peer",
  ].join("\n");
  assert.equal(shouldRetryElectronBuilderFailure(networkFlake), true);
});
