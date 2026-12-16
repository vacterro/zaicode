import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isLegacySaipenProject, locateSaipenStore, type SaipenStoreOptions } from "../src/node/saipenStore.js";

/**
 * The one classifier (`saipenStore`) against the SAIPEN binary itself, on every
 * layout the release must handle: fresh canonical (`saipen init`), transitional,
 * unmarked 8.x history, both, parallel, damaged markers, plain, and nested
 * workspaces. Both must name the same store, or both refuse a damaged one.
 *
 * The release acceptance names the binary the candidate ships in
 * SAIPEN0_TEST_EXE and sets SAIPEN0_TEST_REQUIRED=1: then a missing binary fails
 * instead of skipping, because a skipped acceptance test is not a pass.
 */
const EXE = process.env.SAIPEN0_TEST_EXE || join(homedir(), ".saipen0", "bin", process.platform === "win32" ? "saipen.exe" : "saipen");
const required = process.env.SAIPEN0_TEST_REQUIRED === "1";
const skip = existsSync(EXE) || required ? false : `SAIPEN 0.x binary not found at ${EXE}`;

interface BinaryView {
  ok: boolean;
  present?: boolean;
  layout?: string | null;
  store?: string | null;
  error?: string;
}

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "saipen-parity-")));
  const home = join(root, "home");
  mkdirSync(home);
  const env = { ...process.env, SAIPEN0_HOME: home, USERPROFILE: home, HOME: home };
  const options: SaipenStoreOptions = { env: { SAIPEN0_HOME: home, USERPROFILE: home, HOME: home } };
  const saipen = (cwd: string, args: string[]): string =>
    execFileSync(EXE, args, { cwd, env, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const view = (cwd: string): BinaryView => {
    try {
      const json = JSON.parse(saipen(cwd, ["json"])) as { present: boolean; layout?: string; store?: string };
      return { ok: true, present: json.present, layout: json.layout ?? null, store: json.store ?? null };
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      return { ok: false, error: stderr };
    }
  };
  const dir = (...parts: string[]) => {
    const path = join(root, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const legacy = (path: string) => writeFileSync(join(dir(path, ".saipen"), "STATE.md"), 'saipen_home: "C:/retired"\n');
  return { root, options, saipen, view, dir, legacy, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && resolve(a).toLowerCase() === resolve(b).toLowerCase();

test("the SAIPEN binary under test reads canonical stores (not an outdated 0.0.1 build)", { skip }, () => {
  const w = world();
  try {
    const project = w.dir("probe");
    writeFileSync(join(w.dir("probe", ".saipen"), "format"), "saipen-rebirth 1\n");
    const view = w.view(project);
    assert.ok(view.ok, `saipen json failed: ${view.error}`);
    assert.equal(view.layout, "canonical", `${EXE} does not report canonical stores: it is an outdated build`);
  } finally {
    w.dispose();
  }
});

test("classifier and binary name the same store on every release layout", { skip }, () => {
  const w = world();
  try {
    const cases: Array<{ name: string; cwd: string; layout: string | null }> = [];
    const add = (name: string, cwd: string, layout: string | null) => cases.push({ name, cwd, layout });

    add("plain project, no memory", w.dir("plain"), null);
    const fresh = w.dir("fresh");
    w.saipen(fresh, ["init"]);
    add("fresh canonical .saipen/ from saipen init", fresh, "canonical");
    w.dir("transitional", ".saipen0");
    add("transitional .saipen0/", join(w.root, "transitional"), "transitional");
    w.legacy("history");
    add("unmarked historical .saipen/ (8.x only)", join(w.root, "history"), null);
    w.legacy("both");
    w.saipen(join(w.root, "both"), ["init"]);
    add("both: 8.x .saipen/ beside .saipen0/ from saipen init", join(w.root, "both"), "both");
    writeFileSync(join(w.dir("parallel", ".saipen"), "format"), "saipen-rebirth 1\n");
    w.dir("parallel", ".saipen0");
    add("parallel: canonical plus a stray .saipen0/", join(w.root, "parallel"), "parallel");
    writeFileSync(join(w.dir("bom", ".saipen"), "format"), "\uFEFFsaipen-rebirth 1\r\n");
    add("canonical marker with BOM and CRLF", join(w.root, "bom"), "canonical");
    writeFileSync(join(w.dir("damaged", ".saipen"), "format"), "saipen-rebirth 9\n");
    add("damaged: another format", join(w.root, "damaged"), "damaged");
    w.dir("damaged-dir", ".saipen", "format");
    add("damaged: format is a folder", join(w.root, "damaged-dir"), "damaged");
    add("nested workspace below a canonical store", w.dir("fresh", "packages", "app"), "canonical");
    w.legacy(join("fresh", "old"));
    add("8.x history nested in a canonical store", join(w.root, "fresh", "old"), "canonical");
    w.dir("fresh", "inner", ".saipen0");
    add("transitional store nested in a canonical one", join(w.root, "fresh", "inner"), "transitional");
    add("nested folder below damaged: the walk stops", w.dir("damaged", "src"), "damaged");
    add("plain folder below 8.x history", w.dir("history", "src"), null);

    for (const c of cases) {
      const located = locateSaipenStore(c.cwd, w.options);
      const binary = w.view(c.cwd);
      assert.equal(located?.layout ?? null, c.layout, `${c.name}: classifier says ${located?.layout ?? "none"}`);
      if (c.layout === "damaged") {
        assert.equal(binary.ok, false, `${c.name}: the binary accepted a damaged store`);
        assert.match(binary.error ?? "", /damaged SAIPEN store/, c.name);
        continue;
      }
      assert.ok(binary.ok, `${c.name}: saipen json failed: ${binary.error}`);
      if (c.layout === null) {
        assert.equal(binary.present, false, `${c.name}: the binary found a store`);
        continue;
      }
      assert.equal(binary.present, true, `${c.name}: the binary found no store`);
      assert.equal(binary.layout, c.layout, `${c.name}: binary layout`);
      assert.ok(same(binary.store, located?.store), `${c.name}: binary store ${binary.store} vs classifier ${located?.store}`);
    }
    // Never classify a REBIRTH store as legacy: only the 8.x-only project is legacy.
    assert.equal(isLegacySaipenProject(join(w.root, "history"), w.options), true);
    for (const name of ["fresh", "both", "parallel", "bom", join("fresh", "old")]) {
      assert.equal(isLegacySaipenProject(join(w.root, name), w.options), false, `${name} classified legacy`);
    }
  } finally {
    w.dispose();
  }
});
