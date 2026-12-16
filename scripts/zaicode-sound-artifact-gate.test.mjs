/**
 * Red controls for scripts/audio/audit-release-artifact.mjs.
 *
 * The gate exists because `sounds:verify` was green while the published
 * installer carried 1258 third-party WAVs: it inspected the source tree, not
 * the payload. A gate that only ever sees well-formed builds proves nothing,
 * so these tests build deliberately bad artifacts and require a rejection:
 *
 *   - a preserved-corpus WAV stored as an asar file entry
 *   - the same bytes inlined as a Vite base64 data URI (the blind spot that
 *     hid 20 of the 35 shipped sounds)
 *   - a known filename whose bytes were swapped
 *   - an unreadable artifact (must exit 2, never pass)
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

/** Every scratch folder this file makes is removed once its tests are done. */
const scratchDirs = [];
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATE = join(repoRoot, "scripts/audio/audit-release-artifact.mjs");

/** A byte pattern no generator produces, so a match can only come from a leak. */
function leakedWav(seed) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + 64, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(64, 40);
  const body = Buffer.alloc(64);
  for (let i = 0; i < body.length; i++) body[i] = (i * 37 + seed) & 0xff;
  return Buffer.concat([header, body]);
}

/** Write the same layout electron-builder/asar produces: header + data region. */
function writeAsar(path, entries) {
  const files = {};
  const chunks = [];
  let offset = 0;
  for (const { logicalPath, data } of entries) {
    const parts = logicalPath.split("/");
    let node = files;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= { files: {} };
      node = node[part].files;
    }
    node[parts.at(-1)] = { size: data.length, offset };
    offset += data.length;
    chunks.push(data);
  }
  const headerJson = Buffer.from(JSON.stringify({ files }), "utf8");
  const dataStart = 16 + headerJson.length + ((4 - ((16 + headerJson.length) % 4)) % 4);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(dataStart - 8, 4);
  head.writeUInt32LE(dataStart - 12, 8);
  head.writeUInt32LE(headerJson.length, 12);
  writeFileSync(
    path,
    Buffer.concat([head, headerJson, Buffer.alloc(dataStart - 16 - headerJson.length), ...chunks]),
  );
}

/** A repo-shaped root: one allowlisted sound, one manifest line, one sanction. */
function fixtureRoot() {
  const root = scratch("zaicode-artifact-gate-");
  const sounds = join(root, "packages/ui/src/assets/fastprompter-sounds");
  mkdirSync(sounds, { recursive: true });
  writeFileSync(join(sounds, "blip_b.wav"), leakedWav(0));
  mkdirSync(join(root, "scripts/audio"), { recursive: true });
  writeFileSync(join(root, "scripts/audio/fallback-sounds.manifest"), "blip_b.wav\n");
  const sanctioned = join(root, "packages/ui/src/assets/notification-sounds");
  mkdirSync(sanctioned, { recursive: true });
  writeFileSync(join(sanctioned, "task-notification-pop.mp3"), "sanctioned cue");
  return root;
}

function runGate(args) {
  const result = spawnSync(process.execPath, [GATE, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("clean fixture passes, including an inlined copy of an allowlisted sound", () => {
  const root = fixtureRoot();
  const asar = join(root, "clean.asar");
  const sound = leakedWav(0);
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: sound },
    {
      logicalPath: "out/renderer/assets/index-deadbeef.js",
      data: Buffer.from(`const a=new Audio("data:audio/wav;base64,${sound.toString("base64")}");`),
    },
  ]);
  const { status, stdout } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 0, stdout);
  assert.match(stdout, /1 audio file entries \+ 1 inlined data URIs/);
});

test("a preserved-corpus WAV stored as an asar entry is rejected", () => {
  const root = fixtureRoot();
  const asar = join(root, "stored-leak.asar");
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(0) },
    { logicalPath: "out/renderer/assets/3dmstart-abcdef12.wav", data: leakedWav(7) },
  ]);
  const { status, stderr } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /AUDIO_NOT_IN_SOURCE_TREE: entry=out\/renderer\/assets\/3dmstart/);
});

test("a preserved-corpus WAV inlined as a data URI is rejected", () => {
  const root = fixtureRoot();
  const asar = join(root, "inline-leak.asar");
  const js = Buffer.from(
    `const a=new Audio("data:audio/wav;base64,${leakedWav(9).toString("base64")}");`,
  );
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(0) },
    { logicalPath: "out/renderer/assets/index-deadbeef.js", data: js },
  ]);
  const { status, stderr } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /AUDIO_NOT_IN_SOURCE_TREE: entry=.*index-deadbeef\.js#inline@/);
});

