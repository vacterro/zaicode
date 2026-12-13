import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import ts from "typescript";
import type { ZCodeSessionStateSnapshot } from "@zcode/shared";
import { ConversationSessionCopyButton } from "../src/v4/ConversationSessionCopyButton.js";
import {
  driftArchiveFileName,
  exportAllSessionDriftMarkdown,
  exportSessionDriftMarkdown,
} from "../src/zaicode/zaicodeDriftNativeExport.js";
import * as activeText from "../src/i18n/activeText.js";
import { copySessionDriftEvidence } from "../src/zaicode/zaicodeSessionDriftCopy.js";

// T-477 (SRC-340): the capture must leave the app as a real `.md` file. The
// text clipboard it replaced loses the file; this suite proves the archive got
// the whole transcript, proved its own digest, and then offered those exact
// files to the OS clipboard as one native file drop.

const target = {
  sessionId: "session-A",
  workspacePath: "C:\\projects\\alpha",
  workspaceIdentity: "workspace-A",
};
const stamp = 1_791_500_000_000;
const noFiles = {
  async stat() { throw new Error("ENOENT"); },
  async readFileRange() { throw new Error("ENOENT"); },
};

function snapshot(count = 3): ZCodeSessionStateSnapshot {
  return {
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: target.sessionId,
      workspace: {
        workspacePath: target.workspacePath,
        workspaceKey: target.workspaceIdentity,
        workspaceIdentity: target.workspaceIdentity,
      },
      title: "alpha",
      createdAt: stamp,
      updatedAt: stamp + count,
      mode: "yolo",
      status: "running",
      sessionKind: "main",
    },
    runtime: { eventSeq: 10, stateRevision: 2, pendingRequestIds: [] },
    settings: {},
    projection: {},
    messages: Array.from({ length: count }, (_, i) => ({
      info: {
        messageId: `A-${i}`,
        sessionId: target.sessionId,
        role: i % 2 === 0 ? "user" : "assistant",
        time: { created: stamp + i },
        agent: "fixture",
      },
      parts: [
        {
          partId: `A-${i}-0`,
          messageId: `A-${i}`,
          sessionId: target.sessionId,
          type: "text",
          text: `BODY-A-${i}`,
        },
      ],
    })),
  } as unknown as ZCodeSessionStateSnapshot;
}

function sessionServiceFor(source: ZCodeSessionStateSnapshot) {
  return {
    async readSession() {
      return source;
    },
  };
}

class ArchiveFiles {
  readonly files = new Map<string, string>();
  readonly order: string[] = [];

  async ensureConversationWorkspace() {
    return { path: "C:\\data\\workspace\\default" };
  }

  private missing(path: string): never {
    const error = new Error(`ENOENT: ${path}`);
    (error as NodeJS.ErrnoException).code = "ENOENT";
    throw error;
  }

  async writeTextFileAtomic({
    path,
    content,
    overwrite = true,
  }: {
    path: string;
    content: string;
    overwrite?: boolean;
  }) {
    if (!overwrite && this.files.has(path)) throw new Error(`File already exists: ${path}`);
    this.files.set(path, content);
    if (!this.order.includes(path)) this.order.push(path);
    return { path, size: Buffer.byteLength(content, "utf8") };
  }

  async sha256File({ path }: { path: string }) {
    const content = this.files.get(path);
    if (content === undefined) this.missing(path);
    const bytes = Buffer.from(content, "utf8");
    return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  }

  async stat({ path }: { path: string }) {
    const content = this.files.get(path);
    if (content === undefined) this.missing(path);
    return { path, type: "file" as const, size: Buffer.byteLength(content, "utf8"), mtimeMs: 0 };
  }

  async readFileRange({ path, offset, length }: { path: string; offset: number; length: number }) {
    const content = this.files.get(path);
    if (content === undefined) this.missing(path);
    return new Uint8Array(Buffer.from(content, "utf8").subarray(offset, offset + length));
  }

  async copyFile({ from, to, overwrite = true }: { from: string; to: string; overwrite?: boolean }) {
    const content = this.files.get(from);
    if (content === undefined) this.missing(from);
    if (!overwrite && this.files.has(to)) throw new Error(`File already exists: ${to}`);
    this.files.set(to, content);
    if (!this.order.includes(to)) this.order.push(to);
    return { path: to, size: Buffer.byteLength(content, "utf8") };
  }
}

