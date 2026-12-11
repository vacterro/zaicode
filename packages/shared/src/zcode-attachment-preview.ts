/**
 * T-634: one allowlist for "can this attachment be previewed".
 *
 * T-479 gave the sent-message chips a text/PDF/viewer preview, and the Host's
 * preview authorization kept its own media-only list, so every text or Markdown
 * attachment was refused with `fault.attachment.previewRefNotAuthorized` even
 * though the row and the ref were the sender's own. The exact text list lives
 * here once; the Host authorizes with the full previewable set, the renderer
 * menu uses the text subset it can decode. Ownership proof stays with the
 * caller.
 */

/** Text-ish application types a code viewer can decode. */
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

function normalizeMime(mime: string): string {
  return mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** A text-decodable attachment (text/*, the exact application list, +json/+xml). */
export function isZcodeTextAttachmentMime(mime: string): boolean {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  if (normalized.startsWith("text/")) return true;
  if (TEXT_MIME_EXACT.has(normalized)) return true;
  return /\+(json|xml)$/.test(normalized);
}

/** Anything the app can render or show bytes for in a preview surface. */
export function isZcodePreviewableAttachmentMime(mime: string): boolean {
  const normalized = normalizeMime(mime);
  if (!normalized) return false;
  if (normalized.startsWith("image/") || normalized.startsWith("video/")) return true;
  if (normalized === "application/pdf") return true;
  return isZcodeTextAttachmentMime(normalized);
}
