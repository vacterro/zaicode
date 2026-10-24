import assert from "node:assert/strict";
import test from "node:test";
import {
  ZCODE_ATTACHMENT_FAULT_CODES,
  readZCodeAttachmentFaultCode,
  type AttachmentRef,
} from "@zcode/shared/zcode-protocol-v4";
import {
  DURABLE_ATTACHMENT_MAX_BYTES,
  materializeAttachmentRefsForQueue,
} from "../src/zcode-protocol-v4/commands/attachment-materialization.js";

// T-419 B1/B4/B7/B10: a queued attachment must have an immutable byte copy before
// the ACK, and an unavailable copy must surface as a hard, classified error rather
// than a metadata-only attachment the model can silently read as empty.

const localRef = (path: string, bytes: number): AttachmentRef => ({
  ref: path,
  fileName: "notes.txt",
  mime: "text/plain",
  bytes,
});

function app(overrides: {
  read?: (ref: string, maxBytes: number) => Promise<{ bytes: Uint8Array; mediaType: string }>;
  write?: (input: { fileName: string; mime: string; bytes: Uint8Array }) => Promise<{ ref: string }>;
}) {
  const written: Array<{ ref: string; bytes: Uint8Array }> = [];
  const reads: Array<{ ref: string; maxBytes: number }> = [];
  const value = {
    async readPromptAttachment(input: { ref: string; mime: string; maxBytes: number }) {
      reads.push({ ref: input.ref, maxBytes: input.maxBytes });
      if (overrides.read) return overrides.read(input.ref, input.maxBytes);
      return { bytes: new TextEncoder().encode("hello"), mediaType: input.mime };
    },
    async writePromptAttachment(input: { fileName: string; mime: string; bytes: Uint8Array }) {
      if (overrides.write) return overrides.write(input);
      const ref = `zcode-artifact://sess/art-${written.length + 1}`;
      written.push({ ref, bytes: input.bytes });
      return { ref };
    },
  };
  return { value: value as any, written, reads };
}

test("a local path ref is copied into durable storage with a real checksum", async () => {
  const fake = app({});
  const [result] = await materializeAttachmentRefsForQueue(fake.value, [
    localRef("C:/work/Pictures/notes.txt", 5),
  ]);

  assert.equal(fake.written.length, 1, "bytes must be copied exactly once");
  assert.equal(result.ref, "zcode-artifact://sess/art-1");
  assert.equal(result.ref.includes("Pictures"), false, "durable ref must not stay a source path");
  assert.equal(result.bytes, 5, "byte length must come from the copied bytes");
  assert.match(result.sha256 ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.equal(
    result.sha256,
    "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    "checksum must be of the real content",
  );
});

test("an existing durable ref is verified read-only and never re-copied", async () => {
  const bytes = new TextEncoder().encode("hello");
  const fake = app({ read: async () => ({ bytes, mediaType: "text/plain" }) });
  const ref: AttachmentRef = {
    ref: "zcode-artifact://sess/art-existing",
    fileName: "notes.txt",
    mime: "text/plain",
    bytes: 5,
    sha256: "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  };

  const [result] = await materializeAttachmentRefsForQueue(fake.value, [ref]);

  assert.deepEqual(result, ref);
  assert.equal(fake.written.length, 0, "a committed artifact must not be duplicated");
});

test("a checksum mismatch blocks the item with a classified error", async () => {
  const fake = app({ read: async () => ({ bytes: new TextEncoder().encode("hello"), mediaType: "text/plain" }) });

  await assert.rejects(
    materializeAttachmentRefsForQueue(fake.value, [
      {
        ref: "zcode-artifact://sess/art-corrupt",
        fileName: "notes.txt",
        mime: "text/plain",
        bytes: 5,
        sha256: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      },
    ]),
    (error: unknown) =>
      readZCodeAttachmentFaultCode(error) === ZCODE_ATTACHMENT_FAULT_CODES.contentMismatch,
  );
});

test("a truncated artifact is blocked instead of being sent as a short file", async () => {
  const fake = app({ read: async () => ({ bytes: new TextEncoder().encode("hi"), mediaType: "text/plain" }) });

  await assert.rejects(
    materializeAttachmentRefsForQueue(fake.value, [
      {
        ref: "zcode-artifact://sess/art-short",
        fileName: "notes.txt",
        mime: "text/plain",
        bytes: 5,
      },
    ]),
    (error: unknown) =>
      readZCodeAttachmentFaultCode(error) === ZCODE_ATTACHMENT_FAULT_CODES.contentMismatch,
  );
});

test("a deleted source file is refused before admission instead of being queued", async () => {
  const fake = app({
    read: async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
  });

  await assert.rejects(
    materializeAttachmentRefsForQueue(fake.value, [localRef("C:/gone/notes.txt", 5)]),
    (error: unknown) =>
      readZCodeAttachmentFaultCode(error) === ZCODE_ATTACHMENT_FAULT_CODES.sourceUnreadable,
  );
  assert.equal(fake.written.length, 0, "nothing may be committed for an unreadable source");
});

test("an oversized source is refused rather than queued without a durable copy", async () => {
  const fake = app({
    read: async () => ({
      bytes: new Uint8Array(DURABLE_ATTACHMENT_MAX_BYTES + 1),
      mediaType: "application/octet-stream",
    }),
  });

  await assert.rejects(
    materializeAttachmentRefsForQueue(fake.value, [localRef("C:/big.bin", 1)]),
    (error: unknown) =>
      readZCodeAttachmentFaultCode(error) === ZCODE_ATTACHMENT_FAULT_CODES.sourceTooLarge,
  );
});

test("attachment order and count are preserved", async () => {
  const fake = app({});
  const results = await materializeAttachmentRefsForQueue(fake.value, [
    { ref: "C:/a.txt", fileName: "a.txt", mime: "text/plain", bytes: 5 },
    { ref: "C:/b.txt", fileName: "b.txt", mime: "text/plain", bytes: 5 },
    { ref: "C:/c.txt", fileName: "c.txt", mime: "text/plain", bytes: 5 },
  ]);

  assert.deepEqual(
    results.map((result) => result.fileName),
    ["a.txt", "b.txt", "c.txt"],
  );
  assert.equal(new Set(results.map((result) => result.ref)).size, 3);
});

test("an empty attachment list stays empty", async () => {
  const fake = app({});
  assert.deepEqual(await materializeAttachmentRefsForQueue(fake.value, undefined), []);
  assert.deepEqual(await materializeAttachmentRefsForQueue(fake.value, []), []);
  assert.equal(fake.reads.length, 0);
});
