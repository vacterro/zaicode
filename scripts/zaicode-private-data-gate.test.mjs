/**
 * Red controls for scripts/audio/verify-private-data.mjs.
 *
 * The gate exists because a tracked settings document carried the developer's
 * profile name, avatar, 19 absolute workspace paths and 5 Windows account
 * paths into a published installer. A gate that has only ever seen a clean
 * tree proves nothing, so each test builds a deliberately contaminated fixture
 * and requires a rejection. Canaries here are synthetic: the operator's real
 * values are never written to a fixture or to test output.
 *
 * Both halves are controlled. `--mode source` guards the tracked document;
 * `--mode artifact` guards the payload, and its first implementation was blind
 * to the real thing because the document is escaped inside a JS template
 * literal. The artifact controls below fail if that blindness returns.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { scrubPackagedIdentity } from "./audio/scrub-packaged-identity.mjs";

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
const GATE = join(repoRoot, "scripts/audio/verify-private-data.mjs");

const CANARY_PROFILE = "canary-operator";
const CANARY_MACHINE = "canary-machine-id";

/** A minimal root that satisfies the gate's source inputs. */
function makeRoot(defaults) {
  const root = scratch("zaicode-privacy-");
  mkdirSync(join(root, "packages/ui/src/zaicode"), { recursive: true });
  mkdirSync(join(root, "packages/ui/src/assets/fastprompter-sounds"), { recursive: true });
  mkdirSync(join(root, "scripts/audio"), { recursive: true });
  writeFileSync(
    join(root, "packages/ui/src/assets/fastprompter-sounds/tick_on.wav"),
    Buffer.from("RIFF0000WAVE"),
  );
  writeFileSync(join(root, "scripts/audio/fallback-sounds.manifest"), "tick_on.wav\n");
  writeFileSync(
    join(root, "packages/ui/src/zaicode/zaicodeSettingsDefaults.json"),
    typeof defaults === "string" ? defaults : JSON.stringify(defaults, null, 2),
  );
  return root;
}

function runSource(root) {
  return spawnSync(process.execPath, [GATE, "--mode", "source", "--root", root], {
    encoding: "utf8",
  });
}

function runArtifact(root, envOverride = {}) {
  return spawnSync(
    process.execPath,
    [GATE, "--mode", "artifact", "--root", root, "--dist", join(root, "dist")],
    { encoding: "utf8", env: { ...process.env, ...envOverride } },
  );
}

/**
 * Write a minimal, valid app.asar. Offsets are relative to the data region and
 * the parser under test reads the header length at byte 12, so this mirrors the
 * real layout closely enough for the artifact path to run unmodified.
 */
function writeAsar(root, entries) {
  const tree = {};
  const blobs = [];
  let offset = 0;
  for (const [path, content] of Object.entries(entries)) {
    const buffer = Buffer.from(content, "latin1");
    const parts = path.split("/");
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= { files: {} };
      node = node[part].files;
    }
    node[parts.at(-1)] = { size: buffer.length, offset };
    offset += buffer.length;
    blobs.push(buffer);
  }
  const json = Buffer.from(JSON.stringify({ files: tree }), "utf8");
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + json.length, 4);
  header.writeUInt32LE(json.length + 4, 8);
  header.writeUInt32LE(json.length, 12);
  const resources = join(root, "dist/win-unpacked/resources");
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, "app.asar"), Buffer.concat([header, json, ...blobs]));
  return root;
}

/**
 * Reproduce how the real bundle embeds the defaults: `settings:JSON.parse(` plus
 * the document stringified once, so every quote inside the families is escaped
 * on disk.
 */
function bundled(defaults) {
  return `var Nde={version:1,settings:JSON.parse(\`${JSON.stringify(defaults)}\`)};export{Nde};`;
}

const neutralDoc = {
  version: 1,
  settings: {
    "zaicode-profiles": JSON.stringify({ profiles: [{ id: "default", name: "Profile" }] }),
    "zaicode-default-model": JSON.stringify({ providerId: "p", modelId: "m" }),
    "zaicode-timer-prefs-v1": JSON.stringify({ workSound: "fastprompter:tick_on.wav" }),
  },
  cueAudio: {},
};

test("privacy gate passes a neutral defaults document", () => {
  const result = runSource(makeRoot(neutralDoc));
  assert.equal(result.status, 0, result.stderr);
});

