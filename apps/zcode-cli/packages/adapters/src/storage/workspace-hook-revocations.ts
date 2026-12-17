import { readFile } from "node:fs/promises";
import type { WorkspaceHookRevocation } from "@zcode/contracts";
import {
  parseWorkspaceHookRevocations,
  serializeWorkspaceHookRevocations,
} from "@zcode/contracts";

/** `undefined` = the file exists but cannot be read or parsed (fail closed). */
export async function readWorkspaceHookRevocations(
  path: string,
): Promise<WorkspaceHookRevocation[] | undefined> {
  try {
    return parseWorkspaceHookRevocations(await readFile(path, "utf8"));
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? [] : undefined;
  }
}

/**
 * Adds revokes to the file; the caller holds the trust store lock. An unreadable
 * file is refused, not replaced: replacing it would forget earlier revokes.
 */
export async function writeWorkspaceHookRevocations(input: {
  path: string;
  workspaceIdentity: string;
  digests: readonly string[];
  revokedAt: string;
  write: (path: string, content: string) => Promise<void>;
}): Promise<void> {
  if (input.digests.length === 0) return;
  const current = await readWorkspaceHookRevocations(input.path);
  if (!current) throw new Error(`Workspace Hook revocations are unreadable: ${input.path}`);
  const digests = new Set(input.digests);
  const kept = current.filter(
    (record) =>
      record.workspaceIdentity !== input.workspaceIdentity ||
      !digests.has(record.hookDeclarationDigest),
  );
  const added = [...digests].map((hookDeclarationDigest) => ({
    workspaceIdentity: input.workspaceIdentity,
    hookDeclarationDigest,
    revokedAt: input.revokedAt,
  }));
  await input.write(input.path, serializeWorkspaceHookRevocations([...kept, ...added]));
}
