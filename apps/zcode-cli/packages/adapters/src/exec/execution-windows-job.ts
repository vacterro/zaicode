import {
  attachProcessToWindowsJobObject,
  type WindowsJobObjectController,
} from "../mcp/windows-job-object.js";

export interface ExecutionWindowsJobHandle {
  terminate(): void;
  finish(cleanExit: boolean): void;
}

export function createExecutionWindowsJobHandle(
  platform: NodeJS.Platform,
  pid: number | undefined,
): ExecutionWindowsJobHandle | undefined {
  if (platform !== "win32" || !pid) return undefined;
  let controller: WindowsJobObjectController | undefined;
  let terminateRequested = false;
  let finished = false;
  let clean = false;

  void attachProcessToWindowsJobObject(pid, { platform }).then((attached) => {
    if (!attached) return;
    if (finished) {
      if (terminateRequested || !clean) {
        try {
          attached.terminate();
        } catch {
          // Best-effort cleanup on late attachment.
        }
        attached.close();
      } else {
        attached.detachAndClose();
      }
      return;
    }
    controller = attached;
    if (terminateRequested) {
      try {
        attached.terminate();
      } catch {
        // Best-effort cleanup alongside taskkill.
      }
    }
  });

  return {
    terminate() {
      terminateRequested = true;
      try {
        controller?.terminate();
      } catch {
        // Fallback to taskkill when job termination fails.
      }
    },
    finish(cleanExit: boolean) {
      if (finished) return;
      finished = true;
      clean = cleanExit;
      if (!controller) return;
      try {
        if (cleanExit && !terminateRequested) {
          controller.detachAndClose();
        } else {
          controller.close();
        }
      } catch {
        // Best-effort handle release.
      }
      controller = undefined;
    },
  };
}
