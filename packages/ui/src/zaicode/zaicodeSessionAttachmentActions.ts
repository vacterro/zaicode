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

export type ZaicodeAttachmentActionId = "preview" | "saveAs" | "copyFile" | "reveal" | "copyPath";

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

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/javascript",
  "application/typescript",
  "application/x-sh",
]);

/**
 * A text-decodable, small enough attachment can be previewed in the code
 * viewer. Binary documents (docx/xlsx/zip) are not previewable here: their
 * bytes are offered through Save As instead, never half-rendered.
 */
export function isZaicodePreviewableAttachment(
  mime: string,
  bytes: number,
  maxBytes: number = ZAICODE_ATTACHMENT_PREVIEW_MAX_BYTES,
): boolean {
  if (bytes > maxBytes) return false;
  const normalized = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized.startsWith("text/")) return true;
  if (TEXT_MIME_EXACT.has(normalized)) return true;
  return /\+(json|xml)$/.test(normalized);
}

export interface ZaicodeAttachmentActionInput {
  fileName: string;
  mime: string;
  bytes: number;
  /** Absolute Host path when the ref carries one (zero-copy desktop upload). */
  localPath?: string;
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
  notify?: (message: string, variant: "info" | "warning") => void;
}

export interface ZaicodeAttachmentActionResult {
  ok: boolean;
  message: string;
}

/**
 * Run one action and report exactly what happened. Every failure is spoken:
 * a menu entry that silently does nothing is the bug this replaces.
 */
export async function dispatchZaicodeAttachmentAction(
  action: ZaicodeAttachmentActionId,
  input: ZaicodeAttachmentActionInput,
  deps: ZaicodeAttachmentActionDeps,
): Promise<ZaicodeAttachmentActionResult> {
  const say = (message: string, variant: "info" | "warning") => deps.notify?.(message, variant);
  const name = input.fileName;
  try {
    switch (action) {
      case "preview": {
        if (!deps.openPreview) return { ok: false, message: "Preview is not available" };
        const { bytes, mediaType } = await deps.readBytes();
        const { text, truncated } = decodeZaicodeAttachmentText(bytes);
        deps.openPreview({ fileName: name, mime: mediaType || input.mime, content: text, truncated });
        return { ok: true, message: truncated ? `Preview of ${name} (truncated)` : `Preview of ${name}` };
      }
      case "saveAs": {
        if (!deps.saveFile) return { ok: false, message: "Save As is not available on this platform" };
        const { bytes } = await deps.readBytes();
        const result = await deps.saveFile({
          data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
          suggestedName: name,
        });
        if (!result.success) {
          if (result.canceled) return { ok: false, message: `Save As cancelled for ${name}` };
          const reason = result.error ?? "unknown error";
          say(`Could not save ${name}: ${reason}`, "warning");
          return { ok: false, message: reason };
        }
        say(`Saved ${name}`, "info");
        return { ok: true, message: `Saved ${name}` };
      }
      case "copyFile": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.writeClipboardFiles)
          return { ok: false, message: "This attachment has no local file to copy" };
        const result = await deps.writeClipboardFiles([input.localPath!]);
        if (!result.success) {
          const reason = result.error ?? "clipboard_write_failed";
          say(`Could not copy ${name} as a file: ${reason}`, "warning");
          return { ok: false, message: reason };
        }
        say(`${name} copied as a file`, "info");
        return { ok: true, message: `Copied ${name} as a file` };
      }
      case "copyPath": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.writeClipboardText)
          return { ok: false, message: "This attachment has no local path" };
        await deps.writeClipboardText(input.localPath!);
        say("Path copied", "info");
        return { ok: true, message: "Path copied" };
      }
      case "reveal": {
        if (!isZaicodeLocalAttachmentPath(input.localPath) || !deps.openInFileManager)
          return { ok: false, message: "This attachment has no local file to reveal" };
        const result = await deps.openInFileManager(input.localPath!);
        if (!result.success) {
          const reason = result.error ?? "open_failed";
          say(`Could not open the folder for ${name}: ${reason}`, "warning");
          return { ok: false, message: reason };
        }
        return { ok: true, message: `Opened the folder for ${name}` };
      }
      default:
        return { ok: false, message: "Unknown attachment action" };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    say(`Attachment action failed: ${message}`, "warning");
    return { ok: false, message };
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
};
