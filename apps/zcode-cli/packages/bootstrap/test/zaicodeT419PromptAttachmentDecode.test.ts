// T-419：prompt attachment 通用读取必须能解出非媒体类型。
//
// 缺陷现场：writePromptAttachment 用 `data:<mime>;base64,…` 存任何附件，
// 而读取原语曾按预览白名单（image/video/pdf）拒绝其余类型。于是 text/plain
// 附件永远读不回来，admission 的耐久化校验把它判成 fault.attachment.refUnreadable，
// 用户发的队列消息被取消。预览限制应由 gateway 预览层负责，通用读取不该复制它。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { decodePromptAttachmentDataUrl } from "../src/app/prompt-attachment-data-url.js";

function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

test("a text/plain artifact decodes instead of being rejected as non-media", () => {
  const body = Buffer.from("T-419 attachment payload\nline two\n", "utf8");
  const read = decodePromptAttachmentDataUrl(dataUrl("text/plain", body), "text/plain", 1024);

  assert.equal(read.mediaType, "text/plain");
  assert.deepEqual(Buffer.from(read.bytes), body);
  assert.equal(
    `sha256:${createHash("sha256").update(read.bytes).digest("hex")}`,
    `sha256:${createHash("sha256").update(body).digest("hex")}`,
  );
});

test("non-media attachment types used by real handoffs decode byte-exactly", () => {
  const cases = [
    { mime: "application/json", body: Buffer.from('{"queue":1}', "utf8") },
    { mime: "application/octet-stream", body: Buffer.from([0, 1, 2, 250, 251, 255]) },
    { mime: "text/csv; charset=utf-8", body: Buffer.from("a,b\n1,2\n", "utf8") },
  ];
  for (const { mime, body } of cases) {
    const read = decodePromptAttachmentDataUrl(dataUrl(mime, body), mime, 1024 * 1024);
    assert.deepEqual(Buffer.from(read.bytes), body, `${mime} must round-trip`);
    assert.equal(read.mediaType, mime.split(";", 1)[0]!.trim().toLowerCase());
  }
});

test("media types still decode, so the preview path keeps working", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const read = decodePromptAttachmentDataUrl(dataUrl("image/png", png), "image/png", 1024);
  assert.equal(read.mediaType, "image/png");
  assert.deepEqual(Buffer.from(read.bytes), png);
});

test("a non-base64 or malformed artifact still fails closed", () => {
  assert.throws(
    () => decodePromptAttachmentDataUrl("data:text/plain,plain-text", "text/plain", 1024),
    /previewArtifactInvalid/,
  );
  assert.throws(
    () => decodePromptAttachmentDataUrl("data:text/plain;base64,@@@@", "text/plain", 1024),
    /previewArtifactInvalid/,
  );
});

test("the size ceiling still rejects oversized artifacts", () => {
  const body = Buffer.alloc(64, 0x61);
  assert.throws(
    () => decodePromptAttachmentDataUrl(dataUrl("text/plain", body), "text/plain", 16),
    /previewTooLarge/,
  );
});
