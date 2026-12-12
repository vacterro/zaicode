import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { keepZaicodeProcessAfterQuit } from "@zcode/shared/zaicode-owned-processes";

/** An editor that fails does it at once; after this it is open. */
const EDITOR_START_MS = 1_500;

/**
 * T-818: the editor is the operator's, not ours. A plain child dies together
 * with ZAICODE on Windows, and `execFile` would also wait for the editor to be
 * closed.
 */
export const startEditor = (file: string, args: string[]): Promise<void> => {
  if (process.platform !== "win32") return promisify(execFile)(file, args).then(() => undefined);
  return new Promise((resolve, reject) => {
    const child = keepZaicodeProcessAfterQuit(
      spawn(file, args, { detached: true, stdio: "ignore", windowsHide: false }),
    );
    child.unref();
    const opened = setTimeout(resolve, EDITOR_START_MS);
    child.once("error", (error) => {
      clearTimeout(opened);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(opened);
      if (code === 0) resolve();
      else reject(new Error(`${file} exited with code ${code}`));
    });
  });
};
