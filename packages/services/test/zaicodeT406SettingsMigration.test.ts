import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setDataBaseDir } from "../src/paths.js";
import { createSettingService } from "../src/setting/settingService.js";

/**
 * T-406 / T58: `messageStreamShowReasoningDefaultOffMigrationInitialized` guards
 * a one-way default off migration for internal reasoning. The guard binds to the
 * ORIGIN of the settings file: the migration runs once per file lineage, an
 * explicit later choice survives, and a file that lost the marker is migrated again.
 */

type Profile = { settingsFile: string };

async function withProfile(run: (profile: Profile) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "zcode-t406-settings-"));
  const previousDesktopHome = process.env.ZCODE_DESKTOP_HOME_DIR;
  const previousDataBaseDir = process.env.ZCODE_DATA_BASE_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  delete process.env.ZCODE_DATA_BASE_DIR;
  setDataBaseDir(home);
  const settingsFile = join(home, ".zcode", "v2", "setting.json");
  await mkdir(join(home, ".zcode", "v2"), { recursive: true });
  try {
    await run({ settingsFile });
  } finally {
    setDataBaseDir(null);
    if (previousDesktopHome === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previousDesktopHome;
    if (previousDataBaseDir === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
    else process.env.ZCODE_DATA_BASE_DIR = previousDataBaseDir;
    await rm(home, { recursive: true, force: true });
  }
}

async function readProfile(settingsFile: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(settingsFile, "utf-8")) as Record<string, unknown>;
}

test("T58: an old profile migrated to reasoning ON is turned OFF once and the marker is persisted", async () => {
  await withProfile(async ({ settingsFile }) => {
    await writeFile(
      settingsFile,
      JSON.stringify(
        { messageStreamShowReasoning: true, messageStreamShowReasoningMigrationInitialized: true },
        null,
        2,
      ),
      "utf-8",
    );

    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, false);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoningDefaultOffMigrationInitialized, true);
    assert.equal(persisted.messageStreamShowReasoningMigrationInitialized, true);
    assert.equal(persisted.messageStreamShowReasoning, false);
  });
});

test("T58: a marked profile keeps the explicit choice the user made after the migration", async () => {
  await withProfile(async ({ settingsFile }) => {
    await writeFile(
      settingsFile,
      JSON.stringify(
        {
          messageStreamShowReasoning: true,
          messageStreamShowReasoningDefaultOffMigrationInitialized: true,
        },
        null,
        2,
      ),
      "utf-8",
    );

    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, true);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoning, true);
  });
});

test("T58: a restored pre-marker file is migrated again, so the marker cannot be retired", async () => {
  await withProfile(async ({ settingsFile }) => {
    const service = createSettingService();
    await writeFile(
      settingsFile,
      JSON.stringify({ messageStreamShowReasoning: true }, null, 2),
      "utf-8",
    );
    assert.equal((await service.get()).messageStreamShowReasoning, false);

    // The user restores a backup taken before the migration: the file is marker-less again.
    await writeFile(
      settingsFile,
      JSON.stringify({ messageStreamShowReasoning: true }, null, 2),
      "utf-8",
    );

    assert.equal((await service.get()).messageStreamShowReasoning, false);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoningDefaultOffMigrationInitialized, true);
  });
});

test("T58: a fresh profile defaults reasoning OFF and writes no legacy file", async () => {
  await withProfile(async ({ settingsFile }) => {
    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, false);
    assert.equal(settings.messageStreamShowReasoningDefaultOffMigrationInitialized, true);
    await assert.rejects(() => readProfile(settingsFile), /ENOENT/);
  });
});
