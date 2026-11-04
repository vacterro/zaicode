import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeZaicodeAttachmentText,
  dispatchZaicodeAttachmentAction,
  isZaicodeLocalAttachmentPath,
  isZaicodePreviewableAttachment,
  zaicodeAttachmentActions,
  zaicodeAttachmentLocalPath,
} from "../src/zaicode/zaicodeSessionAttachmentActions.js";

// T-479 (SRC-342): the chip menu and single-click preview. The action list and
// the runner are pure; these tests are the operator's description of the
// behaviour: preview a text attachment, save/copy/reveal a real host file,
// and never offer an action that cannot work.

const text = new TextEncoder().encode("hello attachment");

test("a host path is recognised; a URL, data URI or bare id is not", () => {
  assert.equal(isZaicodeLocalAttachmentPath("C:\\work\\a.png"), true);
  assert.equal(isZaicodeLocalAttachmentPath("/home/me/a.txt"), true);
  assert.equal(isZaicodeLocalAttachmentPath("\\\\server\\share\\a.txt"), true);
  assert.equal(isZaicodeLocalAttachmentPath("data:text/plain;base64,AA=="), false);
  assert.equal(isZaicodeLocalAttachmentPath("https://x/a.png"), false);
  assert.equal(isZaicodeLocalAttachmentPath("file:///a.png"), false);
  assert.equal(isZaicodeLocalAttachmentPath("artifact-123"), false);
  assert.equal(isZaicodeLocalAttachmentPath(undefined), false);
});

test("previewable text is decided by mime and size", () => {
  assert.equal(isZaicodePreviewableAttachment("text/markdown", 100), true);
  assert.equal(isZaicodePreviewableAttachment("application/json", 100), true);
  assert.equal(isZaicodePreviewableAttachment("application/vnd.api+json", 100), true);
  assert.equal(isZaicodePreviewableAttachment("application/vnd.openxmlformats-officedocument.wordprocessingml.document", 100), false);
  assert.equal(isZaicodePreviewableAttachment("text/plain", 300 * 1024), false, "too big to preview");
});

test("menu offers exactly the actions that can work", () => {
  // A zero-copy desktop ref carries the real path: everything is available.
  assert.deepEqual(
    zaicodeAttachmentActions({ fileName: "a.md", mime: "text/markdown", bytes: 3, localPath: "C:\\a.md" }),
    ["preview", "copyFile", "copyPath", "saveAs", "reveal"],
  );
  // An inline artifact has no host file: no copy/reveal, but the bytes still save.
  assert.deepEqual(
    zaicodeAttachmentActions({ fileName: "shot.png", mime: "image/png", bytes: 900 }),
    ["saveAs"],
  );
  // A binary document with no path: Save As only, never a half-rendered preview.
  assert.deepEqual(
    zaicodeAttachmentActions({ fileName: "deck.docx", mime: "application/msword", bytes: 900 }),
    ["saveAs"],
  );
  // Nothing to read and no file: no actions at all.
  assert.deepEqual(zaicodeAttachmentActions({ fileName: "x", mime: "text/plain", bytes: 0 }), []);
});

test("decode truncates at the viewer cap", () => {
  const small = decodeZaicodeAttachmentText(text);
  assert.equal(small.text, "hello attachment");
  assert.equal(small.truncated, false);
  const big = decodeZaicodeAttachmentText(new Uint8Array(300 * 1024).fill(65), 256 * 1024);
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 256 * 1024);
});

