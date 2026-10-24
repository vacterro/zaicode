// 队列附件耐久化：admission 前把本地路径 ref 复制进受管 artifact store。
//
// 为什么必须在这里做：desktop 本地 workspace 走 zero-copy，AttachmentRef.ref 直接是
// 磁盘绝对路径。ledger/queue 只存这个路径，源文件被移动/删除/覆盖后，冷恢复出来的
// 队列项就再也读不到字节——这正是 handoff 里的 B1/B4/B12 缺陷。
//
// 边界：
// - 只处理 queue 语义的输入。startNow 在当前进程内立即执行，沿用既有读取链；
//   它不进入待恢复队列，不是本缺陷的丢失窗口。
// - 已经提交的 artifact URI（zcode-artifact://、data:）原样保留，只做只读完整性
//   校验（存在性 + 字节数 + 可选 sha256），绝不为同一份内容再造第二份 artifact。
// - 失败必须显式上抛：绝不把“字节已丢失”降级成 metadata-only 的普通消息。
// - 复制是 copy，不是 move：源文件仍属于用户，我们只保证自己手里有不可变副本。
import { createHash } from "node:crypto";
import {
  ZCODE_ATTACHMENT_FAULT_CODES,
  ZCodeAttachmentFaultError,
  type AttachmentRef,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeApp } from "../../app/types.js";

/** 单份附件耐久化上限：覆盖协议上传上限(20MiB)与视频输入上限(30MiB)。 */
export const DURABLE_ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;

const URI_REF_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const DATA_REF_PATTERN = /^data:/;

function isUriRef(ref: string): boolean {
  return URI_REF_PATTERN.test(ref) && !DATA_REF_PATTERN.test(ref);
}

function sha256Of(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function sameSha256(expected: string, actual: string): boolean {
  return expected.trim().toLowerCase() === actual;
}

/**
 * 校验一个已提交的 artifact 引用仍然可读，并且仍是发送方承诺的那份字节。
 *
 * 只读：不重写、不删除、不迁移。任何不一致都按“不可安全执行”上抛，由命令层
 * 给出明确失败，而不是让模型读到空内容或另一份文件。
 *
 * 返回带 sha256 的 ref：上传链只在 commit 时校验过 checksum，ref 本身不带承诺；
 * admission 是唯一能免费读到全部字节的时刻，把当时算出的 sha256 写进账本后，
 * 之后任何一次执行前校验都能证明“还是这份内容”，而不只是“还能读到”。
 */
async function verifyCommittedRef(app: ZCodeApp, ref: AttachmentRef): Promise<AttachmentRef> {
  let bytes: Uint8Array;
  try {
    const read = await app.readPromptAttachment({
      ref: ref.ref,
      mime: ref.mime,
      maxBytes: DURABLE_ATTACHMENT_MAX_BYTES,
    });
    bytes = read.bytes;
  } catch (error) {
    throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.refUnreadable, {
      cause: error,
      message: `fault.attachment.refUnreadable: ${ref.fileName}`,
    });
  }
  if (bytes.byteLength !== ref.bytes) {
    throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.contentMismatch, {
      message: `fault.attachment.contentMismatch: ${ref.fileName} expected ${ref.bytes} bytes, found ${bytes.byteLength}`,
    });
  }
  const sha256 = sha256Of(bytes);
  if (ref.sha256 && !sameSha256(ref.sha256, sha256)) {
    throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.contentMismatch, {
      message: `fault.attachment.contentMismatch: ${ref.fileName} sha256 differs`,
    });
  }
  return ref.sha256 ? ref : { ...ref, sha256 };
}

/**
 * 执行前完整性复核：只有当账本里带了 sha256 承诺时才读字节比对。
 *
 * 老记录没有 sha256（admission 时尚未计算），此时不能凭空判定“内容不对”；
 * 但只要有承诺，就必须证明仍是同一份字节——损坏或被替换的 artifact 宁可
 * 让该项停下并显示明确 fault，也不能把别人的内容当用户附件发给模型。
 */
export async function verifyAttachmentRefIntegrity(
  app: ZCodeApp,
  ref: AttachmentRef,
): Promise<void> {
  if (!ref.sha256 || !isUriRef(ref.ref)) return;
  await verifyCommittedRef(app, ref);
}

/**
 * 把一个本地路径 ref 复制进受管 artifact store，返回指向不可变副本的新 ref。
 *
 * 复制顺序：读源字节 → 校验长度 → 计算 sha256 → 写 artifact → 用写回结果作为 ref。
 * 写 artifact 是“临时文件 + 原子 rename”语义（NodeToolArtifactStore），所以失败
 * 不会留下半个可读文件；本函数只有在拿到 URI 后才返回，调用方据此 ACK。
 */
async function materializeLocalRef(app: ZCodeApp, ref: AttachmentRef): Promise<AttachmentRef> {
  let bytes: Uint8Array;
  try {
    const read = await app.readPromptAttachment({
      ref: ref.ref,
      mime: ref.mime,
      maxBytes: DURABLE_ATTACHMENT_MAX_BYTES + 1,
    });
    bytes = read.bytes;
  } catch (error) {
    // 源文件在 ACK 前就不可读：拒绝入队，用户能立刻看到并重新选择文件。
    throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.sourceUnreadable, {
      cause: error,
      message: `fault.attachment.sourceUnreadable: ${ref.fileName}`,
    });
  }
  if (bytes.byteLength > DURABLE_ATTACHMENT_MAX_BYTES) {
    throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.sourceTooLarge, {
      message: `fault.attachment.sourceTooLarge: ${ref.fileName} (${bytes.byteLength} bytes)`,
    });
  }
  const sha256 = sha256Of(bytes);
  const written = await app.writePromptAttachment({
    fileName: ref.fileName,
    mime: ref.mime,
    bytes,
  });
  return {
    ref: written.ref,
    fileName: ref.fileName,
    mime: ref.mime,
    bytes: bytes.byteLength,
    ...(ref.previewRef ? { previewRef: ref.previewRef } : {}),
    sha256,
  };
}

/**
 * 队列输入的附件耐久化入口。
 *
 * 幂等：已提交 URI ref 只校验不重写，重复 admission（重试、二次 resume）不会
 * 产生第二份 artifact 或改变 ref 身份。返回的数组顺序与入参一致，队列项顺序不变。
 */
export async function materializeAttachmentRefsForQueue(
  app: ZCodeApp,
  refs: readonly AttachmentRef[] | undefined,
): Promise<AttachmentRef[]> {
  if (!refs || refs.length === 0) return [];
  const materialized: AttachmentRef[] = [];
  for (const ref of refs) {
    if (!ref.ref || typeof ref.ref !== "string") {
      throw new ZCodeAttachmentFaultError(ZCODE_ATTACHMENT_FAULT_CODES.sourceUnreadable, {
        message: `fault.attachment.sourceUnreadable: ${ref.fileName}`,
      });
    }
    if (DATA_REF_PATTERN.test(ref.ref)) {
      // data: 正文本身就是内容，无需复制；保留原样，字节数由发送方声明。
      materialized.push(ref);
      continue;
    }
    if (isUriRef(ref.ref)) {
      materialized.push(await verifyCommittedRef(app, ref));
      continue;
    }
    materialized.push(await materializeLocalRef(app, ref));
  }
  return materialized;
}
