import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  hasSaipenProjectMemory,
  resolveContinueOwner,
} from "../src/zcode-protocol-v4/commands/continue-owner.js";
import { hasSaipenProjectMemory as carrierHasSaipenProjectMemory } from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";

/**
 * SAIPEN 0.0.1 wins over the retired 8.x protocol: a project that carries a
 * `.saipen0/` store is NOT an 8.x SAIPEN project, even when an old `.saipen/`
 * folder still lies next to it. The 8.x continue owner and the 8.x operator
 * carrier therefore stand down; the 0.x per-project `saipen hook claude` hooks
 * and `saipen json` drive it instead.
 */
function projectWith(dirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-saipen0-winner-"));
  for (const name of dirs) mkdirSync(join(dir, name), { recursive: true });
  return dir;
}

test("8.x SAIPEN memory is recognized only when no .saipen0/ store exists", () => {
  const legacy = projectWith([".saipen"]);
  const zero = projectWith([".saipen0"]);
  const both = projectWith([".saipen", ".saipen0"]);
  const plain = projectWith([]);
  try {
    assert.equal(hasSaipenProjectMemory(legacy), true);
    assert.equal(carrierHasSaipenProjectMemory(legacy), true);
    assert.equal(hasSaipenProjectMemory(zero), false);
    assert.equal(carrierHasSaipenProjectMemory(zero), false);
    assert.equal(hasSaipenProjectMemory(both), false, "0.x wins over the old 8.x folder");
    assert.equal(carrierHasSaipenProjectMemory(both), false);
    assert.equal(hasSaipenProjectMemory(plain), false);
    assert.equal(carrierHasSaipenProjectMemory(plain), false);
    assert.equal(hasSaipenProjectMemory(""), false);
  } finally {
    for (const dir of [legacy, zero, both, plain]) rmSync(dir, { recursive: true, force: true });
  }
});

test("the 8.x continue owner yields to a 0.0.1 project", () => {
  const both = projectWith([".saipen", ".saipen0"]);
  const legacy = projectWith([".saipen"]);
  try {
    assert.equal(
      resolveContinueOwner({ sessionGoalContinuable: false, saipenProject: hasSaipenProjectMemory(both) }),
      "none",
    );
    assert.equal(
      resolveContinueOwner({ sessionGoalContinuable: false, saipenProject: hasSaipenProjectMemory(legacy) }),
      "saipen-project",
    );
  } finally {
    for (const dir of [both, legacy]) rmSync(dir, { recursive: true, force: true });
  }
});
