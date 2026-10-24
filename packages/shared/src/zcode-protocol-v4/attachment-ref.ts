import { z } from "zod";

/** 仅承载已提交内容引用与展示元信息；内容本体不进入 command/topic frame。 */
export const attachmentRefSchema = z
  .object({
    ref: z.string(),
    fileName: z.string(),
    mime: z.string(),
    bytes: z.number(),
    previewRef: z.string().optional(),
    /**
     * 已提交内容的 sha256（`sha256:<hex>`），可选以兼容旧客户端。
     *
     * 有值表示发送方对内容做了守恒承诺：CLI 在 admission 前后按此校验，恢复时
     * 也据此判断 artifact 是否仍是同一份字节。无值的旧 ref 仍按 MIME + 字节数处理。
     */
    sha256: z.string().optional(),
  })
  .strict();

export type AttachmentRef = z.infer<typeof attachmentRefSchema>;
