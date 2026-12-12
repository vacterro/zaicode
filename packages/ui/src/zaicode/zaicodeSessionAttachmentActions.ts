/**
 * T-479 (SRC-342): what an operator can actually DO with a session attachment.
 *
 * The chips in a sent user message were inert: an image opened a gallery, a PDF
 * a viewer, editable text an editor, and every other file did nothing at all —
 * no preview, no menu, no way to get the bytes back onto the desktop.
 *
 * This module is the single decision point. It answers two questions purely
 * (no React, no platform): which actions exist for this attachment, and how to
 * run one. The renderer only supplies the real services.
 *
 * Copy-as-file and Reveal need a host path. A desktop attachment uploaded
 * zero-copy already carries one in its ref (the absolute source path); an
 * inline or pasted artifact does not, and those two actions are then absent
 * rather than present-and-broken.
 */

import type { AttachmentRef } from "@zcode/shared/zcode-protocol-v4";
import { isZcodeTextAttachmentMime } from "@zcode/shared";

export type ZaicodeAttachmentActionId =
  | "preview"
  | "saveAs"
  | "copyFile"
  | "reveal"
  | "copyPath"
  | "registerSaipen";

/** The text preview is capped the same way the file viewer caps a file. */
export const ZAICODE_ATTACHMENT_PREVIEW_MAX_BYTES = 256 * 1024;

/**
 * True for a string that names a file on the Host: a drive path, a POSIX
 * absolute path, or a UNC share. URLs, data URIs and bare names are not.
 */
export function isZaicodeLocalAttachmentPath(value: string | undefined | null): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("data:")) return false;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("file://")) return false;
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\\\");
}

/**
 * A text-decodable, small enough attachment can be previewed in the code
 * viewer. Binary documents (docx/xlsx/zip) are not previewable here: their
 * bytes are offered through Save As instead, never half-rendered. The text
 * allowlist is shared with the Host's preview authorization (T-634) so the
 * menu can never offer a preview the Host refuses.
 */
export function isZaicodePreviewableAttachment(
  mime: string,
  bytes: number,
  maxBytes: number = ZAICODE_ATTACHMENT_PREVIEW_MAX_BYTES,
): boolean {
  if (bytes > maxBytes) return false;
  return isZcodeTextAttachmentMime(mime);
}

export interface ZaicodeAttachmentActionInput {
  fileName: string;
  mime: string;
  bytes: number;
  /** Absolute Host path when the ref carries one (zero-copy desktop upload). */
  localPath?: string;
  /** The project that would own the SAIPEN receipt (T-640). */
  workspacePath?: string;
}

/** The actions that exist for this attachment, in menu order. */
export function zaicodeAttachmentActions(
  input: ZaicodeAttachmentActionInput,
): ZaicodeAttachmentActionId[] {
  const actions: ZaicodeAttachmentActionId[] = [];
  const hasPath = isZaicodeLocalAttachmentPath(input.localPath);
  if (input.bytes > 0 && isZaicodePreviewableAttachment(input.mime, input.bytes))
    actions.push("preview");
  if (hasPath) {
    // A real file is already on the Host: hand it over or show it where it is.
    actions.push("copyFile");
    actions.push("copyPath");
  }
  // Bytes can always be written out through the native Save As dialog.
  if (input.bytes > 0 || hasPath) actions.push("saveAs");
  if (hasPath) actions.push("reveal");
  // T-640: an operator file that lives on the Host and belongs to a project can
  // be registered with that project's SAIPEN authority through the original-byte
  // transport. A pasted artifact has no path, so the action is absent, not broken.
  if (hasPath && input.workspacePath) actions.push("registerSaipen");
  return actions;
}

/** Decode attachment bytes as UTF-8 text; the viewer shows what fits. */
export function decodeZaicodeAttachmentText(
  bytes: Uint8Array,
  maxBytes: number = ZAICODE_ATTACHMENT_PREVIEW_MAX_BYTES,
): { text: string; truncated: boolean } {
  const slice = bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(slice);
  return { text: decoded, truncated: bytes.byteLength > maxBytes };
}

export interface ZaicodeAttachmentSaveRequest {
  data: ArrayBuffer;
  suggestedName: string;
}

export interface ZaicodeAttachmentActionDeps {
  readBytes: (signal?: AbortSignal) => Promise<{ bytes: Uint8Array; mediaType: string }>;
  openPreview?: (input: { fileName: string; mime: string; content: string; truncated: boolean }) => void;
  saveFile?: (request: ZaicodeAttachmentSaveRequest) => Promise<{ success: boolean; canceled?: boolean; error?: string }>;
  writeClipboardFiles?: (paths: readonly string[]) => Promise<{ success: boolean; files?: number; error?: string }>;
  writeClipboardText?: (text: string) => Promise<void>;
  openInFileManager?: (path: string) => Promise<{ success: boolean; error?: string }>;
  /** T-640: the Host runs the fixed SAIPEN capture argv; absent on Web. */
  registerSaipenSource?: (request: {
    workspacePath: string;
    filePath: string;
  }) => Promise<{ ok: boolean; receipt?: string; code?: string; detail?: string }>;
  notify?: (message: string, variant: "info" | "warning") => void;
}

