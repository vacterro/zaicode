import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLIPBOARD_FILE_DROP_MAX_FILES,
  CLIPBOARD_FILE_DROP_MAX_PATH_LENGTH,
  encodeFileDropPaths,
  validateClipboardFileDropPaths,
  WINDOWS_FILE_DROP_SCRIPT,
} from "../src/main/zaicodeClipboardFileDrop.js";

// T-477 (SRC-340): the native file-drop clipboard is the whole point of the
// ticket. The OS format is `CF_HDROP`, which only accepts real absolute paths
// to files that exist. Everything here is the decision that runs BEFORE any
// process is spawned, so a bad request is refused instead of writing a
// half-valid drop the operator would paste into a mail client.

const here = dirname(fileURLToPath(import.meta.url));
const read = (relative: string): string => readFileSync(join(here, "..", "..", relative), "utf8");

const WINDOWS_FILES = [
  "C:\\vault\\archive\\project-a-session-1.md",
  "C:\\vault\\archive\\project-a-session-2.md",
];

test("T-477: absolute Windows and POSIX file paths are announced as-is", () => {
  for (const paths of [
    WINDOWS_FILES,
    ["/home/operator/vault/archive/a.md"],
    ["\\\\server\\share\\vault\\archive\\a.md"],
  ]) {
    const result = validateClipboardFileDropPaths(paths);
    assert.equal(result.ok, true, JSON.stringify(paths));
    if (result.ok) assert.deepEqual(result.paths, paths);
  }
});

test("T-477: non-string, empty and oversized lists are refused with a reason", () => {
  assert.deepEqual(validateClipboardFileDropPaths(undefined), { ok: false, reason: "no_paths" });
  assert.deepEqual(validateClipboardFileDropPaths([]), { ok: false, reason: "no_paths" });
  assert.deepEqual(validateClipboardFileDropPaths("C:\\a.md"), { ok: false, reason: "no_paths" });
  assert.deepEqual(validateClipboardFileDropPaths([1, 2]), { ok: false, reason: "invalid_path" });
  assert.deepEqual(
    validateClipboardFileDropPaths(Array.from({ length: CLIPBOARD_FILE_DROP_MAX_FILES + 1 }, () => "C:\\a.md")),
    { ok: false, reason: "too_many_paths" },
  );
});

test("T-477: a relative path, a control character and an over-long path never reach the clipboard", () => {
  assert.deepEqual(validateClipboardFileDropPaths(["archive\\a.md"]), {
    ok: false,
    reason: "path_not_absolute",
  });
  assert.deepEqual(validateClipboardFileDropPaths(["C:\\vault\\a\u0000b.md"]), {
    ok: false,
    reason: "path_has_control_character",
  });
  assert.deepEqual(
    validateClipboardFileDropPaths([`C:\\vault\\${"a".repeat(CLIPBOARD_FILE_DROP_MAX_PATH_LENGTH)}.md`]),
    { ok: false, reason: "path_too_long" },
  );
});

test("T-477: one blank entry among real files refuses the whole drop, not just the blank one", () => {
  assert.deepEqual(validateClipboardFileDropPaths([...WINDOWS_FILES, "   "]), {
    ok: false,
    reason: "invalid_path",
  });
});

test("T-477: the drop payload is one newline-joined block of real paths", () => {
  assert.equal(encodeFileDropPaths(WINDOWS_FILES), WINDOWS_FILES.join("\n"));
});

test("T-477: the PowerShell program writes a real CF_HDROP through the Shell API", () => {
  // `Set-Clipboard -Path` registers a CUSTOM "FileNameW" format, which Explorer
  // accepts but which is not the predefined CF_HDROP other programs read. Only
  // System.Windows.Forms' file-drop list reaches the real OS format.
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /System\.Windows\.Forms/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /SetFileDropList/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /StringCollection/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /\[System\.Windows\.Forms\.Clipboard\]::SetFileDropList/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /\$zcodeArg0/);
  assert.doesNotMatch(WINDOWS_FILE_DROP_SCRIPT, /Set-Clipboard\b/);
  // An absent file is refused by name, so the drop never announces a path the
  // pasting program cannot open.
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /\[System\.IO\.File\]::Exists/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /reason=/);
  assert.match(WINDOWS_FILE_DROP_SCRIPT, /files=/);
});

const shared = read("shared/src/channels.ts");
const platform = read("shared/src/platform.ts");
const client = read("client/src/globals.d.ts");
const preload = read("desktop/src/preload/index.ts");
const renderer = read("desktop/src/renderer/src/desktopPlatform.ts");
const ipc = read("desktop/src/main/desktopMainIpcPlatform.ts");
const main = read("desktop/src/main/desktopClipboardFileDrop.ts");

test("T-477: the file-drop channel is declared once and reaches every layer", () => {
  assert.match(shared, /WriteClipboardFiles: "zcode:write-clipboard-files"/);
  assert.match(shared, /\[PlatformChannels\.WriteClipboardFiles\]/);
  assert.match(platform, /writeClipboardFiles\?\(paths: readonly string\[\]\)/);
  assert.match(platform, /interface WriteClipboardFilesResult/);
  assert.match(preload, /writeClipboardFiles: \(paths: readonly string\[\]\)/);
  assert.match(preload, /ipcRenderer\.invoke\(PlatformChannels\.WriteClipboardFiles/);
  assert.match(renderer, /writeClipboardFiles: window\.zcode\.writeClipboardFiles/);
  assert.match(client, /writeClipboardFiles\?\(/);
  assert.match(ipc, /registerDesktopClipboardFileDropIpcHandler\(\)/);
});

test("T-477: the main handler refuses a sender with no window and only writes Windows", () => {
  assert.match(main, /BrowserWindow\.fromWebContents\(event\.sender\)/);
  assert.match(main, /invalid_sender/);
  assert.match(main, /dependencies\.platform !== "win32"/);
  assert.match(main, /not_supported/);
  // The worker count printed by PowerShell must match the request, or the drop
  // is reported as failed rather than as a silent partial success.
  assert.match(main, /written !== validated\.paths\.length/);
  assert.match(main, /clipboard_write_failed/);
});
