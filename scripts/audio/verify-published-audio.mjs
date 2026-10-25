#!/usr/bin/env node
/**
 * Refuse to publish the operator's audio library (T-416).
 *
 * `sounds:verify` guards the working tree. `sounds:audit-artifact` guards the
 * built installer. Neither of them stops a commit from being PUSHED, and the
 * thing that actually leaked was a published branch: six tips of this
 * repository still carry 1312 game and GoldSrc recordings under
 * `packages/ui/src/assets/fastprompter-sounds/` with no manifest beside them.
 *
 * This gate reads a commit, never the working tree, and never writes anything.
 * A tree may carry an audio file only if the fallback manifest IN THAT SAME
 * TREE names it, so a branch cannot widen its own permission by editing this
 * check or by editing a local manifest that is not part of the tree.
 *
 * It also refuses a tree that carries one machine's host paths: an absolute
 * interpreter path under a user profile, a home directory in a test fixture, a
 * `file:///` URL to a local drive. The rules are derived from the environment
 * at run time, so this file itself is publishable.
 *
 * Usage:
 *   node scripts/audio/verify-published-audio.mjs --ref <sha>
 *   node scripts/audio/verify-published-audio.mjs --desired      # pre-push stdin
 *   node scripts/audio/verify-published-audio.mjs --ref <sha> --json
 *
 * Exit 0 = clean, 1 = violation, 2 = the input could not be read.
 */
import { execFileSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { ALLOWED_ELSEWHERE } from "./verify-fallback-sounds.mjs";

export const SOUNDS_DIR = "packages/ui/src/assets/fastprompter-sounds";
export const MANIFEST = "scripts/audio/fallback-sounds.manifest";
const AUDIO = /\.(wav|mp3|ogg|flac|aiff?|m4a)$/i;

/**
 * A `file:///C:/...` URL in a document usually illustrates the FORM of an
 * absolute path rather than naming a real one. Two shapes are recognizable:
 * an ellipsis stands in for the middle of a path, and `/Users/<placeholder>` or
 * `/home/<placeholder>` names the generic user. Anything else is a real path
 * somebody pasted from a working machine, which is the leak.
 */
export function placeholderPath(rest) {
  if (rest.includes("...") || rest.includes("…")) return true;
  return /^(?:Users|home)[\\/](?:test|user|example|you|me|name|placeholder)\b/i.test(rest);
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Every path in the commit, with its blob hash. */
export function treeListing(ref, cwd = process.cwd()) {
  const out = git(["ls-tree", "-r", ref], cwd);
  const rows = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [_mode, _kind, oid] = line.slice(0, tab).split(/\s+/);
    rows.push({ path: line.slice(tab + 1), oid });
  }
  return rows;
}

/**
 * The manifest's own names, as full tree paths. Empty when it is absent.
 *
 * Compared case-insensitively, the same way `verify-fallback-sounds.mjs` does:
 * the two file systems this product ships on are case-insensitive, and the app's
 * own catalog folds case. Treating `NEWDAY.wav` as unlisted while the existing
 * gate calls it listed would make the two gates disagree.
 */
export function allowlist(ref, cwd = process.cwd()) {
  let text;
  try {
    text = git(["show", `${ref}:${MANIFEST}`], cwd);
  } catch {
    return new Set();
  }
  const names = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  return new Set(names.map((name) => `${SOUNDS_DIR}/${name}`.toLowerCase()));
}

/** Audio in the commit that the commit's own manifest does not name. */
export function unauthorizedAudio(ref, cwd = process.cwd()) {
  const allow = allowlist(ref, cwd);
  const sanctioned = new Set([...ALLOWED_ELSEWHERE.keys()].map((path) => path.toLowerCase()));
  return treeListing(ref, cwd)
    .map((row) => row.path)
    .filter((path) => {
      if (!AUDIO.test(path)) return false;
      const lower = path.toLowerCase();
      return !allow.has(lower) && !sanctioned.has(lower);
    })
    .sort();
}

/**
 * A real user-profile path names one machine, whichever machine it is. The
 * operator's own values are the sharpest case, but a published tree must not
 * carry anybody's home directory, so the shape is judged too -- the same way
 * the artifact gate judges it.
 *
 * Excluded, because they name no one: the Windows built-in profiles, and the
 * placeholder names documentation has always used for an example user.
 */
const WINDOWS_BUILTIN = new Set([
  "public",
  "default",
  "default user",
  "all users",
  "wdagutilityaccount",
]);
const PLACEHOLDER_USERS = new Set([
  "test",
  "user",
  "username",
  "example",
  "you",
  "me",
  "name",
  "placeholder",
  "web_user",
  "sample",
  "sample-user",
  "someuser",
  "developer",
  "dev",
  "foo",
  "bar",
  "baz",
  "alice",
  "bob",
]);
/**
 * A drive-letter profile path, or a POSIX home path in a path context.
 *
 * The leading `(?:^|[^A-Za-z0-9_.-])` is what keeps prose out: the word
 * `recovery/home/source` is not a home directory, and a gate that reports it
 * teaches people to ignore the gate. A real path starts after a quote, a space,
 * an assignment or the start of the line.
 */
const PROFILE_PATH =
  /(?:^|[^A-Za-z0-9_.-])(?:[A-Za-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)([A-Za-z0-9_.$-]{2,})/g;

/** The account name a profile path names, or null when the path names nobody. */
export function profileAccount(value) {
  PROFILE_PATH.lastIndex = 0;
  let match;
  while ((match = PROFILE_PATH.exec(value)) !== null) {
    const account = match[1];
    // `C:\Users\...` elides the account entirely; a name of dots names nobody.
    if (!/[A-Za-z0-9]/.test(account)) continue;
    const lower = account.toLowerCase();
    if (WINDOWS_BUILTIN.has(lower)) continue;
    // `C:\Users\developer.zcode\...` is the example path with a separator
    // missing; judge the label, not the run-on segment.
    const label = lower.split(".")[0];
    if (PLACEHOLDER_USERS.has(lower) || PLACEHOLDER_USERS.has(label)) continue;
    // The privacy gates' own synthetic canaries name nobody by construction.
    if (lower.startsWith("canary-")) continue;
    return account;
  }
  return null;
}

/**
 * Paths whose whole purpose is to contain example paths. The artifact gate
 * already reasons this way about vendored code ("they contain example paths by
 * design and say nothing about this build"), and the same is true of a test
 * fixture: a `Users/example` path is a shape being exercised, not a machine
 * being named. The operator's OWN values are still refused everywhere, so this
 * exclusion cannot hide a real leak.
 */
const EXAMPLE_PATH_SURFACE = [
  // This gate has to quote the shape it refuses. Its own docstrings illustrate a
  // fixture path and a POSIX home path; without this entry the gate refuses the
  // file that implements it and therefore refuses every push carrying the gate.
  "/scripts/audio/verify-published-audio.mjs",
  "/test/",
  "/tests/",
  ".test.",
  ".spec.",
  "/browser-use-plugin/skills/",
  "/__fixtures__/",
  "/fixtures/",
];

function isExampleSurface(path) {
  const lowered = `/${path}`.replaceAll("\\", "/").toLowerCase();
  return EXAMPLE_PATH_SURFACE.some((part) => lowered.includes(part));
}

/** The host paths this machine must never publish, derived, never embedded. */
export function identityRules() {
  const roots = new Set();
  const home = homedir();
  if (home && home.length > 4) {
    roots.add(home);
    roots.add(home.replaceAll("\\", "/"));
    roots.add(home.replaceAll("/", "\\"));
  }
  let login = "";
  try {
    login = userInfo().username ?? "";
  } catch {
    login = "";
  }
  return { roots: [...roots], login };
}

/**
 * Files in the commit that name this machine or this person.
 *
 * Two questions, because they catch different leaks. The account shape catches
 * a pasted profile path from any machine. The derived rules catch this
 * machine's own home directory and login name in whichever spelling a file
 * happens to use, which is what a copy-pasted command line looks like.
 */
export function identityFiles(ref, cwd = process.cwd()) {
  const { roots, login } = identityRules();
  const found = new Set();
  const hits = (args) => {
    try {
      return git(["grep", "-n", "-I", ...args, ref, "--", "."], cwd)
        .split("\n")
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  /** `git grep` prints `<ref>:<path>:<line>:<content>`; report the path only. */
  const splitHit = (line) => {
    const first = line.indexOf(":");
    const second = line.indexOf(":", first + 1);
    if (first < 0 || second < 0) return null;
    return { path: line.slice(first + 1, second), content: line.slice(second + 1) };
  };
  const add = (line) => {
    const hit = splitHit(line);
    if (hit) found.add(hit.path);
  };

  // A profile path of any account, in either separator spelling. Test fixtures
  // and vendored skill trees are exempt: they carry example paths by design.
  for (const line of hits(["-E", "[\\\\/]Users[\\\\/]|/home/"])) {
    const hit = splitHit(line);
    if (!hit || isExampleSurface(hit.path) || !profileAccount(hit.content)) continue;
    found.add(hit.path);
  }

  // A `file:///` URL to a local drive, unless it illustrates the form of a path.
  // The example-surface exemption matches the profile-path rule above: a test
  // fixture has to spell the shape it refuses, and this rule would otherwise
  // refuse the gate's own tests for containing what they prove.
  for (const line of hits(["-E", "file:///[A-Za-z]:/"])) {
    const hit = splitHit(line);
    if (!hit || isExampleSurface(hit.path)) continue;
    const match = /file:\/\/\/[A-Za-z]:\/([^\s"'`)<>]*)/.exec(hit.content);
    if (!match || placeholderPath(match[1])) continue;
    found.add(hit.path);
  }

  // This machine's own home directory, whatever spelling the file uses. A path
  // embedded in source is escaped (`"V:\\\\dir"`), so every escape layer is
  // searched; this rule is absolute and the example-surface exemption does not
  // apply to it, because these values name this machine and nothing else.
  for (const root of roots) {
    for (const spelling of new Set([
      root,
      root.replaceAll("\\", "/"),
      root.replaceAll("\\", "\\\\"),
      root.replaceAll("\\", "\\\\").replaceAll("/", "\\/"),
    ])) {
      for (const line of hits(["-F", "-e", spelling])) add(line);
    }
  }

  // This machine's login name in an identity position (`.../Users/<name>`, `<name>@`).
  if (login.length >= 4 && login.toLowerCase() !== "user") {
    const escaped = login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const pattern of [
      `[\\\\/]Users[\\\\/]${escaped}\\b`,
      `[\\\\/]home[\\\\/]${escaped}\\b`,
      `${escaped}@`,
    ]) {
      for (const line of hits(["-E", pattern])) add(line);
    }
  }
  return [...found].sort();
}

/** Both rules for one commit. */
export function inspect(ref, cwd = process.cwd()) {
  return {
    ref,
    audio: unauthorizedAudio(ref, cwd),
    identity: identityFiles(ref, cwd),
  };
}

/**
 * Push-range commits, newest last. Capped: a first push of a long branch is not
 * the leak this gate exists for, and walking thousands of trees at push time
 * would teach people to bypass the hook.
 */
export function rangeCommits(local, remote, cwd = process.cwd()) {
  if (!remote || /^0+$/.test(remote)) return [local];
  let out = "";
  try {
    out = git(["rev-list", "--no-merges", `${remote}..${local}`], cwd);
  } catch {
    return [local];
  }
  const commits = out.split("\n").filter(Boolean);
  if (commits.length === 0) return [local];
  if (commits.length > 50) return [local];
  return commits;
}

function isZero(sha) {
  return /^0+$/.test(sha ?? "");
}

function readDesired(stream) {
  const refs = [];
  for (const line of stream.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    if (isZero(localSha)) continue; // a deletion publishes nothing
    refs.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return refs;
}

function report(result, json) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const row of result.rows) {
    if (row.audio.length) {
      console.error(
        `pre-push: REFUSED: ${row.ref} carries ${row.audio.length} audio file(s) the manifest does not name`,
      );
      for (const path of row.audio.slice(0, 5)) console.error(`pre-push:   ${path}`);
      if (row.audio.length > 5) console.error(`pre-push:   ... and ${row.audio.length - 5} more`);
      console.error(
        "pre-push: the operator's library belongs in customization/sounds, outside every published tree",
      );
    }
    if (row.identity.length) {
      console.error(`pre-push: REFUSED: ${row.ref} carries ${row.identity.length} host path file(s)`);
      for (const path of row.identity.slice(0, 5)) console.error(`pre-push:   ${path}`);
      console.error("pre-push: resolve the paths at run time instead of committing this machine's layout");
    }
  }
  if (result.ok) console.log(`PASS: ${result.rows.length} pushed tip(s) clean`);
}

export function main(argv = process.argv.slice(2), stdin = "") {
  const json = argv.includes("--json");
  const desired = argv.includes("--desired");
  let refs = [];
  if (desired) {
    refs = readDesired(stdin).map((row) => rangeCommits(row.localSha, row.remoteSha));
  } else {
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === "--ref") refs.push([argv[i + 1]]);
    }
  }
  refs = [...new Set(refs.flat().filter(Boolean))];
  if (refs.length === 0) {
    // Nothing to publish is not a failure: a tag delete or a dry run lands here.
    if (json) console.log(JSON.stringify({ ok: true, rows: [] }, null, 2));
    return 0;
  }
  let rows;
  try {
    rows = refs.map((ref) => inspect(ref));
  } catch (error) {
    console.error(`pre-push: cannot read the pushed commit: ${error.message}`);
    return 2;
  }
  const ok = rows.every((row) => row.audio.length === 0 && row.identity.length === 0);
  report({ ok, rows }, json);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let stdin = "";
  if (process.argv.includes("--desired")) {
    stdin = await new Promise((resolve) => {
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => (buffer += chunk));
      process.stdin.on("end", () => resolve(buffer));
      process.stdin.on("error", () => resolve(buffer));
    });
  }
  process.exit(main(process.argv.slice(2), stdin));
}
