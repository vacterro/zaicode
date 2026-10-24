// artifact data-URL 解码：prompt attachment 的通用读取原语。
//
// 为什么不是“预览解码器”：writePromptAttachment 对任何 mime 都写 data URL，
// 包括 text/plain、application/json、application/zip。过去这里按预览媒体白名单
// （image/video/pdf）拒绝其余类型，于是纯文本附件永远读不回来：admission 的
// 耐久化校验把它判成 refUnreadable，整条队列输入被拒。预览限制属于 gateway
// 预览层（fault.attachment.previewNotMedia），不应由通用读取原语承担。
//
// 仍然严格校验：必须是 base64 data URL、payload 字符集合法、长度对齐、不过上限。

export function decodePromptAttachmentDataUrl(
  content: string,
  fallbackMime: string,
  maxBytes: number,
): { bytes: Uint8Array; mediaType: string } {
  const commaIndex = content.indexOf(",");
  const headerParts =
    content.slice(0, "data:".length).toLowerCase() === "data:" && commaIndex >= 0
      ? content.slice("data:".length, commaIndex).split(";")
      : [];
  const mediaType = (headerParts.shift()?.trim() || fallbackMime).split(";", 1)[0]!.toLowerCase();
  const payload = commaIndex >= 0 ? content.slice(commaIndex + 1) : "";
  if (
    headerParts.at(-1)?.trim().toLowerCase() !== "base64" ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(payload) ||
    payload.length % 4 !== 0
  ) {
    throw new Error("fault.attachment.previewArtifactInvalid");
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.byteLength > maxBytes) {
    throw new Error("fault.attachment.previewTooLarge");
  }
  return { bytes, mediaType };
}
