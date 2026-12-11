import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_ATTACHMENT_ACTION_LABELS,
  dispatchZaicodeAttachmentAction,
  zaicodeAttachmentActions,
} from "../src/zaicode/zaicodeSessionAttachmentActions.js";

// T-640: the operator's own file can be registered with the project's SAIPEN
// authority from the sent-attachment menu. A pasted artifact has no Host file,
// so the action stays absent instead of present-and-broken.

const WORKSPACE = "C:\\work\\proj";
const FILE = "C:\\work\\docs\\brief.md";

test("T640: the action appears only for a local file in a project", () => {
  assert.ok(
    zaicodeAttachmentActions({
      fileName: "brief.md",
      mime: "text/markdown",
      bytes: 10,
      localPath: FILE,
      workspacePath: WORKSPACE,
    }).includes("registerSaipen"),
  );
  assert.ok(
    !zaicodeAttachmentActions({ fileName: "brief.md", mime: "text/markdown", bytes: 10 }).includes(
      "registerSaipen",
    ),
    "a pasted artifact has no path",
  );
  assert.ok(
    !zaicodeAttachmentActions({
      fileName: "brief.md",
      mime: "text/markdown",
      bytes: 10,
      localPath: FILE,
    }).includes("registerSaipen"),
    "no project, no receipt owner",
  );
  assert.equal(ZAICODE_ATTACHMENT_ACTION_LABELS.registerSaipen, "Register with SAIPEN");
});

function deps(patch: { registerSaipenSource?: unknown; spoken?: string[] } = {}) {
  return {
    readBytes: async () => ({ bytes: new Uint8Array([1, 2, 3]), mediaType: "text/markdown" }),
    registerSaipenSource: patch.registerSaipenSource as never,
    notify: (message: string) => patch.spoken?.push(message),
  };
}

test("T640: a successful capture speaks the receipt identity", async () => {
  const spoken: string[] = [];
  const input = { workspacePath: WORKSPACE, filePath: FILE };
  const result = await dispatchZaicodeAttachmentAction(
    "registerSaipen",
    { fileName: "brief.md", mime: "text/markdown", bytes: 3, localPath: FILE, workspacePath: WORKSPACE },
    deps({
      spoken,
      registerSaipenSource: async (request: typeof input) => {
        assert.deepEqual(request, input);
        return { ok: true, receipt: "SRC-901" };
      },
    }),
  );
  assert.equal(result.ok, true);
  assert.match(spoken[0] ?? "", /SRC-901/);
});

test("T640: a Host refusal is spoken with its own code, never swallowed", async () => {
  const spoken: string[] = [];
  const result = await dispatchZaicodeAttachmentAction(
    "registerSaipen",
    { fileName: "brief.md", mime: "text/markdown", bytes: 3, localPath: FILE, workspacePath: WORKSPACE },
    deps({
      spoken,
      registerSaipenSource: async () => ({ ok: false, code: "NOT_SAIPEN_PROJECT" }),
    }),
  );
  assert.equal(result.ok, false);
  assert.match(spoken[0] ?? "", /NOT_SAIPEN_PROJECT/);
});

test("T640: without a Host capability the action refuses instead of pretending", async () => {
  const result = await dispatchZaicodeAttachmentAction(
    "registerSaipen",
    { fileName: "brief.md", mime: "text/markdown", bytes: 3, localPath: FILE, workspacePath: WORKSPACE },
    deps(),
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /local file and a project/);
});
