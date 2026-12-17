import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZaicodeResourceLeaseManager,
  canonicalResourceScopePath,
} from "../src/zaicode/zaicodeDirectorResourceLease.js";

/**
 * Director resource leases: atomic per-resource ownership of the paths a
 * repair worker may write, so two workers never mutate the same file.
 */

const AT = "2026-12-13T15:30:00.000Z";

test("§4 P0 (T-2329 §8): atomic per-resource leases prevent duplicate mutation ownership, parallelize disjoint scopes with no artificial ceiling, and fence interrupted/replaced workers", async (t) => {
  const storeRoot = mkdtempSync(join(tmpdir(), "zcode-rlease-"));
  const wsDir = mkdtempSync(join(tmpdir(), "zcode-rlease-ws-"));
  t.after(() => {
    rmSync(storeRoot, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  });

  const mgr = new ZaicodeResourceLeaseManager(storeRoot);

  // 1. Canonical path identity matches SAIPEN T-2329 §8
  assert.equal(canonicalResourceScopePath("src/../Cargo.lock"), process.platform === "win32" ? "cargo.lock" : "Cargo.lock");
  assert.equal(canonicalResourceScopePath("../escape.ts"), null);
  assert.equal(canonicalResourceScopePath("/abs/path.ts"), null);
  assert.equal(canonicalResourceScopePath("C:\\abs\\path.ts"), null);

  // 2. Acquire lease on Cargo.lock for worker-1, then verify T-2329 §8 alias `src/../Cargo.lock` is REFUSED
  const l1 = await mgr.acquire({
    ownerId: "T-1:worker-1",
    laneKind: "repair_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    ticketId: "T-1",
    sessionId: "sess-1",
    writePaths: ["Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(l1.acquired, true);

  const l2Alias = await mgr.acquire({
    ownerId: "T-1:worker-2", // same ticket, distinct worker!
    laneKind: "repair_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    ticketId: "T-1",
    sessionId: "sess-2",
    writePaths: ["src/../Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(l2Alias.acquired, false);
  if (!l2Alias.acquired) assert.equal(l2Alias.code, "RESOURCE_CONFLICT");

  // 3. Reject escaping / absolute paths
  const badPath = await mgr.acquire({
    ownerId: "T-2:worker-bad",
    laneKind: "executor_worker",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["../outside.txt"],
    nowIso: AT,
  });
  assert.equal(badPath.acquired, false);
  if (!badPath.acquired) assert.equal(badPath.code, "INVALID_RESOURCE_PATH");

  // 4. Parallelize 6 independent workers on disjoint scopes (no artificial 4-ticket/4-wave ceiling!)
  const parallelLeases = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      mgr.acquire({
        ownerId: `parallel-worker-${i}`,
        laneKind: "executor_worker",
        workspaceKey: "wk",
        workspacePath: wsDir,
        ticketId: `T-10${i}`,
        writePaths: [`src/module-${i}/index.ts`],
        nowIso: AT,
      }),
    ),
  );
  assert.equal(
    parallelLeases.every((r) => r.acquired),
    true,
    "all 6 disjoint workers acquire simultaneously with zero artificial ceiling",
  );

  // 5. Ancestor directory conflict vs child file
  const ancestorConflict = await mgr.acquire({
    ownerId: "director-lane-2",
    laneKind: "director_lane",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["src/module-0"],
    nowIso: AT,
  });
  assert.equal(ancestorConflict.acquired, false);

  // 6. Concurrent publication conflicts with active verification/mutation
  const pubConflict = await mgr.acquire({
    ownerId: "publisher-1",
    laneKind: "publication",
    workspaceKey: "wk",
    workspacePath: wsDir,
    writePaths: ["src/module-0/index.ts"],
    nowIso: AT,
  });
  assert.equal(pubConflict.acquired, false);

  // 7. Interruption recovery / session replacement fences old owner's generation
  if (!l1.acquired) throw new Error("unreachable");
  const replaced = await mgr.replaceOwner({
    workspacePath: wsDir,
    workspaceKey: "wk",
    previousSessionId: "sess-1",
    reason: "provider interruption recovery",
    newOwnerId: "T-1:worker-1-recovered",
    newSessionId: "sess-1-new",
    laneKind: "repair_worker",
    ticketId: "T-1",
    writePaths: ["Cargo.lock"],
    nowIso: AT,
  });
  assert.equal(replaced.fencedCount, 1);
  assert.equal(replaced.result.acquired, true);
  const oldStillValid = await mgr.verifyOwnership(
    l1.lease.leaseId,
    "T-1:worker-1",
    l1.lease.fencingGeneration,
    AT,
  );
  assert.equal(oldStillValid.valid, false, "returning interrupted worker is fenced out");
});
