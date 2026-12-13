import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  migrateLegacyZcodeStorage,
  resolveZaicodeSessionsDbPath,
  resolveZaicodeSettingsFile,
  ZAICODE_MIGRATION_MARKER,
} from "../src/zaicode/zaicodeStorageMigration.js";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "zaicode-t816-migration-"));
}

test("T-816: fresh install uses .zaicode paths and never creates .zcode", () => {
  const home = tempHome();
  try {
    const res = migrateLegacyZcodeStorage(home);
    assert.equal(res.status, "fresh_install");
    assert.equal(existsSync(join(home, ".zcode")), false, "never creates .zcode on fresh install");
    assert.equal(resolveZaicodeSettingsFile(home, true), join(home, ".zaicode", "v2", "setting.json"));
    assert.equal(
      resolveZaicodeSessionsDbPath(home, true),
      join(home, ".zaicode", "cli", "db", "db.sqlite"),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T-816: legacy .zcode migrates cleanly to .zaicode, preserves rollback copy, and is idempotent", () => {
  const home = tempHome();
  try {
    mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
    mkdirSync(join(home, ".zcode", "cli", "db"), { recursive: true });
    writeFileSync(join(home, ".zcode", "v2", "setting.json"), '{"theme":"golden"}');
    writeFileSync(join(home, ".zcode", "v2", "credentials.json"), '{"provider":"ok"}');
    writeFileSync(join(home, ".zcode", "cli", "db", "db.sqlite"), "sqlite-bytes");

    const first = migrateLegacyZcodeStorage(home);
    assert.equal(first.status, "migrated");
    assert.equal(first.copiedFiles, 3);
    assert.equal(readFileSync(join(home, ".zaicode", "v2", "setting.json"), "utf8"), '{"theme":"golden"}');
    assert.equal(readFileSync(join(home, ".zaicode", "v2", "credentials.json"), "utf8"), '{"provider":"ok"}');
    assert.equal(readFileSync(join(home, ".zaicode", "cli", "db", "db.sqlite"), "utf8"), "sqlite-bytes");
    assert.equal(existsSync(join(home, ".zaicode", ZAICODE_MIGRATION_MARKER)), true);
    assert.equal(existsSync(join(home, ".zcode", "v2", "setting.json")), true, "legacy copy preserved for rollback");

    // Precedence now resolves strictly to .zaicode
    assert.equal(resolveZaicodeSettingsFile(home, true), join(home, ".zaicode", "v2", "setting.json"));
    assert.equal(
      resolveZaicodeSessionsDbPath(home, true),
      join(home, ".zaicode", "cli", "db", "db.sqlite"),
    );

    // Idempotency: second run does not overwrite or duplicate
    writeFileSync(join(home, ".zaicode", "v2", "setting.json"), '{"theme":"updated"}');
    const second = migrateLegacyZcodeStorage(home);
    assert.equal(second.status, "already_migrated");
    assert.equal(second.copiedFiles, 0);
    assert.equal(readFileSync(join(home, ".zaicode", "v2", "setting.json"), "utf8"), '{"theme":"updated"}');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T-816: when both .zaicode and .zcode exist, .zaicode wins with zero divergence", () => {
  const home = tempHome();
  try {
    mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
    mkdirSync(join(home, ".zaicode", "v2"), { recursive: true });
    writeFileSync(join(home, ".zcode", "v2", "setting.json"), '{"source":"legacy"}');
    writeFileSync(join(home, ".zaicode", "v2", "setting.json"), '{"source":"zaicode"}');

    const res = migrateLegacyZcodeStorage(home);
    assert.equal(res.status, "zaicode_present");
    assert.equal(readFileSync(join(home, ".zaicode", "v2", "setting.json"), "utf8"), '{"source":"zaicode"}');
    assert.equal(resolveZaicodeSettingsFile(home, true), join(home, ".zaicode", "v2", "setting.json"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T-816: crash-interrupted staging directory is cleaned and migration recovers cleanly", () => {
  const home = tempHome();
  try {
    mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
    writeFileSync(join(home, ".zcode", "v2", "setting.json"), '{"ok":true}');
    const crashedStaging = join(home, ".zaicode.migrating-99999-deadbeef");
    mkdirSync(crashedStaging, { recursive: true });
    writeFileSync(join(crashedStaging, "partial.tmp"), "incomplete");

    const res = migrateLegacyZcodeStorage(home);
    assert.equal(res.status, "migrated");
    assert.equal(res.cleanedStagingDirs, 1);
    assert.equal(existsSync(crashedStaging), false, "crashed staging directory cleaned");
    assert.equal(existsSync(join(home, ".zaicode", "v2", "setting.json")), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("T-816: user-facing Clear All dialog and UI strings contain no unintended Chinese or legacy ZCode branding", () => {
  const cmdHandlers = readFileSync(
    new URL("../../desktop/src/main/desktopCommandHandlers.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(cmdHandlers, /确定要清除所有数据吗|将删除 ~\/\.zcode\/v2/);

  const projStore = readFileSync(
    new URL("../../ui/src/v4/conversationProjectionStore.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(projStore, /ZCode agent runtime 已被回收/);

  const timeline = readFileSync(
    new URL("../../ui/src/v4/ConversationShareReadonlyTimeline.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(timeline, /newer version of ZCode/);
});