test("privacy gate rejects an absolute Windows workspace path", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-sidebar-prefs-v1"] = JSON.stringify({
    groups: { "V:\\\\___VAC\\\\project": "MAIN0" },
  });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1, "a leaked workspace path must fail the gate");
  assert.match(result.stderr, /ABSOLUTE_WINDOWS_PATH/);
});

test("privacy gate rejects a Windows account path in an identity field", () => {
  const contaminated = structuredClone(neutralDoc);
  // Deliberately not a canary: detection must come from the path and inventory
  // rules, not from the synthetic-value list.
  contaminated.settings["zaicode-meter-prefs-v1"] = JSON.stringify({
    accountOrder: ["claude:C:\\\\Users\\\\sample-user-9f3a\\\\.claude"],
  });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ABSOLUTE_WINDOWS_PATH/);
  assert.match(result.stderr, /OPERATOR_IDENTITY_FIELD/);
});

test("privacy gate rejects populated account inventory with a neutral profile", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-meter-prefs-v1"] = JSON.stringify({
    meterHidden: ["codex:some-engine"],
  });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OPERATOR_IDENTITY_FIELD/);
});

test("privacy gate rejects a shipped avatar and a real-looking profile name", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-profiles"] = JSON.stringify({
    profiles: [{ id: "default", name: CANARY_PROFILE, avatar: "data:image/png;base64,AAAA" }],
  });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHIPPED_AVATAR/);
  assert.match(result.stderr, /SHIPPED_PROFILE_NAME/);
});

test("privacy gate rejects a canary machine identifier", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-workers-prefs-v1"] = JSON.stringify({ host: CANARY_MACHINE });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CANARY_FOUND/);
});

test("privacy gate rejects a default naming a sound that does not ship", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-timer-prefs-v1"] = JSON.stringify({
    workSound: "fastprompter:removed_game_sound.wav",
  });
  const result = runSource(makeRoot(contaminated));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DEFAULT_NAMES_ABSENT_SOUND/);
});

test("privacy gate fails closed on an unparsable defaults document", () => {
  const result = runSource(makeRoot("{not json"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DEFAULTS_NOT_JSON/);
});

test("privacy gate fails closed when the defaults document is missing", () => {
  const root = scratch("zaicode-privacy-");
  mkdirSync(join(root, "packages/ui/src/zaicode"), { recursive: true });
  mkdirSync(join(root, "scripts/audio"), { recursive: true });
  writeFileSync(join(root, "scripts/audio/fallback-sounds.manifest"), "");
  const result = runSource(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DEFAULTS_UNREADABLE/);
});

test("artifact gate passes a payload with only neutral defaults", () => {
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
  });
  const result = runArtifact(root);
  assert.equal(result.status, 0, result.stderr);
});

test("artifact gate rejects an escaped document carrying an avatar and a name", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-profiles"] = JSON.stringify({
    profiles: [
      { id: "default", name: CANARY_PROFILE, avatar: "data:image/png;base64,AAAA" },
    ],
  });
  // Only the artifact can catch this: the source file in the same root is clean.
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(contaminated),
  });
  const result = runArtifact(root);
  assert.equal(result.status, 1, "the escaped payload document must not pass");
  assert.match(result.stderr, /SHIPPED_AVATAR/);
  assert.match(result.stderr, /SHIPPED_PROFILE_NAME/);
});

test("artifact gate rejects populated account inventory in the payload", () => {
  const contaminated = structuredClone(neutralDoc);
  contaminated.settings["zaicode-meter-prefs-v1"] = JSON.stringify({
    accountOrder: ["claude:C:\\\\Users\\\\sample-user-9f3a\\\\.claude"],
  });
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/main/index.js": bundled(contaminated),
  });
  const result = runArtifact(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OPERATOR_IDENTITY_FIELD|OPERATOR_HOME_PATH/);
});

test("artifact gate ignores vendored example paths", () => {
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
    // Shapes that produced 326 false findings in the first implementation.
    "node_modules/docker/index.js":
      'const p=["C:\\\\Program Files\\\\Docker\\\\docker.exe"];const r=/(?i:\\bvalues\\b)/;const u="\\\\\\\\_a1b2c3d4";',
  });
  const result = runArtifact(root);
  assert.equal(result.status, 0, result.stderr);
});

