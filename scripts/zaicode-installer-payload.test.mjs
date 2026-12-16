import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  compareTrees,
  findSevenZip,
  gateInstallerPayload,
  hashTree,
  INSTALLER_PROVENANCE_FILE,
  INSTALLER_REFUSED_FILE,
  listInstallers,
  refuseInstallerArtifacts,
  removeStaleInstallerArtifacts,
  treeDigest,
  verifyInstallerPayload,
} from "./zaicode-installer-payload.mjs";
import { executableEmbedsIcon, exeMetadataProblems, readIcoImages, settleExecutableIdentity } from "./zaicode-exe-metadata.mjs";

const sevenZip = findSevenZip();
const sha = (text) => createHash("sha256").update(text).digest("hex");

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-installer-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeTree(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

const GATED = {
  "ZAICODE.exe": "gated exe bytes",
  "resources/app.asar": "asar bytes",
  "resources/build-meta.json": '{"appVersion":"0.0.4"}',
  "locales/en-US.pak": "pak",
};

/** An "installer" 7-Zip opens like the NSIS one: $PLUGINSDIR/app-64.7z inside. */
function makeInstaller(root, distRoot, payloadFiles, name = "ZAICODE-0.0.4-win-x64.exe") {
  const payloadDir = join(root, `payload-src-${Math.random().toString(16).slice(2)}`);
  writeTree(payloadDir, payloadFiles);
  const outerDir = join(root, `outer-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(outerDir, "$PLUGINSDIR"), { recursive: true });
  const pack = (cwd, archive, what) => {
    const result = spawnSync(sevenZip, ["a", "-t7z", "-y", archive, what], { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, String(result.stderr || result.stdout));
  };
  pack(payloadDir, join(outerDir, "$PLUGINSDIR", "app-64.7z"), "*");
  const outer = join(root, `${name}.7z`);
  pack(outerDir, outer, "$PLUGINSDIR");
  const installer = join(distRoot, name);
  renameSync(outer, installer);
  writeFileSync(`${installer}.blockmap`, "blockmap");
  return installer;
}

function gatedDist(root) {
  const distRoot = join(root, "dist");
  writeTree(join(distRoot, "win-unpacked"), GATED);
  return distRoot;
}

const expected = { executableSha256: sha(GATED["ZAICODE.exe"]), appAsarSha256: sha(GATED["resources/app.asar"]) };

test("compareTrees: equal trees pass; changed, missing and extra files are named", () => {
  const a = new Map([
    ["ZAICODE.exe", { sha256: "1", bytes: 1 }],
    ["resources/app.asar", { sha256: "2", bytes: 2 }],
    ["only-gated.txt", { sha256: "3", bytes: 3 }],
  ]);
  assert.equal(compareTrees(a, new Map(a)).ok, true);
  const b = new Map([
    ["zaicode.EXE", { sha256: "1x", bytes: 1 }],
    ["resources/app.asar", { sha256: "2", bytes: 2 }],
    ["only-shipped.txt", { sha256: "4", bytes: 4 }],
  ]);
  const result = compareTrees(a, b);
  assert.equal(result.ok, false);
  assert.deepEqual(result.changed, ["ZAICODE.exe"]);
  assert.deepEqual(result.missing, ["only-gated.txt"]);
  assert.deepEqual(result.extra, ["only-shipped.txt"]);
});

test("treeDigest depends on content and path, not on insertion order", () => {
  const one = new Map([["a", { sha256: "1", bytes: 1 }], ["b", { sha256: "2", bytes: 1 }]]);
  const two = new Map([["b", { sha256: "2", bytes: 1 }], ["a", { sha256: "1", bytes: 1 }]]);
  assert.equal(treeDigest(one), treeDigest(two));
  assert.notEqual(treeDigest(one), treeDigest(new Map([["a", { sha256: "1", bytes: 1 }], ["b", { sha256: "3", bytes: 1 }]])));
});

test("removeStaleInstallerArtifacts removes the previous installer files only", (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  for (const name of [
    "ZAICODE-0.0.3-win-x64.exe",
    "ZAICODE-0.0.3-win-x64.exe.blockmap",
    "__uninstaller-nsis-zaicode.exe",
    "latest.yml",
    "installer-provenance.json",
    "boot-receipt.json",
    "builder-debug.yml",
  ]) {
    writeFileSync(join(distRoot, name), "x");
  }
  const removed = removeStaleInstallerArtifacts(distRoot).sort();
  assert.deepEqual(removed, [
    "ZAICODE-0.0.3-win-x64.exe",
    "ZAICODE-0.0.3-win-x64.exe.blockmap",
    "__uninstaller-nsis-zaicode.exe",
    "installer-provenance.json",
    "latest.yml",
  ]);
  assert.equal(existsSync(join(distRoot, "boot-receipt.json")), true);
  assert.equal(existsSync(join(distRoot, "builder-debug.yml")), true);
  assert.equal(existsSync(join(distRoot, "win-unpacked", "ZAICODE.exe")), true);
  assert.deepEqual(listInstallers(distRoot), []);
});

test("an installer whose payload is the gated tree is accepted and its provenance binds all three hashes", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  const started = Date.now() - 1_000;
  const installer = makeInstaller(root, distRoot, GATED);
  const result = await verifyInstallerPayload({ distRoot, buildStartedMs: started, expected, sevenZip, tmpRoot: root });
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(result.provenance.installer.sha256, sha(readFileSync(installer)));
  assert.equal(result.provenance.payload.executableSha256, expected.executableSha256);
  assert.equal(result.provenance.payload.appAsarSha256, expected.appAsarSha256);
  assert.equal(result.provenance.payload.treeSha256, result.provenance.gated.treeSha256);
  assert.equal(result.provenance.payload.files, Object.keys(GATED).length);
});

test("a payload exe that differs from the gated exe is refused (the 0.0.4 defect)", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  makeInstaller(root, distRoot, { ...GATED, "ZAICODE.exe": "gated exe bytez" });
  const result = await verifyInstallerPayload({ distRoot, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: root });
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("installer-payload-differs"));
  assert.ok(result.problems.includes("installer-executable-digest"));
  assert.deepEqual(result.comparison.changed, ["ZAICODE.exe"]);
});

test("a payload with a missing or an extra file is refused even when exe and asar match", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  const { "locales/en-US.pak": _dropped, ...withoutPak } = GATED;
  makeInstaller(root, distRoot, { ...withoutPak, "resources/injected.js": "x" });
  const result = await verifyInstallerPayload({ distRoot, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: root });
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["installer-payload-differs"]);
  assert.deepEqual(result.comparison.missing, ["locales/en-US.pak"]);
  assert.deepEqual(result.comparison.extra, ["resources/injected.js"]);
});

test("a gated exe changed after the installer was built is caught (post-attestation edit)", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  makeInstaller(root, distRoot, GATED);
  writeFileSync(join(distRoot, "win-unpacked", "ZAICODE.exe"), "rcedit rewrote me");
  const result = await verifyInstallerPayload({
    distRoot,
    buildStartedMs: Date.now() - 1_000,
    expected: { ...expected, executableSha256: sha("rcedit rewrote me") },
    sevenZip,
    tmpRoot: root,
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("installer-payload-differs"));
  assert.ok(result.problems.includes("installer-executable-digest"));
});

test("an installer older than this build generation is refused as stale", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  const installer = makeInstaller(root, distRoot, GATED);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(installer, old, old);
  const result = await verifyInstallerPayload({ distRoot, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: root });
  assert.equal(result.ok, false);
  assert.ok(result.problems.includes("installer-stale"));
});

test("no 7-Zip, no installer, or two installers: never publishable", async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  assert.deepEqual((await verifyInstallerPayload({ distRoot, expected, sevenZip: "x" })).problems, ["installer-missing"]);
  writeFileSync(join(distRoot, "ZAICODE-0.0.4-win-x64.exe"), "x");
  writeFileSync(join(distRoot, "ZAICODE-0.0.4-win-x64.exe.blockmap"), "x");
  assert.deepEqual((await verifyInstallerPayload({ distRoot, expected, sevenZip: null })).problems, ["seven-zip-missing"]);
  writeFileSync(join(distRoot, "ZAICODE-0.0.5-win-x64.exe"), "x");
  assert.deepEqual((await verifyInstallerPayload({ distRoot, expected, sevenZip: "x" })).problems, ["installer-ambiguous"]);
});

test("payload scan leaves no temporary extraction behind", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  makeInstaller(root, distRoot, GATED);
  const work = join(root, "work");
  mkdirSync(work);
  await verifyInstallerPayload({ distRoot, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: work });
  assert.deepEqual(spawnSync(process.execPath, ["-e", `console.log(require('fs').readdirSync(${JSON.stringify(work)}).length)`], { encoding: "utf8" }).stdout.trim(), "0");
});

test("findSevenZip reads Windows variables case-insensitively from a copied env", () => {
  const want = join("C:\\Program Files", "7-Zip", "7z.exe");
  const exists = (file) => file === want;
  // Git Bash exports PROGRAMFILES; a spread copy of process.env keeps that case.
  assert.equal(findSevenZip({ env: { PROGRAMFILES: "C:\\Program Files" }, platform: "win32", exists }), want);
  assert.equal(findSevenZip({ env: { ProgramFiles: "C:\\Program Files" }, platform: "win32", exists }), want);
  assert.equal(findSevenZip({ env: { zaicode_7z: want }, platform: "win32", exists }), want);
  assert.equal(findSevenZip({ env: {}, platform: "win32", exists }), null);
});

test("hashTree lists nested files with forward-slash paths", async (t) => {
  const root = scratch(t);
  writeTree(root, { "a/b/c.txt": "c", "d.txt": "d" });
  const tree = await hashTree(root);
  assert.deepEqual([...tree.keys()].sort(), ["a/b/c.txt", "d.txt"]);
  assert.equal(tree.get("d.txt").sha256, sha("d"));
});

function icoWith(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const entry = 6 + index * 16;
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  return Buffer.concat([header, ...images]);
}

test("icon check: every .ico image must be embedded in the exe", () => {
  const imageA = Buffer.from("PNG-image-A-".repeat(20));
  const imageB = Buffer.from("BMP-image-B-".repeat(20));
  const ico = icoWith([imageA, imageB]);
  assert.equal(readIcoImages(ico).length, 2);
  assert.equal(executableEmbedsIcon(Buffer.concat([Buffer.from("MZ..."), imageB, imageA]), ico), true);
  assert.equal(executableEmbedsIcon(Buffer.concat([Buffer.from("MZ..."), imageA]), ico), false);
  assert.throws(() => readIcoImages(Buffer.from("not an icon")));
});

test("exe identity: ZAICODE strings and the app version are required; Electron's own are refused", () => {
  const good = {
    productName: "ZAICODE",
    fileDescription: "ZAICODE",
    productVersion: "0.0.4.0",
    fileVersion: "0.0.4",
    companyName: "ZAICODE",
  };
  const base = { productName: "ZAICODE", companyName: "ZAICODE", appVersion: "0.0.4", iconEmbedded: true };
  assert.deepEqual(exeMetadataProblems({ ...base, versionInfo: good }), []);
  assert.deepEqual(
    exeMetadataProblems({
      ...base,
      iconEmbedded: false,
      versionInfo: { productName: "Electron", fileDescription: "Electron", productVersion: "41.0.3", fileVersion: "41.0.3", companyName: "GitHub, Inc." },
    }),
    [
      "product-name:Electron",
      "company-name:GitHub, Inc.",
      "file-description:Electron",
      "product-version:41.0.3",
      "file-version:41.0.3",
      "icon-not-embedded",
    ],
  );
  assert.deepEqual(exeMetadataProblems({ ...base, versionInfo: { ...good, productVersion: "0.0.3.0" } }), ["product-version:0.0.3.0"]);
});

test("gateInstallerPayload writes provenance on a match and refuses (removes) a mismatched installer", { skip: !sevenZip && "7-Zip not installed" }, async (t) => {
  const root = scratch(t);
  const good = gatedDist(join(root, "a"));
  makeInstaller(root, good, GATED);
  const accepted = await gateInstallerPayload({ distRoot: good, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: root });
  assert.equal(accepted.ok, true);
  assert.equal(JSON.parse(readFileSync(join(good, INSTALLER_PROVENANCE_FILE), "utf8")).installer.sha256, accepted.provenance.installer.sha256);

  const bad = gatedDist(join(root, "b"));
  makeInstaller(root, bad, { ...GATED, "ZAICODE.exe": "pre-edit exe bytes" });
  const refused = await gateInstallerPayload({ distRoot: bad, buildStartedMs: Date.now() - 1_000, expected, sevenZip, tmpRoot: root });
  assert.equal(refused.ok, false);
  assert.ok(refused.problems.includes("installer-executable-digest"));
  assert.deepEqual(listInstallers(bad), []);
  assert.equal(existsSync(join(bad, INSTALLER_PROVENANCE_FILE)), false);
  const note = JSON.parse(readFileSync(join(bad, INSTALLER_REFUSED_FILE), "utf8"));
  assert.match(note.reason, /installer-executable-digest/);
  assert.ok(note.removed.includes("ZAICODE-0.0.4-win-x64.exe"));
});

test("refuseInstallerArtifacts leaves the gated tree alone", (t) => {
  const root = scratch(t);
  const distRoot = gatedDist(root);
  writeFileSync(join(distRoot, "ZAICODE-0.0.4-win-x64.exe"), "x");
  writeFileSync(join(distRoot, "ZAICODE-0.0.4-win-x64.exe.blockmap"), "x");
  const removed = refuseInstallerArtifacts(distRoot, "test", null, new Date(0));
  assert.deepEqual(removed.sort(), ["ZAICODE-0.0.4-win-x64.exe", "ZAICODE-0.0.4-win-x64.exe.blockmap"]);
  assert.equal(readFileSync(join(distRoot, "win-unpacked", "ZAICODE.exe"), "utf8"), GATED["ZAICODE.exe"]);
  assert.equal(JSON.parse(readFileSync(join(distRoot, INSTALLER_REFUSED_FILE), "utf8")).refusedAt, new Date(0).toISOString());
});

/** Fake powershell (version info) + rcedit: records calls, returns the given identity. */
function fakeTools(identities) {
  const calls = [];
  const spawn = (command, args) => {
    if (command === "powershell.exe") {
      calls.push("inspect");
      return { status: 0, stdout: JSON.stringify(identities.shift()) };
    }
    calls.push(`rcedit ${args.slice(1, 3).join(" ")}`);
    return { status: 0 };
  };
  return { calls, spawn };
}

function identityFixture(root) {
  const image = Buffer.from("ICON-IMAGE-".repeat(10));
  const iconPath = join(root, "icon.ico");
  writeFileSync(iconPath, icoWith([image]));
  const exePath = join(root, "ZAICODE.exe");
  writeFileSync(exePath, Buffer.concat([Buffer.from("MZ"), image]));
  return { exePath, iconPath, productName: "ZAICODE", companyName: "ZAICODE", appVersion: "0.0.4", rcedit: "rcedit-x64.exe" };
}

const RIGHT = { productName: "ZAICODE", fileDescription: "ZAICODE", productVersion: "0.0.4.0", fileVersion: "0.0.4", companyName: "ZAICODE" };
const ELECTRON = { productName: "Electron", fileDescription: "Electron", productVersion: "41.0.3", fileVersion: "41.0.3", companyName: "GitHub, Inc." };

test("exe identity with an installer: electron-builder's edit is only checked, never rewritten", (t) => {
  const tools = fakeTools([RIGHT]);
  const refusals = [];
  const result = settleExecutableIdentity({ ...identityFixture(scratch(t)), hasInstaller: true, onRefuse: (r) => refusals.push(r), spawn: tools.spawn });
  assert.deepEqual(tools.calls, ["inspect"]);
  assert.deepEqual(result.problems, []);
  assert.equal(result.edited, null);
  assert.deepEqual(refusals, []);
});

test("exe identity with an installer but a wrong exe: installer refused first, then the fallback edit", (t) => {
  const tools = fakeTools([ELECTRON, RIGHT]);
  const refusals = [];
  const result = settleExecutableIdentity({ ...identityFixture(scratch(t)), hasInstaller: true, onRefuse: (r) => refusals.push(r), spawn: tools.spawn });
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /product-name:Electron/);
  assert.equal(tools.calls.length, 3);
  assert.equal(tools.calls[0], "inspect");
  assert.match(tools.calls[1], /^rcedit --set-icon /);
  assert.equal(tools.calls[2], "inspect");
  assert.equal(result.edited, "applied");
  assert.deepEqual(result.problems, []);
});

test("exe identity without an installer: fallback edit, then check", (t) => {
  const tools = fakeTools([RIGHT]);
  const result = settleExecutableIdentity({ ...identityFixture(scratch(t)), hasInstaller: false, onRefuse: () => assert.fail("no installer to refuse"), spawn: tools.spawn });
  assert.equal(tools.calls.length, 2);
  assert.match(tools.calls[0], /^rcedit --set-icon /);
  assert.equal(tools.calls[1], "inspect");
  assert.equal(result.edited, "applied");
});