test("T-477: one session exports the complete transcript as a real .md file", async () => {
  const files = new ArchiveFiles();
  const dropped: string[][] = [];
  const result = await exportSessionDriftMarkdown({
    fileService: files,
    target,
    sessionService: sessionServiceFor(snapshot()),
    archiveRoot: "C:\\vault\\archive",
    isCurrent: () => true,
    writeClipboardFiles: async (paths) => {
      dropped.push([...paths]);
      return { success: true, files: paths.length };
    },
    now: () => stamp,
  });
  // joinPath keeps the head's separators and joins with "/", so the archive
  // file sits under the Windows root without rewriting it.
  assert.match(result.path, /^C:\\vault\\archive[\\/]alpha-session-A\.md$/);
  assert.equal(result.messages, 3);
  assert.equal(result.clipboard.placed, true);
  // The file on disk is the whole document, and its digest is the one reported.
  const text = files.files.get(result.path);
  assert.ok(text && text.includes("BODY-A-0") && text.includes("BODY-A-2"));
  assert.equal(result.bytes, Buffer.byteLength(text!, "utf8"));
  assert.equal(createHash("sha256").update(Buffer.from(text!, "utf8")).digest("hex"), result.sha256);
  // The clipboard got the archive file, not the text.
  assert.deepEqual(dropped, [[result.path]]);
});

