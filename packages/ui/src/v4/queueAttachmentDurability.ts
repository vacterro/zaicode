// T-419：队列项附件是否「已证明耐久」。
//
// 队列可以活过一次重启，但队列项里的 AttachmentRef 不一定指向受管副本：
// - 旧版本 admission 直接把 desktop 本地绝对路径写进队列（zero-copy），源文件
//   被移动/删除后冷恢复出来就是一条读不到字节的待执行项；
// - 上传事务 commit 之前没有把 sha256 带回 AttachmentRef，于是恢复时只能看到
//   「引用 + 大小」，无法证明 artifact 还是同一份字节。
//
// 判定只读队列里已有的事实，不额外请求 host、不改变协议：
//   data: 正文自带内容；zcode-artifact:// 等 URI ref 已由受管存储承载。
// 两者之外（裸本地路径）或缺少 sha256 承诺的，都算「未证明」，UI 需要如实标出。
import type { AttachmentRef } from "@zcode/shared/zcode-protocol-v4";

const URI_REF_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const DATA_REF_PATTERN = /^data:/;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** 受管存储承载的 ref（或自带正文的 data:）且带守恒摘要。 */
export function isDurableQueueAttachment(attachment: AttachmentRef): boolean {
  const ref = attachment.ref;
  if (typeof ref !== "string" || ref.length === 0) return false;
  if (DATA_REF_PATTERN.test(ref)) return true;
  if (!URI_REF_PATTERN.test(ref)) return false;
  return typeof attachment.sha256 === "string" && SHA256_PATTERN.test(attachment.sha256);
}

/** 该项里未证明耐久的附件数；0 表示整项可安全恢复执行。 */
export function countUnprovenQueueAttachments(
  attachments: readonly AttachmentRef[] | undefined,
): number {
  if (!attachments || attachments.length === 0) return 0;
  let unproven = 0;
  for (const attachment of attachments) {
    if (!isDurableQueueAttachment(attachment)) unproven += 1;
  }
  return unproven;
}
