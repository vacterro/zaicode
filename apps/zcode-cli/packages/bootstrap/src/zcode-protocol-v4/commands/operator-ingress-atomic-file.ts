// T-756: the one durable write primitive every authority record uses. A
// same-directory staging file is fsynced then renamed, so a reader sees either
// the previous record or the new one, never a torn body.
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

export interface AtomicFileDeps {
  mkdir: typeof mkdir;
  open: typeof open;
  rename: typeof rename;
  rm: typeof rm;
  writeFile: typeof writeFile;
}

const DEFAULT_ATOMIC_DEPS: AtomicFileDeps = { mkdir, open, rename, rm, writeFile };

/** Write JSON through a same-directory staging file, fsync it, then rename. */
export async function writeAtomicJsonFile(
  path: string,
  value: unknown,
  deps: AtomicFileDeps = DEFAULT_ATOMIC_DEPS,
): Promise<void> {
  await deps.mkdir(dirname(path), { recursive: true });
  const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let handle: FileHandle | null = null;
  try {
    handle = await deps.open(staging, "w");
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8" });
    await handle.sync();
  } finally {
    await handle?.close();
  }
  try {
    await deps.rename(staging, path);
  } catch (error) {
    await deps.rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
}