test("T-823: a saved session file carries no credential, and its digest is that of the file", async () => {
  const files = new ArchiveFiles();
  const source = JSON.parse(
    JSON.stringify(snapshot()).replaceAll("BODY-A-1", "API_KEY=hunter2-value BODY-A-1"),
  ) as ZCodeSessionStateSnapshot;
  const result = await exportSessionDriftMarkdown({
    fileService: files,
    target,
    sessionService: sessionServiceFor(source),
    archiveRoot: "C:\\vault\\archive",
    isCurrent: () => true,
    now: () => stamp,
  });
  const text = files.files.get(result.path)!;
  assert.doesNotMatch(text, /hunter2-value/);
  assert.match(text, /API_KEY=\[REDACTED\] BODY-A-1/);
  assert.equal(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"), result.sha256);
});

test("T-477: an explicit archive root is honoured and the file name is path-safe", () => {
  assert.equal(
    driftArchiveFileName({ sessionId: "a/b:c", workspacePath: "C:\\work\\proj*ect" }),
    "proj_ect-a_b_c.md",
  );
});

test("T-477: no file-drop platform still saves the file and says why", async () => {
  const files = new ArchiveFiles();
  const result = await exportSessionDriftMarkdown({
    fileService: files,
    target,
    sessionService: sessionServiceFor(snapshot(2)),
    archiveRoot: "C:\\vault\\archive",
    isCurrent: () => true,
    writeClipboardFiles: undefined,
    now: () => stamp,
  });
  assert.equal(result.clipboard.placed, false);
  if (!result.clipboard.placed) assert.equal(result.clipboard.reason, "not_supported");
  assert.ok(files.files.has(result.path));
});

test("T-477: a refused or throwing file drop is never reported as placed", async () => {
  for (const writer of [
    async () => ({ success: false, error: "clipboard_write_failed" }),
    async () => { throw new Error("clipboard exploded"); },
  ]) {
    const files = new ArchiveFiles();
    const result = await exportSessionDriftMarkdown({
      fileService: files,
      target,
      sessionService: sessionServiceFor(snapshot(1)),
      archiveRoot: "C:\\vault\\archive",
      isCurrent: () => true,
      writeClipboardFiles: writer as never,
      now: () => stamp,
    });
    assert.equal(result.clipboard.placed, false);
    assert.ok(files.files.has(result.path), "the archive file still exists when the clipboard refuses");
  }
});

test("T-477: a mid-export session change surfaces instead of reporting success", async () => {
  const files = new ArchiveFiles();
  await assert.rejects(
    exportSessionDriftMarkdown({
      fileService: files,
      target,
      sessionService: sessionServiceFor(snapshot(1)),
      archiveRoot: "C:\\vault\\archive",
      isCurrent: () => false,
      now: () => stamp,
    }),
    /changed|cancelled/i,
  );
  assert.equal(files.files.size, 0);
});

test("T-477 Save All: every receipt becomes one loose .md file offered as one drop", async () => {
  const files = new ArchiveFiles();
  const receipts = [0, 1].map((i) => {
    const path = `C:\\vault\\batches\\s${i}\\evidence.md`;
    const content = `EVIDENCE-${i}`;
    files.files.set(path, content);
    return {
      sessionId: `session-${i}`,
      workspacePath: `C:\\projects\\p${i}`,
      outputPath: path,
      sha256: createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex"),
      messages: i + 1,
      characters: content.length,
    };
  });
  const dropped: string[][] = [];
  const result = await exportAllSessionDriftMarkdown({
    fileService: files,
    archiveRoot: "C:\\vault\\archive",
    writeClipboardFiles: async (paths) => {
      dropped.push([...paths]);
      return { success: true, files: paths.length };
    },
    receipts,
  });
  assert.equal(result.files.length, 2);
  assert.deepEqual(result.problems, []);
  assert.equal(result.clipboard.placed, true);
  assert.equal(dropped[0]!.length, 2);
  for (const entry of result.files) {
    assert.equal(files.files.get(entry.path), `EVIDENCE-${entry.sessionId.slice(-1)}`);
    assert.equal(
      createHash("sha256").update(Buffer.from(files.files.get(entry.path)!, "utf8")).digest("hex"),
      entry.sha256,
    );
  }
});

test("T-477 Save All: missing, changed and failed receipts are problems, never silent files", async () => {
  const files = new ArchiveFiles();
  const good = "C:\\vault\\batches\\good\\evidence.md";
  files.files.set(good, "GOOD");
  const goodSha = createHash("sha256").update(Buffer.from("GOOD", "utf8")).digest("hex");
  const tampered = "C:\\vault\\batches\\tampered\\evidence.md";
  files.files.set(tampered, "TAMPERED");
  const result = await exportAllSessionDriftMarkdown({
    fileService: files,
    archiveRoot: "C:\\vault\\archive",
    writeClipboardFiles: async (paths) => ({ success: true, files: paths.length }),
    receipts: [
      {
        sessionId: "ok",
        workspacePath: "C:\\p",
        outputPath: good,
        sha256: goodSha,
        messages: 1,
        characters: 4,
      },
      {
        sessionId: "gone",
        workspacePath: "C:\\p",
        outputPath: "C:\\vault\\batches\\gone\\evidence.md",
        sha256: goodSha,
        messages: 1,
        characters: 4,
      },
      {
        sessionId: "changed",
        workspacePath: "C:\\p",
        outputPath: tampered,
        sha256: goodSha,
        messages: 1,
        characters: 4,
      },
      {
        sessionId: "failed",
        workspacePath: "C:\\p",
        outputPath: "C:\\vault\\batches\\failed\\evidence.md",
        sha256: goodSha,
        messages: 0,
        characters: 0,
        captureFailed: true,
      },
    ],
  });
  assert.equal(result.files.length, 1);
  const reasons = result.problems.map((problem) => `${problem.sessionId}:${problem.reason}`).sort();
  assert.deepEqual(reasons, ["changed:INTEGRITY_FAILED", "failed:NO_EVIDENCE", "gone:FILE_MISSING"]);
  assert.equal(result.clipboard.placed, true);
});

test("T-477 Save All: a same-id session in another workspace never overwrites the first", async () => {
  const files = new ArchiveFiles();
  const receipts = ["one", "two"].map((label, i) => {
    const path = `C:\\vault\\batches\\${label}\\evidence.md`;
    files.files.set(path, `BODY-${label}`);
    return {
      sessionId: "dup",
      workspacePath: "C:\\projects\\shared",
      workspaceIdentity: `workspace-${i}`,
      outputPath: path,
      sha256: createHash("sha256").update(Buffer.from(`BODY-${label}`, "utf8")).digest("hex"),
      messages: 1,
      characters: 4,
    };
  });
  const result = await exportAllSessionDriftMarkdown({
    fileService: files,
    archiveRoot: "C:\\vault\\archive",
    receipts,
  });
  assert.equal(result.files.length, 2);
  assert.notEqual(result.files[0]!.path, result.files[1]!.path);
  assert.equal(files.files.get(result.files[0]!.path), "BODY-one");
  assert.equal(files.files.get(result.files[1]!.path), "BODY-two");
});

test("T-477 Save All: an empty receipt set offers nothing and drops nothing", async () => {
  const dropped: unknown[] = [];
  const result = await exportAllSessionDriftMarkdown({
    fileService: new ArchiveFiles(),
    archiveRoot: "C:\\vault\\archive",
    writeClipboardFiles: async (paths) => {
      dropped.push(paths);
      return { success: true, files: paths.length };
    },
    receipts: [],
  });
  assert.equal(result.files.length, 0);
  assert.equal(result.clipboard.placed, false);
  assert.equal(dropped.length, 0);
});

/** The control takes its words from the active locale; the server render starts on the English fallback. */
const markup = (element: ReactElement) => renderToStaticMarkup(createElement(ZCodeIntlProvider, null, element));

test("T-477: the copy button exposes a second, distinctly labelled save action", () => {
  const html = markup(
    createElement(ConversationSessionCopyButton, {
      action: {
        enabled: true,
        onCopy: async () => {},
        state: { status: "idle" },
        canSaveFile: true,
        onSaveFile: async () => {},
        saveState: { status: "idle" },
      },
    }),
  );
  assert.equal((html.match(/<button\b/g) ?? []).length, 2);
  assert.ok(html.includes("Copy forensic"));
  assert.ok(html.includes("Save file"));
  assert.match(html, /aria-label="Save forensic session as a file"/);
  assert.match(html, /data-session-save="idle"/);
});

test("T-477: the save action is absent when the host cannot save files", () => {
  const html = markup(
    createElement(ConversationSessionCopyButton, {
      action: {
        enabled: true,
        onCopy: async () => {},
        state: { status: "idle" },
        canSaveFile: false,
      },
    }),
  );
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /data-session-save/);
});

