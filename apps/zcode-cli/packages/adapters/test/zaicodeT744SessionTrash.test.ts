import assert from "node:assert/strict";
import { existsSync, utimesSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createProjectId } from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/index.js";
import {
  purgeSessionTrash,
  SESSION_TRASH_RETENTION_MS,
  sessionTrashPath,
  writeSessionTrash,
} from "../src/storage/session-store/repositories/session-trash.js";

test("T-744: trash snapshots survive until the recovery window ends, then are pruned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t744-trash-prune-"));
  const dbPath = join(dir, "db.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  try {
    const sid = "sess_t744_prune_1";
    await store.createSession({
      id: sid as never,
      projectID: createProjectId(dir),
      slug: sid,
      directory: dir,
      path: dir,
      title: "Prune me",
      version: "1",
    });
    const db = new DatabaseSync(dbPath);
    try {
      const written = writeSessionTrash(db, sid, { deletedAt: 1700000003000 });
      assert.ok(written && existsSync(written), "snapshot written before delete");
      const now = Date.now();
      assert.equal(purgeSessionTrash(db, { now }), 0, "fresh snapshot stays");
      const old = new Date(now - SESSION_TRASH_RETENTION_MS - 60_000);
      utimesSync(sessionTrashPath(dbPath, sid), old, old);
      assert.equal(purgeSessionTrash(db, { now }), 1, "expired snapshot pruned");
      assert.equal(existsSync(sessionTrashPath(dbPath, sid)), false);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
