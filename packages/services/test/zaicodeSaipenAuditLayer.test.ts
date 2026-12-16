import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readSaipenAuditLayer,
  zaicodeSaipenLayerPhase,
} from "../src/zaicode/zaicodeSaipenAuditLayer.js";

/**
 * The audit-layer reader: how the autopilot learns that the executor owning a
 * published audit has finished with it.
 *
 * The dangerous direction is leniency. "Closed" unlocks a fresh audit, and a
 * fresh audit on unchanged bytes would let the campaign converge on a repair
 * nobody made. So every ambiguous answer -- a failed launcher, unparsable JSON,
 * a layer missing from all lists -- is asserted to be NOT closed.
 */

const LAYER = "audit/1.md";

test("1. a pending layer is committed but not yet anybody's Work", () => {
  const answer = {
    ok: true,
    pending: [{ path: LAYER, state: "NEW", work: null }],
  };
  const mapped = zaicodeSaipenLayerPhase(answer, LAYER);
  assert.equal(mapped.phase, "pending");
  assert.equal(mapped.workRef, null);
});

test("2. an active layer reports the Work that owns it", () => {
  const answer = {
    ok: true,
    pending: [{ path: LAYER, state: "ACTIVE", work: "T-900" }],
  };
  const mapped = zaicodeSaipenLayerPhase(answer, LAYER);
  assert.equal(mapped.phase, "working");
  assert.equal(mapped.workRef, "T-900");
});

test("3. a closed layer is closed whether it appears in pending or only in the cleanup list", () => {
  const fromPending = zaicodeSaipenLayerPhase(
    { ok: true, pending: [{ path: LAYER, state: "CLOSED_PENDING_DELETE", work: "T-900" }] },
    LAYER,
  );
  assert.equal(fromPending.phase, "closed");

  const fromCleanup = zaicodeSaipenLayerPhase({ ok: true, closed_pending_delete: [LAYER] }, LAYER);
  assert.equal(fromCleanup.phase, "closed");
});

test("4. a consumed layer is closed through its orphan record", () => {
  const mapped = zaicodeSaipenLayerPhase(
    { ok: true, orphans: [{ rel: LAYER, state: "DELETED", linked_work: "T-900" }] },
    LAYER,
  );
  assert.equal(mapped.phase, "closed");
  assert.equal(mapped.workRef, "T-900", "a consumed layer still names the Work that closed it");
  assert.match(mapped.detail, /consumed/);
});

test("5. a layer in no list at all is unknown, never closed", () => {
  const mapped = zaicodeSaipenLayerPhase({ ok: true, pending: [] }, LAYER);
  assert.equal(mapped.phase, "unknown");
});

test("6. an orphan that was NOT deleted does not prove closure", () => {
  const mapped = zaicodeSaipenLayerPhase(
    { ok: true, orphans: [{ rel: LAYER, state: "ORPHANED", linked_work: null }] },
    LAYER,
  );
  assert.equal(mapped.phase, "unknown");
});

test("7. a launcher that did not answer ok says nothing about the layer", () => {
  const mapped = zaicodeSaipenLayerPhase({ ok: false, detail: "no state" }, LAYER);
  assert.equal(mapped.phase, "unknown");
  assert.match(mapped.detail, /no state/);
});

test("8. an unrecognised layer state is unknown rather than optimistically read", () => {
  const mapped = zaicodeSaipenLayerPhase(
    { ok: true, pending: [{ path: LAYER, state: "SOMETHING_NEW", work: null }] },
    LAYER,
  );
  assert.equal(mapped.phase, "unknown");
  assert.match(mapped.detail, /recognized|unrecognized/);
});

test("9. a project with no SAIPEN at all is unknown, and never closed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-layer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const observation = await readSaipenAuditLayer(root, LAYER, "git:aaa:1111", "2026-10-24T00:00:00.000Z", {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runStatus: async () => {
      throw new Error("the launcher must not be consulted for an ungoverned project");
    },
  });
  assert.equal(observation.phase, "unknown");
  assert.equal(observation.sourceIdentity, "git:aaa:1111", "the identity read is preserved verbatim");
});

test("10. a launcher failure is unknown, and the observation keeps the identity it was handed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-layer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".saipen"), { recursive: true });
  const observation = await readSaipenAuditLayer(root, LAYER, "git:bbb:2222", "2026-10-24T00:00:00.000Z", {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runStatus: async () => {
      throw new Error("launcher exploded");
    },
  });
  assert.equal(observation.phase, "unknown");
  assert.match(observation.detail, /launcher exploded/);
});

test("11. an unparsable answer is unknown, not an empty inbox read as closure", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-layer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".saipen"), { recursive: true });
  const observation = await readSaipenAuditLayer(root, LAYER, "git:ccc:3333", "2026-10-24T00:00:00.000Z", {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runStatus: async () => "not json at all",
  });
  assert.equal(observation.phase, "unknown");
});

test("12. a real answer is mapped through to the observation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-layer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".saipen"), { recursive: true });
  const observation = await readSaipenAuditLayer(root, LAYER, "git:ddd:4444", "2026-10-24T00:00:00.000Z", {
    resolveHome: async () => "/saipen",
    resolveLauncher: (home: string) => `${home}/bin/saipen.cmd`,
    runStatus: async () =>
      JSON.stringify({ ok: true, pending: [{ path: LAYER, state: "ACTIVE", work: "T-901" }] }),
  });
  assert.equal(observation.phase, "working");
  assert.equal(observation.sourceIdentity, "git:ddd:4444");
  assert.equal(observation.at, "2026-10-24T00:00:00.000Z");
});