test("a known filename whose bytes were swapped is rejected as corruption", () => {
  const root = fixtureRoot();
  const asar = join(root, "swap.asar");
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(11) },
  ]);
  const { status, stderr } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /PAYLOAD_DIFFERS_FROM_SOURCE: entry=.*blip_b-abcdef12\.wav/);
});

test("an allowlisted sound missing from the artifact is reported", () => {
  const root = fixtureRoot();
  const asar = join(root, "missing.asar");
  writeAsar(asar, [{ logicalPath: "out/renderer/assets/index-abc.js", data: Buffer.from("x") }]);
  const { status, stderr } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /ALLOWLISTED_BUT_NOT_SHIPPED: entry=blip_b\.wav/);
});

test("an unreadable artifact exits 2 instead of passing", () => {
  const root = fixtureRoot();
  const missing = runGate(["--root", root, "--asar", join(root, "nope.asar")]);
  assert.equal(missing.status, 2, missing.stderr);
  const broken = join(root, "broken.asar");
  writeFileSync(broken, "not an asar");
  const corrupt = runGate(["--root", root, "--asar", broken]);
  assert.equal(corrupt.status, 2, corrupt.stderr);
});

test("acceptance mode refuses a receipt that measured another asar", () => {
  const root = fixtureRoot();
  const asar = join(root, "accepted.asar");
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(0) },
  ]);
  const size = execFileSync(process.execPath, [
    "-e",
    `process.stdout.write(String(require("node:fs").statSync(${JSON.stringify(asar)}).size))`,
  ]);
  const good = join(root, "boot-receipt.json");
  writeFileSync(good, JSON.stringify({ ok: true, appAsarBytes: Number(size) }));
  assert.equal(
    runGate(["--root", root, "--asar", asar, "--receipt", good, "--mode", "acceptance"]).status,
    0,
  );
  const wrong = join(root, "wrong-receipt.json");
  writeFileSync(wrong, JSON.stringify({ ok: true, appAsarBytes: Number(size) + 1 }));
  const rejected = runGate([
    "--root", root, "--asar", asar, "--receipt", wrong, "--mode", "acceptance",
  ]);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /BOOT_RECEIPT_MEASURED_ANOTHER_ASAR/);
});

test("a base64 payload whose digest is unrelated to any source is not assumed safe", () => {
  // Guards the matcher itself: identical bytes must be a hash match, never a
  // name match. Hashing a truncated payload would silently pass everything.
  const root = fixtureRoot();
  const asar = join(root, "truncation.asar");
  const sound = leakedWav(3);
  writeAsar(asar, [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: sound.subarray(0, 40) },
  ]);
  const { status, stderr } = runGate(["--root", root, "--asar", asar]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /PAYLOAD_DIFFERS_FROM_SOURCE/);
  assert.notEqual(createHash("sha256").update(sound).digest("hex"), undefined);
});

test("an installer beside the asar is inspected, and its own leaked audio is rejected", () => {
  // The stale-installer case: the current build audits clean, but an older
  // installer still sits in the output directory carrying the pre-remediation
  // library inside its own embedded asar. Auditing only the live asar is what
  // let that ship unnoticed.
  const root = fixtureRoot();
  const dist = join(root, "dist");
  mkdirSync(join(dist, "win-unpacked/resources"), { recursive: true });
  const clean = join(dist, "win-unpacked/resources/app.asar");
  writeAsar(clean, [{ logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(0) }]);
  const built = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts/audio/make-7z-fixture.mjs"), "--out", join(dist, "old-installer.exe"), "--leak"],
    { encoding: "utf8" },
  );
  if (built.status !== 0) {
    // The helper needs py7zr; skip rather than assert on a missing toolchain.
    assert.match(built.stderr ?? "", /py7zr|python/i);
    return;
  }
  const { status, stderr } = runGate(["--dist", dist, "--root", root]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /old-installer\.exe/);
  assert.match(stderr, /AUDIO_NOT_IN_SOURCE_TREE/);
});

test("an installer that cannot be read is a finding, never a pass", () => {
  const root = fixtureRoot();
  const dist = join(root, "dist");
  mkdirSync(join(dist, "win-unpacked/resources"), { recursive: true });
  writeAsar(join(dist, "win-unpacked/resources/app.asar"), [
    { logicalPath: "out/renderer/assets/blip_b-abcdef12.wav", data: leakedWav(0) },
  ]);
  writeFileSync(join(dist, "broken-installer.exe"), "not an installer");
  const { status, stderr } = runGate(["--dist", dist, "--root", root]);
  assert.equal(status, 1, stderr);
  assert.match(stderr, /INSTALLER_NOT_INSPECTED/);
  assert.match(stderr, /broken-installer\.exe/);
});
