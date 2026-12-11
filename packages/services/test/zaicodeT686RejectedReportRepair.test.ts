import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { preserveRejectedAuditReport } from "../src/zaicode/zaicodeAuditRejectedReports.js";

/**
 * T-686 §10: a report the validator refused is evidence. The corrective attempt
 * writes the canonical report path again, so the refused bytes must be copied
 * into `rejected/` FIRST, with their own digest -- never left where the next
 * attempt would overwrite them.
 */

const AT = "2026-12-01T10:00:00.000Z";
const NAME = "proj__01_AUDIT_CORE.md";

function workspace(): { dir: string; dispose(): void } {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-rejected-"));
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test("T-686 §10: the refused report is preserved verbatim with its own digest", () => {
  const ws = workspace();
  try {
    const report = "# AUDIT CORE\nSTATUS: AUDIT_CORE: COMPLETE\n";
    writeFileSync(join(ws.dir, NAME), report, "utf8");

    const preserved = preserveRejectedAuditReport({
      campaignDir: ws.dir,
      reportFile: NAME,
      attempt: 1,
      reason: "the report does not contain a CORE-N finding",
      at: AT,
    });

    assert.ok(preserved);
    assert.equal(preserved.attempt, 1);
    assert.equal(preserved.file, `rejected/1-${NAME}`);
    assert.equal(preserved.reason, "the report does not contain a CORE-N finding");
    assert.equal(preserved.preservedAt, AT);
    assert.equal(
      preserved.sha256,
      createHash("sha256").update(report, "utf8").digest("hex"),
      "the digest names the exact refused bytes",
    );
    assert.equal(readFileSync(join(ws.dir, preserved.file), "utf8"), report);
    assert.equal(
      readFileSync(join(ws.dir, NAME), "utf8"),
      report,
      "the canonical path is untouched; the corrective attempt rewrites it",
    );

    // A second refusal preserves a distinct second artifact, never overwriting
    // the first: both attempts stay readable.
    writeFileSync(join(ws.dir, NAME), "attempt two\n", "utf8");
    const second = preserveRejectedAuditReport({
      campaignDir: ws.dir,
      reportFile: NAME,
      attempt: 2,
      reason: "still missing evidence",
      at: AT,
    });
    assert.equal(second?.file, `rejected/2-${NAME}`);
    assert.equal(readFileSync(join(ws.dir, "rejected", `1-${NAME}`), "utf8"), report);
  } finally {
    ws.dispose();
  }
});

test("T-686 §10: nothing to preserve is a null answer, not an invented artifact", () => {
  const ws = workspace();
  try {
    assert.equal(
      preserveRejectedAuditReport({ campaignDir: ws.dir, reportFile: null, attempt: 1, reason: "x", at: AT }),
      null,
    );
    assert.equal(
      preserveRejectedAuditReport({
        campaignDir: ws.dir,
        reportFile: NAME,
        attempt: 1,
        reason: "x",
        at: AT,
      }),
      null,
      "a report that never reached disk has no bytes to preserve",
    );
    mkdirSync(join(ws.dir, "nested"), { recursive: true });
    assert.equal(
      preserveRejectedAuditReport({
        campaignDir: ws.dir,
        reportFile: "../escape.md",
        attempt: 1,
        reason: "x",
        at: AT,
      }),
      null,
      "a path escaping the campaign is refused, never copied",
    );
  } finally {
    ws.dispose();
  }
});