export interface ZaicodeAttachmentActionResult {
  ok: boolean;
  message: string;
  messageId?: string;
  messageValues?: Record<string, string | number>;
}

/** Format a result/notice message id when a formatter is present; English mirror otherwise. */
export function zaicodeAttachmentMessageText(
  message: string,
  messageId: string | undefined,
  messageValues: Record<string, string | number> | undefined,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  return fmt && messageId ? fmt(messageId, messageValues) : message;
}

/**
 * A validation failure arrives as a zod error whose `message` is the whole issue
 * array on one line. The operator needs the sentence, not the structure.
 *
 * T-662: the `issues` array is only present when the failure stays in-process.
 * A Host/IPC failure can arrive with the issue serialized INTO the message
 * (`{"code":"custom","path":[],"mediaType":[],"message":"…"}`), and then the
 * operator saw the machine payload. The same shape is read out of the text.
 */
function attachmentIssueSentence(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const sentence = attachmentIssueSentence(entry);
      if (sentence) return sentence;
    }
    return null;
  }
  if (value && typeof value === "object") {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message.trim();
  }
  return null;
}

function serializedIssueSentence(text: string): { lookedLikePayload: boolean; sentence: string | null } {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return { lookedLikePayload: false, sentence: null };
  }
  try {
    return { lookedLikePayload: true, sentence: attachmentIssueSentence(JSON.parse(trimmed)) };
  } catch {
    return { lookedLikePayload: false, sentence: null };
  }
}

/** What the operator reads when a machine payload carries no sentence at all. */
const UNREADABLE_ATTACHMENT_REFUSAL = "the attachment was refused by validation";
const UNREADABLE_ATTACHMENT_REFUSAL_ID = "zaicode.attachmentAction.refusedByValidation";

function describeAttachmentError(error: unknown): string {
  if (error instanceof Error) {
    const fromIssues = attachmentIssueSentence((error as Error & { issues?: unknown }).issues);
    if (fromIssues) return fromIssues;
    const serialized = serializedIssueSentence(error.message);
    if (serialized.sentence) return serialized.sentence;
    // Parsed JSON with no human sentence is still a machine payload: never echo it.
    if (serialized.lookedLikePayload) return UNREADABLE_ATTACHMENT_REFUSAL_ID;
    return error.message;
  }
  return attachmentIssueSentence(error) ?? String(error);
}

/**
 * Run one action and report exactly what happened. Every failure is spoken:
 * a menu entry that silently does nothing is the bug this replaces.
 */
