// T-419：队列行必须能区分「受管副本 + 摘要」与「只是一个路径」。
//
// 恢复出来的队列项若只有裸路径（旧 zero-copy admission），或者 URI 但没有
// sha256 承诺，就无法证明执行时还是那份字节。这里固定判定语义，UI 的告警
// 标记只依赖这个纯函数，不在渲染里各自猜。
import assert from "node:assert/strict";
import test from "node:test";
import type { AttachmentRef } from "@zcode/shared/zcode-protocol-v4";
import {
  countUnprovenQueueAttachments,
  isDurableQueueAttachment,
} from "../src/v4/queueAttachmentDurability.js";

const digest = `sha256:${"a".repeat(64)}`;

function ref(overrides: Partial<AttachmentRef>): AttachmentRef {
  return {
    ref: "zcode-artifact://sess_t419/tool-result-1",
    fileName: "notes.txt",
    mime: "text/plain",
    bytes: 12,
    ...overrides,
  } as AttachmentRef;
}

test("a managed artifact copy with its admission digest is durable", () => {
  assert.equal(isDurableQueueAttachment(ref({ sha256: digest })), true);
});

test("a bare local path is not durable, however well formed the metadata is", () => {
  assert.equal(
    isDurableQueueAttachment(ref({ ref: "C:\\Users\\operator\\Desktop\\notes.txt", sha256: digest })),
    false,
  );
  assert.equal(isDurableQueueAttachment(ref({ ref: "/home/operator/notes.txt" })), false);
});

test("an artifact URI without the sha256 commitment is unproven, not assumed safe", () => {
  assert.equal(isDurableQueueAttachment(ref({})), false);
  assert.equal(isDurableQueueAttachment(ref({ sha256: "sha256:nothex" })), false);
});

test("data: refs carry their own bytes and need no digest", () => {
  assert.equal(isDurableQueueAttachment(ref({ ref: "data:text/plain;base64,b2s=" })), true);
});

test("counting separates one missing copy from a whole item", () => {
  assert.equal(countUnprovenQueueAttachments(undefined), 0);
  assert.equal(countUnprovenQueueAttachments([]), 0);
  assert.equal(
    countUnprovenQueueAttachments([
      ref({ sha256: digest }),
      ref({ ref: "/tmp/one.txt" }),
      ref({}),
    ]),
    2,
  );
});
