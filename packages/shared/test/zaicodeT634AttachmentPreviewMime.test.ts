import assert from "node:assert/strict";
import test from "node:test";
import {
  isZcodePreviewableAttachmentMime,
  isZcodeTextAttachmentMime,
} from "../src/zcode-attachment-preview.js";

// T-634: the sender's own Markdown attachment was refused with
// fault.attachment.previewRefNotAuthorized because the Host allowlist knew only
// image/video/PDF while the renderer offered a text preview.

test("T634: text and Markdown are previewable at the Host boundary", () => {
  assert.equal(isZcodePreviewableAttachmentMime("text/markdown"), true);
  assert.equal(isZcodePreviewableAttachmentMime("text/plain; charset=utf-8"), true);
  assert.equal(isZcodePreviewableAttachmentMime("application/json"), true);
  assert.equal(isZcodePreviewableAttachmentMime("application/x-yaml"), true);
  assert.equal(isZcodePreviewableAttachmentMime("image/png"), true);
  assert.equal(isZcodePreviewableAttachmentMime("video/mp4"), true);
  assert.equal(isZcodePreviewableAttachmentMime("application/pdf"), true);
});

test("T634: binaries and empty types are not previewable", () => {
  for (const mime of ["application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream", ""]) {
    assert.equal(isZcodePreviewableAttachmentMime(mime), false, mime);
  }
});

test("T634: the renderer's text subset excludes media while sharing the exact lists", () => {
  assert.equal(isZcodeTextAttachmentMime("text/markdown"), true);
  assert.equal(isZcodeTextAttachmentMime("application/toml"), true);
  assert.equal(isZcodeTextAttachmentMime("application/problem+json"), true);
  assert.equal(isZcodeTextAttachmentMime("image/png"), false);
  assert.equal(isZcodeTextAttachmentMime("application/pdf"), false);
});