test("artifact gate catches the machine account name inside a binary", () => {
  // Compiler intermediates (.lib/.iobj/.tlog) are not text, so a text-only scan
  // walks past them while they carry the building machine's absolute paths.
  const account = homedir().split(/[\\/]/).filter(Boolean).at(-1);
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
    "node_modules/cpu-features/build/Release/cpufeatures.iobj": `\u0000binary\u0000C:\\Users\\${account}\\proj\\x.c\u0000`,
  });
  const result = runArtifact(root);
  assert.equal(result.status, 1, "a binary intermediate carrying the account name must fail");
  assert.match(result.stderr, /MACHINE_ACCOUNT_IN_PAYLOAD/);
});

test("artifact gate scans app.asar.unpacked siblings", () => {
  // Native addons live outside the asar and are part of the installed payload.
  // The first implementation skipped them, which is exactly where the compiled
  // __FILE__ strings and CodeView PDB paths survived.
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
  });
  const unpacked = join(root, "dist/win-unpacked/resources/app.asar.unpacked/node_modules/addon");
  mkdirSync(unpacked, { recursive: true });
  writeFileSync(join(unpacked, "addon.node"), `\u0000PE\u0000${homedir()}\\proj\\addon.cc\u0000`);
  const result = runArtifact(root);
  assert.equal(result.status, 1, "an unpacked binary carrying the account path must fail");
  assert.match(result.stderr, /OPERATOR_HOME_PATH|MACHINE_ACCOUNT_IN_PAYLOAD/);
});

test("artifact gate scans extraResources trees beside the asar", () => {
  // `app.asar` is not the whole payload. electron-builder copies whole trees
  // next to it, and the rebuilt installer carried the operator's account name
  // 429 times in `resources/router` and `resources/glm` -- a third-party Next
  // build records its outputFileTracingRoot, and a bundled skill keeps the
  // launchers of the machine that installed it. The asar was clean both times.
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
  });
  const router = join(root, "dist/win-unpacked/resources/router/9router/app");
  mkdirSync(router, { recursive: true });
  writeFileSync(
    join(router, "required-server-files.json"),
    JSON.stringify({ outputFileTracingRoot: `${homedir()}\\.9router-build` }),
  );
  const result = runArtifact(root);
  assert.equal(result.status, 1, "a resource tree carrying the home path must fail");
  assert.match(result.stderr, /OPERATOR_HOME_PATH|MACHINE_ACCOUNT_IN_PAYLOAD/);
});

test("artifact gate still passes when extraResources are neutral", () => {
  // The control for the rule above: proving the gate ignores a clean sibling
  // tree is what keeps it from becoming a gate that fails every build.
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
  });
  const router = join(root, "dist/win-unpacked/resources/router/9router/app");
  mkdirSync(router, { recursive: true });
  writeFileSync(
    join(router, "required-server-files.json"),
    JSON.stringify({ outputFileTracingRoot: "C:\\Users\\xxxxx\\.9router-build" }),
  );
  const result = runArtifact(root);
  assert.equal(result.status, 0, result.stderr);
});

test("artifact gate fails closed when the payload is unreadable", () => {
  const root = makeRoot(neutralDoc);
  const result = runArtifact(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /UNREADABLE_ARTIFACT/);
});

test("T-832: artifact gate passes when Windows username is generic 'user' and code contains 'user' literals", () => {
  const root = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": `${bundled(neutralDoc)} const configScope = "user"; const role = "user";`,
    "node_modules/@ai-sdk/provider/dist/index.js":
      'export const roles = ["system", "user", "assistant"]; export const api = "/api/users/user";',
    "node_modules/@opentelemetry/semantic-conventions/build/esm/experimental_attributes.js":
      "/** @example /home/user\n * @example file:///home/user/documents/report.pdf */ export const X = 1;",
  });
  const glmDir = join(root, "dist/win-unpacked/resources/glm");
  mkdirSync(glmDir, { recursive: true });
  writeFileSync(
    join(glmDir, "zcode.cjs"),
    'const configScope = z.enum(["user", "workspace"]); const route = "/users/user";',
  );
  const env = { USERPROFILE: "C:\\Users\\user", HOME: "C:\\Users\\user", USERNAME: "user" };
  const result = runArtifact(root, env);
  assert.equal(result.status, 0, result.stderr);
  rmSync(root, { recursive: true, force: true });
});

