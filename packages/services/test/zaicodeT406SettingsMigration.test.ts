import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setDataBaseDir } from "../src/paths.js";
import { createSettingService } from "../src/setting/settingService.js";

/**
 * T-406: the settings marker `messageStreamShowReasoningMigrationInitialized`
 * guards a one-way default flip. The guard binds to the ORIGIN of the settings
 * file, not to the app version, so the cases below pin the behaviour that keeps
 * the marker alive: the flip runs once per file lineage, an explicit later
 * choice survives, and a file that lost the marker is migrated again.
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

test("T-406: a profile without the marker is flipped once and the marker is persisted", async () => {
  await withProfile(async ({ settingsFile }) => {
    await writeFile(
      settingsFile,
      JSON.stringify({ messageStreamShowReasoning: false }, null, 2),
      "utf-8",
    );

    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, true);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoningMigrationInitialized, true);
    assert.equal(persisted.messageStreamShowReasoning, true);
  });
});

test("T-406: a marked profile keeps the explicit choice the user made after the flip", async () => {
  await withProfile(async ({ settingsFile }) => {
    await writeFile(
      settingsFile,
      JSON.stringify(
        {
          messageStreamShowReasoning: false,
          messageStreamShowReasoningMigrationInitialized: true,
        },
        null,
        2,
      ),
      "utf-8",
    );

    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, false);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoning, false);
  });
});

test("T-406: a restored pre-marker file is migrated again, so the marker cannot be retired", async () => {
  await withProfile(async ({ settingsFile }) => {
    const service = createSettingService();
    await writeFile(
      settingsFile,
      JSON.stringify({ messageStreamShowReasoning: false }, null, 2),
      "utf-8",
    );
    assert.equal((await service.get()).messageStreamShowReasoning, true);

    // The user restores a backup taken before the flip: the file is marker-less again.
    await writeFile(
      settingsFile,
      JSON.stringify({ messageStreamShowReasoning: false }, null, 2),
      "utf-8",
    );

    assert.equal((await service.get()).messageStreamShowReasoning, true);
    const persisted = await readProfile(settingsFile);
    assert.equal(persisted.messageStreamShowReasoningMigrationInitialized, true);
  });
});

test("T-406: a fresh profile has no legacy file, so no migration is needed or written", async () => {
  await withProfile(async ({ settingsFile }) => {
    const settings = await createSettingService().get();

    assert.equal(settings.messageStreamShowReasoning, true);
    assert.equal(settings.messageStreamShowReasoningMigrationInitialized, true);
    await assert.rejects(() => readProfile(settingsFile), /ENOENT/);
  });
});
