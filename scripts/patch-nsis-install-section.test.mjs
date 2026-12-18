import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PATCH_MARKER, patchNsisInstallSectionFile, restoreNsisInstallSectionFileSync } from "../packages/desktop/scripts/patch-nsis-install-section.mjs";

const upstream = [
  "${IfNot} ${Silent}\n  SetDetailsPrint none\n${endif}",
  "!insertmacro uninstallOldVersion SHELL_CONTEXT\n!insertmacro handleUninstallResult SHELL_CONTEXT",
  '${if} $installMode == "all"\n  !insertmacro uninstallOldVersion HKEY_CURRENT_USER\n  !insertmacro handleUninstallResult HKEY_CURRENT_USER\n${endIf}',
  "!insertmacro installApplicationFiles",
  "!insertmacro addStartMenuLink $keepShortcuts\n!insertmacro addDesktopLink $keepShortcuts",
].join("\n");

for (const initial of [upstream, `${PATCH_MARKER}\n${upstream}`]) {
  const alreadyPatched = initial !== upstream;
  test(`NSIS dependency patch is isolated from other checkouts (${alreadyPatched ? "existing marker" : "upstream"})`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "zaicode-nsis-links-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const sibling = join(dir, "sibling.nsh");
    const filePath = join(dir, "local.nsh");
    await writeFile(sibling, initial);
    await link(sibling, filePath);

    const result = await patchNsisInstallSectionFile(filePath);
    assert.equal(result.changed, !alreadyPatched);
    assert.equal(await readFile(sibling, "utf8"), initial);
    const patched = await readFile(filePath, "utf8");
    assert.ok(patched.includes(PATCH_MARKER));
    await writeFile(sibling, upstream);
    assert.equal(await readFile(filePath, "utf8"), patched);

    restoreNsisInstallSectionFileSync({ filePath, originalSource: result.originalSource });
    assert.equal(await readFile(sibling, "utf8"), upstream);
    assert.equal(await readFile(filePath, "utf8"), initial);
  });
}
