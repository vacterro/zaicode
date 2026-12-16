import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { readZaicodeSharedLimits } from "../src/main/zaicodeSharedLimits.js";

// Every temp folder a test makes is removed when the file's tests end.
const scratchDirs: string[] = [];
function scratch(dir: string): string {
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// T-371: the desktop's read side of the shared LIMISAW document. Hermetic:
// synthetic files only, no vendor call, no credential.

const NOW = 1_760_000_000;

function snapshot(accounts: readonly unknown[]): string {
  const dir = scratch(mkdtempSync(join(tmpdir(), "zcode-shared-limits-")));
  const path = join(dir, "snapshot.json");
  writeFileSync(
    path,
    JSON.stringify({
      schema: "sai.limits/snapshot/1",
      producer: "LIMISAW",
      producer_version: "0.0.11",
      checked_at_epoch: NOW,
      accounts,
    }),
    "utf8",
  );
  return path;
}

test("the producer's typed facts reach the renderer unchanged", () => {
  const path = snapshot([
    {
      key: "commandcode/cc-id-1",
      provider: "commandcode",
      provider_label: "CommandCode",
      name: "CommandCode",
      plan: "GOAT",
      source_id: "cc-id-1",
      status: "RATE_LIMITED",
      ok: false,
      carried: true,
      carried_note: "last good 10:00",
      error: "429",
      verified_identity: "cc-id-1",
      windows: [
        { key: "five_hour", label: "5h", group: "", available: true, remaining: 89, reset_epoch: NOW + 3600 },
        { key: "monthly", label: "month", group: "", available: false, remaining: 0 },
      ],
    },
    {
      key: "opencode-go/oc-key-1",
      provider: "opencode-go",
      provider_label: "OpenCode Go",
      name: "my-local-key",
      source_id: "oc-key-1",
      status: "OK",
      ok: true,
      verified_identity: "",
      windows: [{ key: "five_hour", label: "5h", group: "", available: true, remaining: 44 }],
    },
  ]);
  const result = readZaicodeSharedLimits({ path });
  assert.equal(result.state, "ok");
  if (result.state !== "ok") return;
  assert.equal(result.checkedAtEpoch, NOW);
  assert.equal(result.accounts.length, 2);
  const [cc, oc] = result.accounts;
  assert.equal(cc?.plan, "GOAT");
  assert.equal(cc?.status, "RATE_LIMITED");
  assert.equal(cc?.carried, true);
  assert.equal(cc?.carriedNote, "last good 10:00");
  assert.equal(cc?.verifiedIdentity, true);
  assert.equal(cc?.windows[0]?.remainingPercent, 89);
  // An unavailable window has NO percentage: the renderer must draw N/A.
  assert.equal(cc?.windows[1]?.available, false);
  assert.equal(cc?.windows[1]?.remainingPercent, null);
  assert.equal(oc?.verifiedIdentity, false, "a local key name is never a verified identity");
});

test("a missing document is absent, not an error", () => {
  const result = readZaicodeSharedLimits({ path: join(tmpdir(), "zcode-no-such-limits", "snapshot.json") });
  assert.deepEqual(result, { state: "absent" });
});

test("another schema is refused instead of guessed at", () => {
  const dir = scratch(mkdtempSync(join(tmpdir(), "zcode-shared-limits-")));
  const path = join(dir, "snapshot.json");
  writeFileSync(path, JSON.stringify({ schema: "other/1", accounts: [] }), "utf8");
  const result = readZaicodeSharedLimits({ path });
  assert.equal(result.state, "invalid");
  if (result.state === "invalid") assert.equal(result.detail, "schema_mismatch");
});
