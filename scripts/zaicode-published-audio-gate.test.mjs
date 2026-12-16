/**
 * Red controls for scripts/audio/verify-published-audio.mjs.
 *
 * The gate exists because the leak was not in a working tree and not in a built
 * installer: six published tips of this repository carried 1312 game and
 * GoldSrc recordings with no manifest beside them. A gate that only ever sees
 * a clean commit proves nothing, so each test builds a repository with one
 * deliberate defect and requires a refusal.
 *
 * The fixtures are synthetic. No operator file, path or audio byte is written
 * to a fixture, and no canary below is a real value.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
const GATE = join(repoRoot, "scripts/audio/verify-published-audio.mjs");
const SOUNDS = "packages/ui/src/assets/fastprompter-sounds";
const MANIFEST = "scripts/audio/fallback-sounds.manifest";

/** A WAV header plus a byte pattern no generator produces. */
function wav(seed) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + 32, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(32, 40);
  const body = Buffer.alloc(32);
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 37 + seed) & 0xff;
  return Buffer.concat([header, body]);
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * A repository whose HEAD carries exactly `files`, committed with a fixture
 * identity so no test depends on this machine's git configuration.
 */
function makeRepo(files) {
  const root = scratch("zaicode-push-");
  git(root, ["init", "--quiet"]);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, ...path.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=fixture",
    "commit",
    "--quiet",
    "-m",
    "fixture",
  ]);
  return root;
}

function run(root, args, input) {
  return spawnSync(process.execPath, [GATE, ...args], {
    cwd: root,
    encoding: "utf8",
    input,
  });
}

/** The clean baseline: one file, named by the manifest beside it. */
function cleanFiles() {
  return {
    [`${SOUNDS}/kept.wav`]: wav(1),
    [MANIFEST]: "kept.wav\n",
  };
}

test("a tree that carries only manifest-named audio passes", () => {
  const root = makeRepo(cleanFiles());
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PASS/);
});

test("an audio file the manifest does not name is refused", () => {
  const root = makeRepo({ ...cleanFiles(), [`${SOUNDS}/leaked.wav`]: wav(2) });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /1 audio file\(s\)/);
  assert.match(result.stderr, /leaked\.wav/);
});

test("the historical shape -- audio with no manifest at all -- is refused", () => {
  const root = makeRepo({
    [`${SOUNDS}/3dmstart.wav`]: wav(3),
    [`${SOUNDS}/ARMGEDN.wav`]: wav(4),
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /2 audio file\(s\)/);
});

test("case alone does not distinguish a manifested file from an unlisted one", () => {
  const root = makeRepo({
    [`${SOUNDS}/NEWDAY.wav`]: wav(5),
    [MANIFEST]: "newday.wav\n",
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("the sanctioned notification cue outside the sound folder passes", () => {
  const root = makeRepo({
    ...cleanFiles(),
    "packages/ui/src/assets/notification-sounds/task-notification-pop.mp3": "fixture",
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a manifest that names a file does not license a second copy elsewhere", () => {
  const root = makeRepo({
    ...cleanFiles(),
    [`${SOUNDS}/nested/kept.wav`]: wav(6),
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nested\/kept\.wav/);
});

test("an absolute interpreter path under a user profile is refused", () => {
  const root = makeRepo({
    ...cleanFiles(),
    "tools/launch.sh": '#!/bin/sh\nexec "C:\\Users\\canary\\Python\\python.exe" "$@"\n',
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /host path file\(s\)/);
  assert.match(result.stderr, /tools\/launch\.sh/);
});

test("this machine's home directory in any file is refused", () => {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  assert.ok(home.length > 4, "the test needs a real home directory to derive a canary");
  const root = makeRepo({
    ...cleanFiles(),
    "packages/ui/test/fixture.test.ts": `const dir = ${JSON.stringify(home)};\n`,
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /host path file\(s\)/);
});

test("a documentation file URI naming a placeholder user is not a finding", () => {
  const root = makeRepo({
    ...cleanFiles(),
    "docs/example.md": "![shot](file:///C:/Users/test/screenshots/login.png)\n",
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a file URI whose middle is elided is not a finding", () => {
  const root = makeRepo({
    ...cleanFiles(),
    "docs/example.md": "use `file:///C:/.../app.asar` only when you must\n",
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("a file URI to a real drive path is refused", () => {
  const root = makeRepo({
    ...cleanFiles(),
    "docs/real.md": "artifact at file:///D:/builds/zaicode/app.asar\n",
  });
  const result = run(root, ["--ref", "HEAD"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /docs\/real\.md/);
});

test("pre-push mode judges the pushed commit, not the working tree", () => {
  const root = makeRepo(cleanFiles());
  // Contaminate the working tree only: the pushed commit stays clean.
  writeFileSync(join(root, ...`${SOUNDS}/leaked.wav`.split("/")), wav(7));
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const zeros = "0".repeat(40);
  const result = run(
    root,
    ["--desired"],
    `refs/heads/main ${head} refs/heads/main ${zeros}\n`,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("pre-push mode refuses a contaminated pushed commit", () => {
  const root = makeRepo({ ...cleanFiles(), [`${SOUNDS}/leaked.wav`]: wav(8) });
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const zeros = "0".repeat(40);
  const result = run(
    root,
    ["--desired"],
    `refs/heads/main ${head} refs/heads/main ${zeros}\n`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /leaked\.wav/);
});

test("a deleted branch publishes nothing and is not judged", () => {
  const root = makeRepo(cleanFiles());
  const zeros = "0".repeat(40);
  const result = run(root, ["--desired"], `(delete) ${zeros} refs/heads/gone ${zeros}\n`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("an unreadable ref is an input error, never a pass", () => {
  const root = makeRepo(cleanFiles());
  const result = run(root, ["--ref", "no-such-ref"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /cannot read the pushed commit/);
});