export async function dispatchZaicodeAttachmentAction(
  action: ZaicodeAttachmentActionId,
  input: ZaicodeAttachmentActionInput,
  deps: ZaicodeAttachmentActionDeps,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): Promise<ZaicodeAttachmentActionResult> {
  const say = (message: string, variant: "info" | "warning", messageId?: string, messageValues?: Record<string, string | number>) =>
    deps.notify?.(zaicodeAttachmentMessageText(message, messageId, messageValues, fmt), variant);
  const done = (ok: boolean, message: string, messageId?: string, messageValues?: Record<string, string | number>): ZaicodeAttachmentActionResult =>
    ({ ok, message, ...(messageId ? { messageId, messageValues } : {}) });
  const name = input.fileName;
  try {
    switch (action) {
      case "preview": {
        if (!deps.openPreview) return done(false, "Preview is not available", "zaicode.attachmentAction.previewUnavailable");
        const { bytes, mediaType } = await deps.readBytes();
        const { text, truncated } = decodeZaicodeAttachmentText(bytes);
        deps.openPreview({ fileName: name, mime: mediaType || input.mime, content: text, truncated });
        return done(true, truncated ? `Preview of ${name} (truncated)` : `Preview of ${name}`, truncated ? "zaicode.attachmentAction.previewOfTruncated" : "zaicode.attachmentAction.previewOf", { name });
      }
      case "saveAs": {
        if (!deps.saveFile) return done(false, "Save As is not available on this platform", "zaicode.attachmentAction.saveAsUnavailable");
        const { bytes } = await deps.readBytes();
        const result = await deps.saveFile({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
          suggestedName: name,
        });
        if (!result.success) {
          if (result.canceled) return done(false, `Save As cancelled for ${name}`, "zaicode.attachmentAction.saveAsCancelled", { name });
          const reason = result.error ?? "unknown error";
          say(`Could not save ${name}: ${reason}`, "warning", "zaicode.attachmentAction.couldNotSave", { name, reason });
          return done(false, reason);
        }
        say(`Saved ${name}`, "info", "zaicode.attachmentAction.saved", { name });
        return done(true, `Saved ${name}`, "zaicode.attachmentAction.saved", { name });
      }
      case "copyFile": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.writeClipboardFiles)
          return done(false, "This attachment has no local file to copy", "zaicode.attachmentAction.noLocalFileToCopy");
        const result = await deps.writeClipboardFiles([input.localPath!]);
        if (!result.success) {
          const reason = result.error ?? "clipboard_write_failed";
          say(`Could not copy ${name} as a file: ${reason}`, "warning", "zaicode.attachmentAction.couldNotCopyFile", { name, reason });
          return done(false, reason);
        }
        say(`${name} copied as a file`, "info", "zaicode.attachmentAction.copiedAsFile", { name });
        return done(true, `Copied ${name} as a file`, "zaicode.attachmentAction.copiedAsFileResult", { name });
      }
      case "copyPath": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.writeClipboardText)
          return done(false, "This attachment has no local path", "zaicode.attachmentAction.noLocalPathToCopy");
        await deps.writeClipboardText(input.localPath!);
        say("Path copied", "info", "zaicode.attachmentAction.pathCopied");
        return done(true, "Path copied", "zaicode.attachmentAction.pathCopied");
      }
      case "reveal": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.openInFileManager)
          return done(false, "This attachment has no local file to reveal", "zaicode.attachmentAction.noLocalFileToReveal");
        const result = await deps.openInFileManager(input.localPath!);
        if (!result.success) {
          const reason = result.error ?? "open_failed";
          say(`Could not open the folder for ${name}: ${reason}`, "warning", "zaicode.attachmentAction.couldNotOpenFolder", { name, reason });
          return done(false, reason);
        }
        return done(true, `Opened the folder for ${name}`, "zaicode.attachmentAction.folderOpened", { name });
      }
      case "registerSaipen": {
        const workspacePath = input.workspacePath;
        if (
          !workspacePath ||
          !isZaicodeLocalAttachmentPath(input.localPath) ||
          !deps.registerSaipenSource
        )
          return done(false, "SAIPEN registration needs a local file and a project", "zaicode.attachmentAction.registerNeedsLocal");
        const result = await deps.registerSaipenSource({
          workspacePath,
          filePath: input.localPath!,
        });
        if (!result.ok) {
          const reason = result.code ?? "UNKNOWN";
          // A refusal is spoken with the Host's own reason; half-success would be
          // indistinguishable from "nothing happened".
          say(
            `SAIPEN refused ${name}: ${reason}${result.detail ? ` — ${result.detail}` : ""}`,
            "warning",
            result.detail ? "zaicode.attachmentAction.saipenRefusedDetail" : "zaicode.attachmentAction.saipenRefused",
            result.detail ? { name, reason, detail: result.detail } : { name, reason },
          );
          return done(false, reason);
        }
        const receipt = result.receipt ?? "receipt";
        say(`${name} registered as SAIPEN ${receipt}`, "info", "zaicode.attachmentAction.registered", { name, receipt });
        return done(true, `Registered as SAIPEN ${receipt}`, "zaicode.attachmentAction.registeredResult", { receipt });
      }
      default:
        return done(false, "Unknown attachment action", "zaicode.attachmentAction.unknownAction");
    }
  } catch (error) {
    const raw = describeAttachmentError(error);
    const isRefusalId = raw === UNREADABLE_ATTACHMENT_REFUSAL_ID;
    const message = isRefusalId ? UNREADABLE_ATTACHMENT_REFUSAL : raw;
    say(`Attachment action failed: ${message}`, "warning", "zaicode.attachmentAction.actionFailed", { error: message });
    return done(false, message, isRefusalId ? UNREADABLE_ATTACHMENT_REFUSAL_ID : "zaicode.attachmentAction.actionFailed", isRefusalId ? undefined : { error: message });
  }
}

/** The zero-copy local path a ref carries, when it carries one. */
export function zaicodeAttachmentLocalPath(ref: Pick<AttachmentRef, "ref">): string | undefined {
  return isZaicodeLocalAttachmentPath(ref.ref) ? ref.ref : undefined;
}

/** Menu labels. Plain operator-facing words, like the other zaicode panels. */
export const ZAICODE_ATTACHMENT_ACTION_LABELS: Record<ZaicodeAttachmentActionId, string> = {
  preview: "Preview",
  saveAs: "Save As…",
  copyFile: "Copy file",
  copyPath: "Copy path",
  reveal: "Show in folder",
  registerSaipen: "Register with SAIPEN",
};

export const ZAICODE_ATTACHMENT_ACTION_LABEL_IDS: Record<ZaicodeAttachmentActionId, string> = {
  preview: "zaicode.attachmentAction.preview.label",
  saveAs: "zaicode.attachmentAction.saveAs.label",
  copyFile: "zaicode.attachmentAction.copyFile.label",
  copyPath: "zaicode.attachmentAction.copyPath.label",
  reveal: "zaicode.attachmentAction.reveal.label",
  registerSaipen: "zaicode.attachmentAction.registerSaipen.label",
};