test("single click previews text through the code viewer", async () => {
  const opened: { fileName: string; content: string; truncated: boolean }[] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "preview",
    { fileName: "notes.md", mime: "text/markdown", bytes: text.byteLength },
    {
      readBytes: async () => ({ bytes: text, mediaType: "text/markdown" }),
      openPreview: (input) => opened.push({ fileName: input.fileName, content: input.content, truncated: input.truncated }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.content, "hello attachment");
  assert.equal(opened[0]!.fileName, "notes.md");
});

test("Save As writes the bytes through the native dialog", async () => {
  const saves: { byteLength: number; suggestedName: string }[] = [];
  const notices: string[] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "saveAs",
    { fileName: "notes.md", mime: "text/markdown", bytes: text.byteLength },
    {
      readBytes: async () => ({ bytes: text, mediaType: "text/markdown" }),
      saveFile: async (request) => {
        saves.push({ byteLength: request.data.byteLength, suggestedName: request.suggestedName });
        return { success: true, path: "V:\\out\\notes.md" };
      },
      notify: (message) => notices.push(message),
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(saves, [{ byteLength: text.byteLength, suggestedName: "notes.md" }]);
  assert.equal(notices.length, 1);
});

test("a cancelled Save As is not reported as saved", async () => {
  const notices: string[] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "saveAs",
    { fileName: "a.txt", mime: "text/plain", bytes: 1 },
    {
      readBytes: async () => ({ bytes: text, mediaType: "text/plain" }),
      saveFile: async () => ({ success: false, canceled: true }),
      notify: (message) => notices.push(message),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(notices.length, 0, "a cancel is not a failure toast");
});

test("Copy file puts the host file on the CF_HDROP clipboard", async () => {
  const copied: string[][] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "copyFile",
    { fileName: "a.md", mime: "text/markdown", bytes: 3, localPath: "C:\\a.md" },
    {
      readBytes: async () => ({ bytes: text, mediaType: "text/markdown" }),
      writeClipboardFiles: async (paths) => {
        copied.push([...paths]);
        return { success: true, files: paths.length };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(copied, [["C:\\a.md"]]);
});

test("Copy file and Reveal refuse an attachment with no host file", async () => {
  let called = false;
  const copy = await dispatchZaicodeAttachmentAction(
    "copyFile",
    { fileName: "artifact", mime: "text/plain", bytes: 3 },
    { readBytes: async () => ({ bytes: text, mediaType: "text/plain" }), writeClipboardFiles: async () => { called = true; return { success: true }; } },
  );
  assert.equal(copy.ok, false);
  assert.equal(called, false, "no clipboard write without a real path");
  const reveal = await dispatchZaicodeAttachmentAction(
    "reveal",
    { fileName: "artifact", mime: "text/plain", bytes: 3 },
    { readBytes: async () => ({ bytes: text, mediaType: "text/plain" }), openInFileManager: async () => { called = true; return { success: true }; } },
  );
  assert.equal(reveal.ok, false);
  assert.equal(called, false);
});

test("Show in folder opens the host file manager at the path", async () => {
  const paths: string[] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "reveal",
    { fileName: "a.md", mime: "text/markdown", bytes: 3, localPath: "C:\\dir\\a.md" },
    { readBytes: async () => ({ bytes: text, mediaType: "text/markdown" }), openInFileManager: async (path) => { paths.push(path); return { success: true }; } },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(paths, ["C:\\dir\\a.md"]);
});

test("a missing platform service or a read failure is spoken, never silent", async () => {
  const notices: string[] = [];
  const noService = await dispatchZaicodeAttachmentAction(
    "reveal",
    { fileName: "a.md", mime: "text/markdown", bytes: 3, localPath: "C:\\a.md" },
    { readBytes: async () => ({ bytes: text, mediaType: "text/markdown" }) },
  );
  assert.equal(noService.ok, false);
  const failed = await dispatchZaicodeAttachmentAction(
    "saveAs",
    { fileName: "a.md", mime: "text/markdown", bytes: 3 },
    {
      readBytes: async () => {
        throw new Error("attachment is gone");
      },
      saveFile: async () => ({ success: true }),
      notify: (message) => notices.push(message),
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /attachment is gone/);
});

test("a zero-copy desktop ref exposes its local path to the menu", () => {
  assert.equal(zaicodeAttachmentLocalPath({ ref: "C:\\tmp\\shot.png" }), "C:\\tmp\\shot.png");
  assert.equal(zaicodeAttachmentLocalPath({ ref: "artifact-9" }), undefined);
});
