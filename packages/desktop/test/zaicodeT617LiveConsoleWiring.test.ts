import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
function read(relative: string): string {
  return readFileSync(join(root, relative), "utf8");
}

test("renderer routes director-live-console windowKind to the live console root without blocking splash", () => {
  const renderer = read("src/renderer/src/main.tsx");
  const html = read("src/renderer/index.html");
  assert.match(renderer, /windowKind === "director-live-console"/);
  assert.match(renderer, /ZaicodeDirectorLiveConsoleRoot/);
  assert.match(renderer, /ZaicodeAnnounceInteractive/);
  assert.match(renderer, /windowKind === "director-live-console"[\s\S]*initializeBusinessRoot\(port\)/);
  assert.match(html, /windowKindParam === "director-live-console"/);
});

test("main wires the console to the existing Host registry, not a new Host", () => {
  const opener = read("src/main/zaicodeDirectorWindowHost.ts");
  assert.match(opener, /findExistingDirectorHost/);
  assert.match(opener, /windowHostProcessMap/);
  assert.match(opener, /AttachServicePort/);
  assert.doesNotMatch(opener, /spawnHostProcess/);
});

test("command dispatch and IPC both expose the console entry", () => {
  const commands = read("src/main/desktopCommandHandlers.ts");
  const ipc = read("src/main/desktopMainIpcPlatform.ts");
  const menu = read("src/main/desktopApplicationMenu.ts");
  assert.match(commands, /DesktopCommandIds\.OpenDirectorLiveConsole/);
  assert.match(ipc, /PlatformChannels\.OpenDirectorLiveConsole/);
  assert.match(menu, /AI Director · Live Console/);
});

test("Director page and sidebar badge open the same console command", () => {
  const page = read("../ui/src/zaicode/director/ZaicodeAIDirectorPage.tsx");
  const chip = read("../ui/src/zaicode/ZaicodeAuditProgressChip.tsx");
  assert.match(page, /ai-director-open-live-console/);
  assert.match(chip, /data-zaicode-director-watching/);
  assert.match(chip, /OpenDirectorLiveConsole/);
});
