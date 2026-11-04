/**
 * T-477: put real files on the Windows clipboard as a native file drop.
 *
 * The drift capture centre already writes whole forensic transcripts as real
 * `.md` files, but the only way to hand one to another application was a
 * text clipboard write. A text paste loses the file (name, bytes) and a
 * multi-file selection is impossible at all, so the operator could not attach
 * an evidence file to a mail client, an editor or Explorer.
 *
 * Electron's `clipboard.writeBuffer("FileNameW", ...)` does NOT do this: it
 * registers a CUSTOM format by that name, not the predefined `CF_HDROP`
 * (format id 15) that Windows applications paste from, so Explorer shows
 * "no files". The Shell API that writes the real `CF_HDROP` is reached
 * through `System.Windows.Forms.Clipboard.SetFileDropList`, which is what
 * this module drives.
 *
 * The decision of WHICH paths may be announced is pure and lives here, not in
 * the handler, so it can be exercised directly instead of asserted through
 * source text. Nothing here imports electron, so it is testable standalone.
 */

/** One path list never announces more files than the shell can paste at once. */
export const CLIPBOARD_FILE_DROP_MAX_FILES = 512;
/** Windows `MAX_PATH`-sized bound; a longer path would be silently truncated. */
export const CLIPBOARD_FILE_DROP_MAX_PATH_LENGTH = 1024;
const MAX_TOTAL_CHARACTERS = 64 * 1024;

/** A drive-letter, UNC or POSIX-absolute path; relative paths are ambiguous. */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]|\/)/;

/**
 * A control character in a path cannot be told apart from our own separator
 * once the list is joined, so it is refused rather than smuggled through.
 */
// eslint-disable-next-line no-control-regex -- Windows forbids these in file names.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export type ClipboardFileDropValidation =
  | { ok: true; paths: string[] }
  | { ok: false; reason: string };

/**
 * Validate the paths a file drop may announce.
 *
 * Repeats are dropped and the order is preserved: pasting the same evidence
 * file twice is never what the operator asked for.
 */
export function validateClipboardFileDropPaths(value: unknown): ClipboardFileDropValidation {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "no_paths" };
  }
  if (value.length > CLIPBOARD_FILE_DROP_MAX_FILES) {
    return { ok: false, reason: "too_many_paths" };
  }
  const paths: string[] = [];
  let total = 0;
  for (const entry of value) {
    if (typeof entry !== "string") return { ok: false, reason: "invalid_path" };
    const path = entry.trim();
    if (!path) return { ok: false, reason: "invalid_path" };
    if (path.length > CLIPBOARD_FILE_DROP_MAX_PATH_LENGTH) {
      return { ok: false, reason: "path_too_long" };
    }
    if (!ABSOLUTE_PATH.test(path)) return { ok: false, reason: "path_not_absolute" };
    if (CONTROL_CHARACTER.test(path)) return { ok: false, reason: "path_has_control_character" };
    if (paths.includes(path)) continue;
    paths.push(path);
    total += path.length;
  }
  if (paths.length === 0) return { ok: false, reason: "no_paths" };
  if (total > MAX_TOTAL_CHARACTERS) return { ok: false, reason: "too_many_paths" };
  return { ok: true, paths };
}

/**
 * The PowerShell program that writes a real `CF_HDROP`.
 *
 * `paths` arrives as `$zcodeArg0`, one path per line, bound by
 * `createEncodedPowerShellArgs` (base64 UTF-16 `-EncodedCommand`), so a path
 * containing a quote, a space or a semicolon is data and never script text.
 * A failure exits non-zero and prints `reason=<code>` for the handler to
 * report; it never silently publishes a partial list.
 */
export const WINDOWS_FILE_DROP_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop;",
  "$zcodeDropList=$null;",
  "try{",
  "$zcodeDropList=New-Object System.Collections.Specialized.StringCollection;",
  "}catch{",
  "[Console]::Error.WriteLine('reason=shell_unavailable');",
  "exit 21;",
  "};",
  "$zcodeMissing=0;",
  "$zcodePaths=@($zcodeArg0 -split \"`n\" | Where-Object { $_.Length -gt 0 });",
  "foreach($zcodePath in $zcodePaths){",
  "if(-not [System.IO.File]::Exists($zcodePath)){$zcodeMissing=$zcodeMissing+1;continue};",
  "[void]$zcodeDropList.Add($zcodePath);",
  "};",
  "if($zcodeMissing -gt 0){",
  "[Console]::Error.WriteLine('reason=file_missing');",
  "exit 22;",
  "};",
  "if($zcodeDropList.Count -eq 0){",
  "[Console]::Error.WriteLine('reason=no_paths');",
  "exit 23;",
  "};",
  "try{",
  "[System.Windows.Forms.Clipboard]::SetFileDropList($zcodeDropList);",
  "}catch{",
  "[Console]::Error.WriteLine('reason=clipboard_write_failed');",
  "exit 24;",
  "};",
  "[Console]::Out.WriteLine('files={0}' -f $zcodeDropList.Count);",
].join("");

/** Join validated paths into the single encoded argument the script decodes. */
export function encodeFileDropPaths(paths: readonly string[]): string {
  return paths.join("\n");
}