test("T-832: artifact gate still catches real C:\\Users\\user paths when Windows username is 'user'", () => {
  const env = { USERPROFILE: "C:\\Users\\user", HOME: "C:\\Users\\user", USERNAME: "user" };
  const asarLeakRoot = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
    "node_modules/cpu-features/build/Release/cpufeatures.iobj":
      "\u0000binary\u0000C:\\Users\\user\\proj\\x.c\u0000",
  });
  const asarRes = runArtifact(asarLeakRoot, env);
  assert.equal(asarRes.status, 1, "real C:\\Users\\user path in binary must fail");
  assert.match(asarRes.stderr, /MACHINE_ACCOUNT_IN_PAYLOAD/);
  rmSync(asarLeakRoot, { recursive: true, force: true });

  const extraLeakRoot = writeAsar(makeRoot(neutralDoc), {
    "out/renderer/assets/main.js": bundled(neutralDoc),
  });
  const router = join(extraLeakRoot, "dist/win-unpacked/resources/router/9router/app");
  mkdirSync(router, { recursive: true });
  writeFileSync(
    join(router, "required-server-files.json"),
    JSON.stringify({ outputFileTracingRoot: "C:\\Users\\user\\.9router-build" }),
  );
  const extraRes = runArtifact(extraLeakRoot, env);
  assert.equal(extraRes.status, 1, "real C:\\Users\\user path in extraResources must fail");
  assert.match(extraRes.stderr, /MACHINE_ACCOUNT_IN_PAYLOAD|OPERATOR_HOME_PATH/);
  rmSync(extraLeakRoot, { recursive: true, force: true });
});

test("T-832: scrubPackagedIdentity scrubs path-anchored account tokens without corrupting 'user' code literals", () => {
  const resources = mkdtempSync(join(tmpdir(), "zaicode-scrub-t832-"));
  const glmDir = join(resources, "glm");
  const routerDir = join(resources, "router");
  mkdirSync(glmDir, { recursive: true });
  mkdirSync(routerDir, { recursive: true });

  const jsFile = join(glmDir, "zcode.cjs");
  const originalJs = [
    'const configScope = ["user", "workspace"];',
    'const api = "/api/users/user";',
    'const other = "C:\\\\Users\\\\username\\\\file.txt";',
    'const winEsc = "C:\\\\Users\\\\user\\\\.saipen";',
    'const winSlash = "C:/Users/user/.claude";',
    'const posix = "/home/user/.config";',
  ].join("\n");
  writeFileSync(jsFile, originalJs, "latin1");

  const binFile = join(routerDir, "wide.bin");
  const wideOriginal = Buffer.concat([
    Buffer.from("role=user;", "utf16le"),
    Buffer.from("C:\\Users\\user\\AppData\\Local", "utf16le"),
  ]);
  writeFileSync(binFile, wideOriginal);

  const res = scrubPackagedIdentity({
    resourcesDir: resources,
    accountName: "user",
    homeDir: "C:\\Users\\user",
    log: () => {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.files, 2);
  assert.equal(res.tokens, 3);

  const scrubbedJs = readFileSync(jsFile, "latin1");
  assert.equal(scrubbedJs.length, originalJs.length, "length must be preserved");
  assert.ok(scrubbedJs.includes('["user", "workspace"]'), "configScope enum must remain intact");
  assert.ok(scrubbedJs.includes('"/api/users/user"'), "REST route must remain intact");
  assert.ok(scrubbedJs.includes("C:\\\\Users\\\\username\\\\file.txt"), "longer username must remain intact");
  assert.ok(scrubbedJs.includes("C:\\\\Users\\\\xxxx\\\\.saipen"), "escaped Windows user path must be scrubbed");
  assert.ok(scrubbedJs.includes("C:/Users/xxxx/.claude"), "forward-slash Windows user path must be scrubbed");
  assert.ok(scrubbedJs.includes('"/home/user/.config"'), "Linux example stays untouched under Windows homeDir");

  const posixRes = scrubPackagedIdentity({
    resourcesDir: resources,
    accountName: "user",
    homeDir: "/home/user",
    log: () => {},
  });
  assert.equal(posixRes.ok, true);
  assert.equal(posixRes.tokens, 1);
  assert.ok(readFileSync(jsFile, "latin1").includes("/home/xxxx/.config"), "POSIX home path scrubbed under Linux homeDir");

  const scrubbedBin = readFileSync(binFile);
  assert.equal(scrubbedBin.length, wideOriginal.length, "UTF-16LE length must be preserved");
  const wideText = scrubbedBin.toString("utf16le");
  assert.ok(wideText.includes("role=user;"), "UTF-16LE non-path 'user' must remain intact");
  assert.ok(wideText.includes("C:\\Users\\xxxx\\AppData\\Local"), "UTF-16LE user path must be scrubbed");

  rmSync(resources, { recursive: true, force: true });
});
