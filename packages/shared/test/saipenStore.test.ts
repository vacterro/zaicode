import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import test from "node:test";
import {
  isLegacySaipenProject,
  locateSaipenStore,
  nodeSaipenStoreProbe,
  saipenRebirthGoverns,
  saipenStoreLayout,
  saipenStoreProbeFromExists,
  type SaipenStoreOptions,
} from "../src/node/saipenStore.js";

/**
 * SAIPEN's "Discover" table (INTERFACE.md; store.rs `layout`/`locate`): which
 * store governs a folder. The world is confined to a temporary root so stores
 * that happen to exist above it on a machine never leak into the walk.
 */
function world(): { root: string; options: SaipenStoreOptions; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), "saipen-store-"));
  const inside = (path: string) => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const home = join(root, "home");
  mkdirSync(home);
  return {
    root,
    options: {
      env: { USERPROFILE: home, HOME: home },
      probe: {
        kind: (path) => (inside(path) ? nodeSaipenStoreProbe.kind(path) : "none"),
        readText: (path) => (inside(path) ? nodeSaipenStoreProbe.readText(path) : null),
        real: (path) => nodeSaipenStoreProbe.real(path),
      },
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

function project(root: string, name: string, shape: { legacy?: boolean; transitional?: boolean; marker?: string | "dir" }): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (shape.legacy || shape.marker !== undefined) {
    mkdirSync(join(dir, ".saipen"), { recursive: true });
    writeFileSync(join(dir, ".saipen", "STATE.md"), "saipen_home: \"C:/retired\"\n");
  }
  if (shape.marker === "dir") mkdirSync(join(dir, ".saipen", "format"));
  else if (shape.marker !== undefined) writeFileSync(join(dir, ".saipen", "format"), shape.marker);
  if (shape.transitional) mkdirSync(join(dir, ".saipen0"), { recursive: true });
  return dir;
}

test("every row of the Discover table at one folder", () => {
  const w = world();
  try {
    const layout = (dir: string) => saipenStoreLayout(dir, w.options).layout;
    assert.equal(layout(project(w.root, "plain", {})), "plain");
    assert.equal(layout(project(w.root, "legacy", { legacy: true })), "legacy");
    assert.equal(layout(project(w.root, "transitional", { transitional: true })), "transitional");
    assert.equal(layout(project(w.root, "both", { legacy: true, transitional: true })), "both");
    assert.equal(layout(project(w.root, "canonical", { marker: "saipen-rebirth 1\n" })), "canonical");
    // The first line, trimmed, after a BOM and with CRLF, as saipen reads it.
    assert.equal(layout(project(w.root, "canonical-bom", { marker: "\uFEFFsaipen-rebirth 1  \r\nnote\r\n" })), "canonical");
    assert.equal(layout(project(w.root, "parallel", { marker: "saipen-rebirth 1", transitional: true })), "parallel");

    const other = saipenStoreLayout(project(w.root, "other-format", { marker: "saipen-rebirth 2" }), w.options);
    assert.equal(other.layout, "damaged");
    assert.match(other.reason ?? "", /saipen-rebirth 2/);
    assert.equal(layout(project(w.root, "marker-dir", { marker: "dir" })), "damaged");

    const fileStore = join(w.root, "file-store");
    mkdirSync(fileStore);
    writeFileSync(join(fileStore, ".saipen"), "");
    assert.equal(layout(fileStore), "damaged");
    const fileStore0 = join(w.root, "file-store0");
    mkdirSync(fileStore0);
    writeFileSync(join(fileStore0, ".saipen0"), "");
    assert.equal(layout(fileStore0), "damaged");
  } finally {
    w.dispose();
  }
});

test("the user's SAIPEN home is never a project store", () => {
  const w = world();
  try {
    // ~/.saipen0 holds the user's journal and binaries; a project below ~ has no store of its own.
    mkdirSync(join(w.root, "home", ".saipen0", "bin"), { recursive: true });
    const below = join(w.root, "home", "code", "app");
    mkdirSync(below, { recursive: true });
    assert.equal(saipenStoreLayout(join(w.root, "home"), w.options).layout, "plain");
    assert.equal(locateSaipenStore(below, w.options), null);
    assert.equal(saipenRebirthGoverns(below, w.options), false);

    // SAIPEN0_HOME names another home: that folder is not a store either.
    const custom = project(w.root, "custom", { transitional: true });
    const options = { ...w.options, env: { ...w.options.env, SAIPEN0_HOME: join(custom, ".saipen0") } };
    assert.equal(saipenStoreLayout(custom, options).layout, "plain");
    assert.equal(saipenStoreLayout(custom, w.options).layout, "transitional");
  } finally {
    w.dispose();
  }
});

test("the nearest store at or above a folder governs it; a damaged one stops the walk", () => {
  const w = world();
  try {
    const canonical = project(w.root, "ws", { marker: "saipen-rebirth 1" });
    const nested = join(canonical, "apps", "one");
    mkdirSync(nested, { recursive: true });
    assert.deepEqual(locateSaipenStore(nested, w.options), {
      root: canonical,
      layout: "canonical",
      store: join(canonical, ".saipen"),
    });

    // An 8.x project inside a REBIRTH workspace is governed by the workspace store.
    const transitional = project(w.root, "ws0", { transitional: true });
    const legacyInside = project(transitional, "old", { legacy: true });
    assert.equal(locateSaipenStore(legacyInside, w.options)?.store, join(transitional, ".saipen0"));
    assert.equal(isLegacySaipenProject(legacyInside, w.options), false);

    // A damaged layout above: no store, and neither generation may drive the project.
    const damaged = project(w.root, "broken", { marker: "something else" });
    const below = project(damaged, "old", { legacy: true });
    const found = locateSaipenStore(below, w.options);
    assert.equal(found?.layout, "damaged");
    assert.equal(found?.store, null);
    assert.equal(saipenRebirthGoverns(below, w.options), false);
    assert.equal(isLegacySaipenProject(below, w.options), false);
  } finally {
    w.dispose();
  }
});

test("only an unmarked .saipen/ with no REBIRTH store over it is an 8.x project", () => {
  const w = world();
  try {
    assert.equal(isLegacySaipenProject(project(w.root, "legacy", { legacy: true }), w.options), true);
    assert.equal(isLegacySaipenProject(project(w.root, "both", { legacy: true, transitional: true }), w.options), false);
    assert.equal(isLegacySaipenProject(project(w.root, "canonical", { marker: "saipen-rebirth 1" }), w.options), false);
    assert.equal(isLegacySaipenProject(project(w.root, "plain", {}), w.options), false);
    assert.equal(isLegacySaipenProject("", w.options), false);
    assert.equal(saipenRebirthGoverns(join(w.root, "canonical"), w.options), true);
    assert.equal(saipenRebirthGoverns(join(w.root, "legacy"), w.options), false);
  } finally {
    w.dispose();
  }
});

test("a bare exists() world reads every present .saipen/ as unmarked", () => {
  const ws = "C:\\ws";
  const probe = saipenStoreProbeFromExists((path) => path === ws || path === `${ws}\\.saipen`);
  const options = { env: {}, probe };
  assert.equal(saipenStoreLayout(ws, options).layout, process.platform === "win32" ? "legacy" : "plain");
});
