import { useCallback, useEffect, useRef, useState } from "react";
import { ZCODE_VERSION, ZCODE_COMMIT, ZCODE_BUILD_TIME } from "@zcode/shared";
import type { IFileService, ZCodeTaskTarget } from "@zcode/services";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { copySessionDriftEvidence } from "./zaicodeSessionDriftCopy.js";
import { exportSessionDriftMarkdown } from "./zaicodeDriftNativeExport.js";
import { useDriftCaptureStore } from "./zaicodeDriftCaptureStore.js";
import { joinPath } from "./zaicodeDriftCaptureSupport.js";
import { uiLocale, zaicodeActiveText } from "@/i18n/activeText.js";

export type SessionCopyState = {
  status: "idle" | "reading" | "copied" | "error";
  detail?: string;
};

type SessionCopyView = SessionCopyState & { identity: string };

/**
 * The durable archive directory for loose per-session `.md` captures.
 *
 * It is the same vault the capture center and Save All use, resolved from the
 * configured storage root or the app data workspace, so a single session's
 * saved file and the bulk export never land in two different archives.
 */
export async function resolveDriftNativeArchiveRoot(
  fileService: Pick<IFileService, "ensureConversationWorkspace">,
  storageRoot: string,
): Promise<string> {
  const configured = storageRoot.trim();
  if (configured) return joinPath(configured, "archive");
  const workspace = await fileService.ensureConversationWorkspace();
  return joinPath(workspace.path.replace(/[\\/]+$/, ""), "session-drift-vault", "archive");
}

export function useZaicodeSessionDriftCopy(target: ZCodeTaskTarget | null, ready: boolean) {
  const services = useServices();
  const platform = useOptionalPlatform();
  const identity = target
    ? JSON.stringify([
        target.workspaceIdentity?.trim() || target.workspacePath,
        target.remoteSessionId ?? "",
        target.sessionId,
      ])
    : "draft";
  const latest = useRef({ identity, services, platform, ready });
  latest.current = { identity, services, platform, ready };
  const mounted = useRef(true);
  const pending = useRef<object | null>(null);
  const [view, setView] = useState<SessionCopyView>({ identity, status: "idle" });
  const [saveView, setSaveView] = useState<SessionCopyView>({ identity, status: "idle" });
  useEffect(() => {
    mounted.current = true;
    // 同一 session ID 失去可用快照也必须取消取证；恢复可用时不能残留永久 Reading 状态。
    if (!ready) {
      setView({ identity, status: "idle" });
      setSaveView({ identity, status: "idle" });
    }
    return () => {
      mounted.current = false;
      pending.current = null;
    };
  }, [identity, services, platform, ready]);

  /**
   * One in-flight operation at a time across copy and save: both read the same
   * session, and `isCurrent` stays false once identity, readiness, platform or
   * the mounted window changes under an operation still in flight.
   */
  const begin = useCallback(() => {
    const operation = {};
    pending.current = operation;
    const captured = latest.current;
    return {
      isCurrent: () =>
        mounted.current &&
        latest.current.ready &&
        pending.current === operation &&
        latest.current.identity === captured.identity &&
        latest.current.services === captured.services &&
        latest.current.platform === captured.platform,
      done: () => {
        if (pending.current === operation) pending.current = null;
      },
    };
  }, []);

  const enabled = Boolean(target && ready && platform?.writeClipboardText);
  const onCopy = useCallback(
    async () => {
      if (!target || !ready || !platform?.writeClipboardText || pending.current) return;
      const run = begin();
      setView({ identity, status: "reading" });
      try {
        const result = await copySessionDriftEvidence({
          target,
          sessionService: services.zcodeSessionService,
          fileService: services.fileService,
          writeClipboardText: (text) => platform.writeClipboardText!(text),
          isCurrent: run.isCurrent,
          app: { version: ZCODE_VERSION, commit: ZCODE_COMMIT, buildTime: ZCODE_BUILD_TIME },
        });
        if (run.isCurrent())
          setView({
            identity,
            status: "copied",
            detail: zaicodeActiveText("zaicode.driftCopy.copied", { messages: result.messages, characters: result.characters.toLocaleString(uiLocale()) }),
          });
      } catch (error) {
        if (run.isCurrent())
          setView({
            identity,
            status: "error",
            detail: error instanceof Error ? error.message : String(error),
          });
      } finally {
        run.done();
      }
    },
    [target, ready, platform, identity, services, begin],
  );

  // T-477: the same complete capture is written to the durable archive as a
  // real .md file, then handed to the OS clipboard as a native file drop.
  const onSaveFile = useCallback(
    async (archiveRootOverride?: string) => {
      if (!target || !ready || pending.current) return;
      const run = begin();
      setSaveView({ identity, status: "reading" });
      try {
        const archiveRoot =
          archiveRootOverride?.trim() ||
          (await resolveDriftNativeArchiveRoot(
            services.fileService,
            useDriftCaptureStore.getState().settings.storageRoot,
          ));
        const result = await exportSessionDriftMarkdown({
          fileService: services.fileService,
          sessionService: services.zcodeSessionService,
          target,
          archiveRoot,
          isCurrent: run.isCurrent,
          writeClipboardFiles: platform?.writeClipboardFiles
            ? (paths) => platform.writeClipboardFiles!(paths)
            : undefined,
          app: { version: ZCODE_VERSION, commit: ZCODE_COMMIT, buildTime: ZCODE_BUILD_TIME },
        });
        if (run.isCurrent())
          setSaveView({
            identity,
            status: "copied",
            detail: result.clipboard.placed
              ? zaicodeActiveText("zaicode.driftCopy.savedAndCopied", { messages: result.messages, path: result.path })
              : zaicodeActiveText("zaicode.driftCopy.savedOnly", { messages: result.messages, path: result.path, reason: result.clipboard.reason }),
          });
      } catch (error) {
        if (run.isCurrent())
          setSaveView({
            identity,
            status: "error",
            detail: error instanceof Error ? error.message : String(error),
          });
      } finally {
        run.done();
      }
    },
    [target, ready, platform, identity, services, begin],
  );

  const idle = { status: "idle" as const };
  return {
    enabled,
    onCopy,
    onSaveFile,
    canSaveFile: enabled,
    state: view.identity === identity ? view : idle,
    saveState: saveView.identity === identity ? saveView : idle,
  };
}
