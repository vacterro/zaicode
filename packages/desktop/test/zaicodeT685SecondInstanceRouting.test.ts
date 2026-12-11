import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** T-685 §7: the second-instance argv → workspace admission trace stays intact. */
function src(rel: string): string {
  return readFileSync(join(import.meta.dirname, "../src/main", rel), "utf8");
}

test("T-685: second-instance argv carries the workspace path", () => {
  const url = src("desktopDeepLinkUrl.ts");
  assert.match(url, /extractOpenWorkspacePathFromArgs\(args\)/);
  assert.match(url, /openWorkspacePath/);
  const main = src("index.ts");
  assert.match(main, /requestSingleInstanceLock\(createDeepLinkSingleInstanceData\(process\.argv\)\)/);
  assert.match(main, /app\.on\("second-instance"/);
  assert.match(main, /handleSecondInstanceWorkspaceRequest\(\{/);
});

test("T-685: second-instance workspace request validates and routes to the receiving window", () => {
  const handler = src("desktopSecondInstanceDeepLink.ts");
  assert.match(
    handler,
    /extractOpenWorkspacePathFromSingleInstanceData\(deps\.additionalData\) \?\?\s*extractOpenWorkspacePathFromArgs\(deps\.argv\)/,
  );
  assert.match(handler, /deps\.handleOpenWorkspacePath\(openWorkspacePath/);
  const open = src("desktopOAuthDeepLink.ts");
  assert.match(open, /isValidLocalWorkspaceDirectory\(path\)/);
  assert.match(open, /webContents\.send\(PlatformChannels\.OpenWorkspacePath, path\)/);
});
