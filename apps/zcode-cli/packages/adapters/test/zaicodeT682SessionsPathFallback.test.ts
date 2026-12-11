import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  getDefaultSessionDbPath,
  readPersistedSessionsStorageDir,
} from "../src/storage/session-store/paths.js";

/**
 * T-682: the "state rolled back after restart" class. A process that lost the
 * environment variables the desktop injects must still read the SAME sessions
 * database the operator configured, instead of opening an empty legacy one.
 */

function home(contents: Record<string, unknown> | null): string {
  const root = mkdtempSync(join(tmpdir(), "zaicode-sessions-path-"));
  mkdirSync(join(root, ".zcode", "v2"), { recursive: true });
  if (contents) writeFileSync(join(root, ".zcode", "v2", "setting.json"), JSON.stringify(contents));
  return root;
}

test("T-682: the persisted sessions folder is read when the env is silent", () => {
  const root = home({ sessionsStorageDir: "V:\\__SAVE_V\\ZAICODE_SESSIONS" });
  try {
    assert.equal(readPersistedSessionsStorageDir(root), "V:\\__SAVE_V\\ZAICODE_SESSIONS");
    assert.equal(
      getDefaultSessionDbPath({}, { homeDir: root }),
      join("V:\\__SAVE_V\\ZAICODE_SESSIONS", "db.sqlite"),
      "the same database the desktop would open",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-682: an explicit env path still wins over the stored setting", () => {
  const root = home({ sessionsStorageDir: "V:\\stored" });
  try {
    assert.equal(
      getDefaultSessionDbPath({ ZCODE_SESSIONS_STORAGE_DIR: "X:\\env" }, { homeDir: root }),
      join("X:\\env", "db.sqlite"),
    );
    assert.equal(
      getDefaultSessionDbPath(
        { ZCODE_SESSION_DB_PATH: "X:\\exact.sqlite", ZCODE_SESSIONS_STORAGE_DIR: "X:\\env" },
        { homeDir: root },
      ),
      "X:\\exact.sqlite",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-682: no setting means the legacy default, and a relative value is ignored", () => {
  const empty = home(null);
  const relative = home({ sessionsStorageDir: "relative\\dir" });
  try {
    assert.equal(
      getDefaultSessionDbPath({}, { homeDir: empty }),
      join(empty, ".zcode", "cli", "db", "db.sqlite"),
    );
    assert.equal(readPersistedSessionsStorageDir(relative), null, "a relative folder is not a target");
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(relative, { recursive: true, force: true });
  }
});