test("T-477: the hook saves a file through the platform without touching the text clipboard", async () => {
  const code = ts.transpileModule(
    readFileSync(new URL("../src/zaicode/useZaicodeSessionDriftCopy.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const refs: { current: unknown }[] = [];
  const many: unknown[] = [];
  const dropped: string[][] = [];
  const writes: string[] = [];
  let cursor = 0;
  let view: any;
  let save: any;
  const services = {
    zcodeSessionService: sessionServiceFor(snapshot(4)),
    fileService: new ArchiveFiles(),
  };
  const modules: Record<string, unknown> = {
    react: {
      useCallback: (fn: unknown) => fn,
      useRef: (initial: unknown) => {
        const slot = refs[cursor] ?? (refs[cursor] = { current: initial });
        cursor += 1;
        return slot;
      },
      useState: (initial: unknown) => {
        // two independent state slots in source order: [view, saveView]
        const slot = many.length;
        many.push(initial);
        return [many[slot], (next: unknown) => { many[slot] = next; }];
      },
      useEffect: () => {},
    },
    "@zcode/shared": { ZCODE_VERSION: "v", ZCODE_COMMIT: "c", ZCODE_BUILD_TIME: "t" },
    "@/hooks/useServices.js": { useServices: () => services },
    "@/hooks/usePlatform.js": {
      useOptionalPlatform: () => ({
        writeClipboardText: async (text: string) => { writes.push(text); },
        writeClipboardFiles: async (paths: readonly string[]) => {
          dropped.push([...paths]);
          return { success: true, files: paths.length };
        },
      }),
    },
    "./zaicodeSessionDriftCopy.js": { copySessionDriftEvidence },
    "@/i18n/activeText.js": activeText,
    "./zaicodeDriftNativeExport.js": { exportSessionDriftMarkdown },
    "./zaicodeDriftCaptureStore.js": {
      useDriftCaptureStore: { getState: () => ({ settings: { storageRoot: "" } }) },
    },
    "./zaicodeDriftCaptureSupport.js": { joinPath: (...parts: string[]) => parts.join("/").replace(/\/+/g, "/") },
  };
  const exports: Record<string, any> = {};
  runInNewContext(code, { exports, require: (name: string) => modules[name] ?? {} });
  const action = exports.useZaicodeSessionDriftCopy(target, true);
  await action.onSaveFile();
  assert.equal(dropped.length, 1, "the archive file is offered to the OS as a file drop");
  assert.equal(writes.length, 0, "saving a file never writes the transcript as text");
  save = many[1];
  assert.equal(save.status, "copied");
  assert.match(save.detail, /alpha-session-A\.md/);
});
