import assert from "node:assert/strict";
import { test } from "node:test";
import { v4AttachmentReadResultSchema } from "@zcode/shared/zcode-protocol-v4";
import { dispatchZaicodeAttachmentAction } from "../src/zaicode/zaicodeSessionAttachmentActions.js";

// T-661: opening a sent .md attachment failed with a raw zod issue array
// ("attachment preview only supports image/video/pdf media types") because the
// READ RESULT schema re-authorized by MIME while the Host had already authorized
// the text preview (T-634). The result schema validates shape, not authority.

function encoded(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function parse(mediaType: string) {
  return v4AttachmentReadResultSchema.safeParse({
    dataBase64: encoded("# handoff\n"),
    mediaType,
    totalBytes: 10,
    nextOffset: null,
  });
}

test("a Markdown attachment read result is accepted", () => {
  const parsed = parse("text/markdown");
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues ?? []));
});

test("other authorized types are accepted, including an exported binary", () => {
  for (const mediaType of [
    "text/plain",
    "text/plain; charset=utf-8",
    "application/json",
    "application/vnd.api+json",
    "image/png",
    "video/mp4",
    "application/pdf",
    "application/zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ]) {
    assert.equal(parse(mediaType).success, true, mediaType);
  }
});

test("a value that is not a MIME type is still refused", () => {
  assert.equal(parse("markdown").success, false);
  assert.equal(parse("").success, false);
});

test("a failed action speaks the sentence, not the issue array", async () => {
  const messages: string[] = [];
  const error = Object.assign(
    new Error(
      '[{"code":"custom","path":[],"mediaType":[],"message":"attachment preview only supports image/video/pdf media types"}]',
    ),
    {
      issues: [
        {
          code: "custom",
          path: [],
          message: "attachment preview only supports image/video/pdf media types",
        },
      ],
    },
  );
  const result = await dispatchZaicodeAttachmentAction(
    "preview",
    { fileName: "SAIHANDOFF.md", mime: "text/markdown", bytes: 10 },
    {
      readBytes: async () => {
        throw error;
      },
      openPreview: () => {},
      notify: (message) => messages.push(message),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(
    messages[0],
    "Attachment action failed: attachment preview only supports image/video/pdf media types",
  );
  assert.equal(messages[0]?.includes('"code"'), false);
});

test("T-662: a serialized issue without an issues array still speaks its sentence", async () => {
  const messages: string[] = [];
  // The exact shape the operator reported: the issue object serialized INTO the
  // message, with no `issues` array surviving the Host/IPC boundary.
  const error = new Error(
    '{"code":"custom","path":[],"mediaType":[],"message":"attachment preview only supports image/video/pdf media types"}',
  );
  const result = await dispatchZaicodeAttachmentAction(
    "preview",
    { fileName: "SAIHANDOFF.md", mime: "text/markdown", bytes: 10 },
    {
      readBytes: async () => {
        throw error;
      },
      openPreview: () => {},
      notify: (message) => messages.push(message),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(
    messages[0],
    "Attachment action failed: attachment preview only supports image/video/pdf media types",
  );
  assert.equal(messages[0]?.includes('"code"'), false, "no machine payload reaches the operator");
  assert.equal(messages[0]?.includes("mediaType"), false);
});

test("T-662: an unparseable machine payload is never echoed verbatim as JSON", async () => {
  const messages: string[] = [];
  const error = new Error('{"code":"custom","path":[]}');
  const result = await dispatchZaicodeAttachmentAction(
    "preview",
    { fileName: "a.bin", mime: "application/octet-stream", bytes: 4 },
    {
      readBytes: async () => {
        throw error;
      },
      openPreview: () => {},
      notify: (message) => messages.push(message),
    },
  );
  assert.equal(result.ok, false);
  // No human sentence exists in the payload: the message stays truthful and short.
  assert.equal(result.message.includes('"code"'), false);
  assert.equal(messages[0]?.includes('"code"'), false);
});
