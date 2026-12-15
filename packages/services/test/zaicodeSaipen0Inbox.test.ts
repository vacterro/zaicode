import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deliverSaipen0Handoff,
  saipen0HandoffSlug,
  saipen0HandoffStem,
  saipen0HandoffTitle,
} from "../src/zaicode/zaicodeSaipen0Inbox.js";

/**
 * The SAIPEN 0.0.1 handoff inbox writer (`audit/ingest/`).
 *
 * The dangerous directions are replacing a file the receiver still needs and
 * handing over half a file. The delivered bytes are verbatim, the temp name
 * never survives, and an existing waiting/taken/archived name is skipped.
 */

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-saipen0-inbox-"));
  mkdirSync(join(dir, "audit", "ingest"), { recursive: true });
  mkdirSync(join(dir, "audit", "archive"), { recursive: true });
  return dir;
}

const AT = new Date("2026-12-15T22:31:26Z");

test("1. delivery writes the audit verbatim into audit/ingest under a new name", () => {
  const dir = project();
  try {
    const text = "<!-- saipen-audit-envelope\n-->\n# Audit\n\nbody\n";
    const result = deliverSaipen0Handoff({
      projectPath: dir,
      text,
      title: "Audit CORE",
      at: AT,
      pid: 1234,
    });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-audit-core");
    assert.equal(result.ok ? result.rel : "", "audit/ingest/20261215-223126-audit-core.md");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-core.md"), "utf8"), text);
    const leftovers = readdirSync(join(dir, "audit", "ingest")).filter((n) => n.startsWith(".saipen-"));
    assert.deepEqual(leftovers, [], "the temporary dot-name is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. a second delivery at the same instant gets -2 and never replaces the first", () => {
  const dir = project();
  try {
    const first = deliverSaipen0Handoff({ projectPath: dir, text: "first body\n", title: "audit", at: AT });
    const second = deliverSaipen0Handoff({ projectPath: dir, text: "second body\n", title: "audit", at: AT });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.ok ? second.name : "", "20261215-223126-audit-2");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit.md"), "utf8"), "first body\n");
    assert.equal(readFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-2.md"), "utf8"), "second body\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. archived and taken names are never reused", () => {
  const dir = project();
  try {
    writeFileSync(join(dir, "audit", "archive", "20261215-223126-audit.md"), "archived");
    writeFileSync(join(dir, "audit", "ingest", "20261215-223126-audit-2.taken.md"), "taken");
    const result = deliverSaipen0Handoff({ projectPath: dir, text: "new\n", title: "audit", at: AT });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-audit-3");
    assert.equal(readFileSync(join(dir, "audit", "archive", "20261215-223126-audit.md"), "utf8"), "archived");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. an empty handoff and a missing project are refused, not written", () => {
  const dir = project();
  try {
    const empty = deliverSaipen0Handoff({ projectPath: dir, text: "  \n", title: "x", at: AT });
    assert.equal(empty.ok, false);
    assert.equal(empty.ok ? "" : empty.code, "EMPTY_HANDOFF");
    assert.equal(existsSync(join(dir, "audit", "ingest", "20261215-223126-x.md")), false);

    const missing = deliverSaipen0Handoff({ projectPath: join(dir, "nope"), text: "x", title: "x", at: AT });
    assert.equal(missing.ok, false);
    assert.equal(missing.ok ? "" : missing.code, "NOT_A_PROJECT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. title is the first non-empty line without heading marks; slug is lowercase ASCII up to 48", () => {
  assert.equal(saipen0HandoffTitle("\n## Audit CORE!!\nrest"), "Audit CORE!!");
  assert.equal(saipen0HandoffSlug("Audit CORE!!"), "audit-core");
  assert.equal(saipen0HandoffSlug("---"), "handoff");
  assert.equal(saipen0HandoffSlug("привет мир"), "handoff");
  assert.equal(saipen0HandoffSlug("a".repeat(80)).length, 48);
  assert.equal(
    saipen0HandoffStem("# SAIHANDOFF — ZAICODE audit", undefined, AT),
    "20261215-223126-saihandoff-zaicode-audit",
  );
});

test("6. the default title comes from the text itself", () => {
  const dir = project();
  try {
    const result = deliverSaipen0Handoff({ projectPath: dir, text: "\n# My Audit\nbody", at: AT });
    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.name : "", "20261215-223126-my-audit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
