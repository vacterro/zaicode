// Disposable SAIPEN 0.x for the packaged-app drivers.
//
// A copy of the installed 0.x binary goes into a throw-away home inside the
// driver's profile, and SAIPEN's own CLI creates the fixture project's store.
// The app is pointed at that home with SAIPEN0_HOME, so neither the driver nor
// the app reads or writes the operator's SAIPEN.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SAIPEN0_NAME = process.platform === "win32" ? "saipen.exe" : "saipen";

/** The throw-away SAIPEN 0.x home of a driver profile (pass it as SAIPEN0_HOME). */
function saipen0FixtureHome(profile) {
  return path.join(profile, "fixture-saipen0");
}

/** The installed 0.x binary to copy: SAIPEN0_TEST_EXE, else the user's SAIPEN home. */
function saipen0Source(env = process.env) {
  const userHome = env.USERPROFILE || os.homedir();
  const source = [
    env.SAIPEN0_TEST_EXE,
    path.join(userHome, ".saipen", "bin", SAIPEN0_NAME),
    path.join(userHome, ".saipen0", "bin", SAIPEN0_NAME),
  ].find((candidate) => candidate && fs.existsSync(candidate));
  if (!source) throw new Error("the SAIPEN 0.x binary is required: set SAIPEN0_TEST_EXE");
  return source;
}

/**
 * Copy the binary into the profile's fixture home and create a store in
 * `project` with `saipen init`. `goal` records one goal; `done` closes it with
 * that evidence statement.
 */
function installSaipen0Fixture({ profile, project, goal, done }) {
  const home = saipen0FixtureHome(profile);
  const exe = path.join(home, "bin", SAIPEN0_NAME);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.copyFileSync(saipen0Source(), exe);
  const env = { ...process.env, SAIPEN0_HOME: home, USERPROFILE: profile, HOME: profile };
  const run = (...args) => execFileSync(exe, args, { cwd: project, env, windowsHide: true, stdio: "pipe" });
  run("init");
  if (goal) run("goal", "set", goal);
  if (goal && done) run("goal", "done", "--evidence", done);
  return { home, exe, store: path.join(project, ".saipen") };
}

module.exports = { installSaipen0Fixture, saipen0FixtureHome };
