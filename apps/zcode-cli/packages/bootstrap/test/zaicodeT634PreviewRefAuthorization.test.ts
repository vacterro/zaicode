import assert from "node:assert/strict";
import test from "node:test";
import {
  isAttachmentPayloadMimeAllowed,
  resolvePreviewAttachmentInWindow,
} from "../src/zcode-protocol-v4/v4-gateway.js";

// T-634: a sent Markdown attachment preview failed with
// fault.attachment.previewRefNotAuthorized because the legacy (ref-only) Host
// resolver allowed only image/video/PDF. These cases pin the real rule: the
// row must belong to the session and the mime must be previewable.

const SESSION = "sess-t634";
const ROWS = [
  {
    kind: "userInput",
    attachments: [
      { ref: "C:\\docs\\brief.md", previewRef: "zcode-attachment://sess-t634/brief", fileName: "brief.md", mime: "text/markdown", bytes: 26904 },
      { ref: "zcode-attachment://sess-t634/archive", fileName: "archive.zip", mime: "application/zip", bytes: 100 },
      { ref: "zcode-attachment://sess-t634/shot", fileName: "shot.png", mime: "image/png", bytes: 100 },
    ],
  },
];

test("T634: a text/Markdown attachment of this session's own user row is authorized", () => {
  const found = resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/brief");
  assert.equal(found?.fileName, "brief.md");
});

test("T634: once a durable previewRef exists, the stale raw ref no longer authorizes", () => {
  // The renderer may still hold the original zero-copy ref, but the projection's
  // authoritative durable ref is the only key that may read the bytes.
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "C:\\docs\\brief.md"), null);
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/brief")?.mime, "text/markdown");
});

test("T634: media stays authorized; binaries stay refused", () => {
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/shot")?.mime, "image/png");
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/archive"), null);
});

test("T634: an unknown ref and another session's artifact are refused", () => {
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/nope"), null);
  assert.equal(resolvePreviewAttachmentInWindow([], SESSION, "zcode-artifact://sess-other/x.png"), null);
});

test("T634: the payload gate accepts text for preview and refuses binaries", () => {
  // The read path re-checked image/video/pdf only, so an authorized Markdown
  // attachment still died with fault.attachment.previewNotMedia.
  assert.equal(isAttachmentPayloadMimeAllowed("text/markdown", false), true);
  assert.equal(isAttachmentPayloadMimeAllowed("application/json", false), true);
  assert.equal(isAttachmentPayloadMimeAllowed("image/png", false), true);
  assert.equal(isAttachmentPayloadMimeAllowed("application/pdf", false), true);
  assert.equal(isAttachmentPayloadMimeAllowed("application/zip", false), false);
  // Share and Save As pass allowGeneric: they are not preview reads.
  assert.equal(isAttachmentPayloadMimeAllowed("application/zip", true), true);
});

test("T634: export authorizes a binary the preview surface refuses, on the same row", () => {
  // Save As is a separate capability: the row proves ownership, the MIME never
  // decides whether the operator may get their own bytes back.
  const exported = resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/archive", {
    requirePreviewableMime: false,
  });
  assert.equal(exported?.mime, "application/zip");
  assert.equal(
    resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/archive"),
    null,
  );
});

test("T634: export still refuses an unknown ref and another session's artifact", () => {
  const exportOptions = { requirePreviewableMime: false };
  assert.equal(resolvePreviewAttachmentInWindow(ROWS, SESSION, "zcode-attachment://sess-t634/nope", exportOptions), null);
  assert.equal(resolvePreviewAttachmentInWindow([], SESSION, "zcode-artifact://sess-other/x.png", exportOptions), null);
});

test("T634: a legacy row without previewRef still authorizes its own durable ref", () => {
  const rows = [
    {
      kind: "userInput",
      attachments: [{ ref: "zcode-artifact://sess-t634/old", fileName: "old.md", mime: "text/markdown", bytes: 12 }],
    },
  ];
  assert.equal(resolvePreviewAttachmentInWindow(rows, SESSION, "zcode-artifact://sess-t634/old")?.fileName, "old.md");
});

test("T634: an assistant Markdown image ref is authorized only for its own session", () => {
  const rows = [{ kind: "assistantText", text: "![shot](zcode-artifact://sess-t634/abc.png)" }];
  assert.equal(resolvePreviewAttachmentInWindow(rows, SESSION, "zcode-artifact://sess-t634/abc.png")?.ref, "zcode-artifact://sess-t634/abc.png");
  assert.equal(resolvePreviewAttachmentInWindow(rows, SESSION, "zcode-artifact://sess-other/abc.png"), null);
});
