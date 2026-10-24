import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AttachmentUploadRegistry } from "../src/zcode-protocol-v4/attachment-upload-registry.js";

// T-419 B2/B3: the commit ACK must carry the digest it actually verified. Without
// it the renderer can only promise "a ref and a byte count", so a recovered queue
// item has no way to tell whether the artifact is still the same bytes.

const sha256 = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function registry() {
  const put = { calls: [] as Array<{ fileName: string; bytes: Uint8Array }> };
  const value = new AttachmentUploadRegistry({
    now: () => Date.now(),
    putSessionAttachment: async (_sessionId: string, input: { fileName: string; mime: string; bytes: Uint8Array }) => {
      put.calls.push({ fileName: input.fileName, bytes: input.bytes });
      return { ref: `zcode-artifact://sess_t419/art-${put.calls.length}` };
    },
  } as any);
  return { value, put };
}

function upload(value: AttachmentUploadRegistry, bytes: Uint8Array) {
  const common = { connectionId: "conn", sessionId: "sess_t419", uploadId: "upload-1" };
  const begin = value.begin({
    ...common,
    fileName: "notes.txt",
    mime: "text/plain",
    totalBytes: bytes.byteLength,
    totalChunks: 1,
    checksum: sha256(bytes),
  } as any);
  assert.equal(begin.state, "staging");
  value.chunk({
    ...common,
    chunkIndex: 0,
    dataBase64: Buffer.from(bytes).toString("base64"),
  } as any);
  return value.commit(common as any);
}

test("commit returns the digest it verified, for the caller to keep", async () => {
  const { value, put } = registry();
  const bytes = new TextEncoder().encode("T-419 durable attachment");
  const result = await upload(value, bytes);

  assert.equal(result.ref, "zcode-artifact://sess_t419/art-1");
  assert.equal(result.sha256, sha256(bytes), "the ACK must carry the verified digest");
  assert.equal(put.calls.length, 1);
});

test("a replayed commit returns the same ref and digest without writing again", async () => {
  const { value, put } = registry();
  const bytes = new TextEncoder().encode("replayed commit");
  const first = await upload(value, bytes);
  const second = await value.commit({
    connectionId: "conn",
    sessionId: "sess_t419",
    uploadId: "upload-1",
  } as any);

  assert.equal(second.ref, first.ref);
  assert.equal(second.sha256, first.sha256);
  assert.equal(put.calls.length, 1, "a repeated commit must not write a second artifact");
});

test("a replayed begin on a committed upload also reports the digest", async () => {
  const { value } = registry();
  const bytes = new TextEncoder().encode("begin replay");
  await upload(value, bytes);

  const replay = value.begin({
    connectionId: "conn",
    sessionId: "sess_t419",
    uploadId: "upload-1",
    fileName: "notes.txt",
    mime: "text/plain",
    totalBytes: bytes.byteLength,
    totalChunks: 1,
    checksum: sha256(bytes),
  } as any);

  assert.equal(replay.state, "committed");
  assert.equal(replay.sha256, sha256(bytes));
});

test("content that does not match the declared checksum never commits", async () => {
  const { value, put } = registry();
  const common = { connectionId: "conn", sessionId: "sess_t419", uploadId: "upload-2" };
  const declared = new TextEncoder().encode("declared");
  const actual = new TextEncoder().encode("actual!!");
  value.begin({
    ...common,
    fileName: "notes.txt",
    mime: "text/plain",
    totalBytes: declared.byteLength,
    totalChunks: 1,
    checksum: sha256(declared),
  } as any);
  value.chunk({
    ...common,
    chunkIndex: 0,
    dataBase64: Buffer.from(actual).toString("base64"),
  } as any);

  await assert.rejects(value.commit(common as any), /checksumMismatch/);
  assert.equal(put.calls.length, 0, "a mismatched upload must not reach durable storage");
});
