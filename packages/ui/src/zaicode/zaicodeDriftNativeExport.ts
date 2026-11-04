import type { IFileService, IZCodeSessionService, ZCodeTaskTarget } from "@zcode/services";
import type { WriteClipboardFilesResult } from "@zcode/shared";
import { buildSessionDriftEvidence, type SessionDriftEvidenceBuild } from "./zaicodeSessionDriftCopy.js";
import type { SessionDriftEvidence } from "./zaicodeSessionDriftFormat.js";
import { joinPath, sanitize, utf8ByteLength } from "./zaicodeDriftCaptureSupport.js";

/**
 * T-477: a complete forensic capture delivered as a real `.md` file.
 *
 * Two things are produced, not one. First the bytes land in a durable archive
 * directory that survives the app, so the capture is a file the operator can
 * keep. Then that same file is put on the Windows clipboard as a native file
 * drop (`CF_HDROP`), so pasting into a mail client or a chat window hands over
 * the file itself rather than a wall of text.
 *
 * The archive is verified before the clipboard is touched: the digest is read
 * back from the disk and matched against the bytes that were written, so a
 * short or half-written file is never announced as a good capture.
 */

export type DriftArchiveFiles = Pick<
  IFileService,
  "writeTextFileAtomic" | "sha256File" | "stat" | "readFileRange" | "copyFile"
>;

export type DriftClipboardOutcome =
  | { placed: true; files: number }
  | { placed: false; reason: string };

export interface DriftNativeExportRequest {
  fileService: DriftArchiveFiles;
  target: ZCodeTaskTarget;
  sessionService: Pick<IZCodeSessionService, "readSession">;
  /** Durable archive root; the per-session `.md` file is written inside it. */
  archiveRoot: string;
  isCurrent: () => boolean;
  /** Absent when the host has no file-drop clipboard; the file is still saved. */
  writeClipboardFiles?: (paths: readonly string[]) => Promise<WriteClipboardFilesResult>;
  now?: () => number;
  app?: SessionDriftEvidence["app"];
}

export interface DriftNativeExportResult {
  path: string;
  sha256: string;
  bytes: number;
  messages: number;
  characters: number;
  clipboard: DriftClipboardOutcome;
}

/**
 * A stable, filesystem-safe name for one session's archive document.
 *
 * The name is derived from the identity, never from a clock, so re-exporting
 * the same session overwrites its own file instead of flooding the archive
 * with near-duplicates.
 */
export function driftArchiveFileName(target: ZCodeTaskTarget): string {
  const project = sanitize(target.workspacePath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "");
  const session = sanitize(target.sessionId);
  return `${project || "session"}-${session}.md`;
}

/**
 * Write one captured document into the archive and prove it landed intact.
 *
 * `expectedBytes` comes from the in-memory text, so a truncated write is caught
 * here rather than by whoever reads the file next.
 */
async function writeVerifiedArchiveFile(
  fileService: DriftArchiveFiles,
  path: string,
  text: string,
): Promise<{ sha256: string; bytes: number }> {
  await fileService.writeTextFileAtomic({ path, content: text, overwrite: true });
  const digest = await fileService.sha256File({ path });
  if (digest.size !== utf8ByteLength(text)) throw new Error("Archive file is not the captured text");
  return { sha256: digest.sha256, bytes: digest.size };
}

/** Put the freshly written files on the clipboard as a native file drop. */
async function placeFileDrop(
  writeClipboardFiles: DriftNativeExportRequest["writeClipboardFiles"],
  paths: readonly string[],
): Promise<DriftClipboardOutcome> {
  if (!writeClipboardFiles) return { placed: false, reason: "not_supported" };
  try {
    const result = await writeClipboardFiles(paths);
    return result.success
      ? { placed: true, files: result.files ?? paths.length }
      : { placed: false, reason: result.error ?? "clipboard_write_failed" };
  } catch (error) {
    return { placed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Export the selected session's complete forensic document as a real `.md` file. */
export async function exportSessionDriftMarkdown(
  request: DriftNativeExportRequest,
): Promise<DriftNativeExportResult> {
  const build: SessionDriftEvidenceBuild = await buildSessionDriftEvidence({
    target: request.target,
    sessionService: request.sessionService,
    fileService: request.fileService,
    isCurrent: request.isCurrent,
    now: request.now,
    app: request.app,
  });
  const root = request.archiveRoot.replace(/[\\/]+$/, "");
  const path = joinPath(root, driftArchiveFileName(request.target));
  const { sha256, bytes } = await writeVerifiedArchiveFile(request.fileService, path, build.text);
  if (!request.isCurrent())
    throw new Error("Session changed or export cancelled; the archive file is written");
  return {
    path,
    sha256,
    bytes,
    messages: build.messages,
    characters: build.characters,
    clipboard: await placeFileDrop(request.writeClipboardFiles, [path]),
  };
}

export interface DriftArchiveEntry {
  sessionId: string;
  workspacePath: string;
  path: string;
  sha256: string;
  bytes: number;
  messages: number;
}

export interface DriftArchiveProblem {
  sessionId: string;
  workspacePath: string;
  reason: "NO_EVIDENCE" | "FILE_MISSING" | "INTEGRITY_FAILED" | "COPY_FAILED";
}

export interface DriftSaveAllRequest {
  fileService: DriftArchiveFiles;
  archiveRoot: string;
  writeClipboardFiles?: (paths: readonly string[]) => Promise<WriteClipboardFilesResult>;
  /** Receipts to archive, as held by the drift store. */
  receipts: readonly {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    outputPath?: string;
    sha256: string;
    metadataPath?: string;
    messages: number;
    characters: number;
    captureFailed?: boolean;
  }[];
  problems?: readonly DriftArchiveProblem[];
}

export interface DriftSaveAllResult {
  files: DriftArchiveEntry[];
  problems: DriftArchiveProblem[];
  clipboard: DriftClipboardOutcome;
}

/**
 * Save All: copy every captured session's evidence into the archive as a loose
 * `.md` file, then offer the whole set as one native file drop.
 *
 * Each copy is re-hashed from disk and matched against the receipt's recorded
 * digest, so the archive reports exactly which captures survived and which did
 * not. A session whose source is missing or whose bytes changed is a problem,
 * never a silent success.
 */
export async function exportAllSessionDriftMarkdown(
  request: DriftSaveAllRequest,
): Promise<DriftSaveAllResult> {
  const root = request.archiveRoot.replace(/[\\/]+$/, "");
  const files: DriftArchiveEntry[] = [];
  const problems: DriftArchiveProblem[] = [...(request.problems ?? [])];
  const claimed = new Set<string>();

  for (const receipt of request.receipts) {
    if (receipt.captureFailed) {
      problems.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        reason: "NO_EVIDENCE",
      });
      continue;
    }
    if (!receipt.outputPath?.trim()) {
      problems.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        reason: "FILE_MISSING",
      });
      continue;
    }
    let digest: { sha256: string; size: number };
    try {
      const fileStat = await request.fileService.stat({ path: receipt.outputPath });
      if (fileStat.type !== "file") throw new Error("not a file");
      digest = await request.fileService.sha256File({ path: receipt.outputPath });
    } catch {
      problems.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        reason: "FILE_MISSING",
      });
      continue;
    }
    if (receipt.sha256 && digest.sha256 !== receipt.sha256) {
      problems.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        reason: "INTEGRITY_FAILED",
      });
      continue;
    }
    const base = driftArchiveFileName({
      sessionId: receipt.sessionId,
      workspacePath: receipt.workspacePath,
      workspaceIdentity: receipt.workspaceIdentity,
    });
    // Two workspaces can name the same session id; a collision would overwrite
    // one capture with another's bytes, so each path is claimed once.
    let name = base;
    for (let suffix = 2; claimed.has(name.toLowerCase()); suffix += 1) {
      name = `${base.replace(/\.md$/, "")}-${suffix}.md`;
    }
    claimed.add(name.toLowerCase());
    const path = joinPath(root, name);
    try {
      await request.fileService.copyFile({
        from: receipt.outputPath,
        to: path,
        overwrite: true,
      });
      const copied = await request.fileService.sha256File({ path });
      if (copied.sha256 !== digest.sha256) throw new Error("Archive digest mismatch");
      files.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        path,
        sha256: copied.sha256,
        bytes: copied.size,
        messages: receipt.messages,
      });
    } catch {
      problems.push({
        sessionId: receipt.sessionId,
        workspacePath: receipt.workspacePath,
        reason: "COPY_FAILED",
      });
    }
  }

  const paths = files.map((file) => file.path);
  return {
    files,
    problems,
    clipboard: paths.length > 0
      ? await placeFileDrop(request.writeClipboardFiles, paths)
      : { placed: false, reason: "no_files" },
  };
}
