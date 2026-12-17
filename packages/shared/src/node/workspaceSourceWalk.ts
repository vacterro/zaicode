import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import { hashSourceFile } from "./workspaceSourceDigestCache.js";
import type { WorkspaceSourceIdentityOptions, WorkspaceSourceScanWork } from "./workspaceSourceIdentity.js";
import { isExcludedFallbackDirectory, toPosix } from "./workspaceSourceScope.js";

interface WalkedFile {
  name: string;
  digest: string;
}

// The package's typings resolve the default import to a namespace under nodenext;
// at run time it is the factory itself (same narrowing as workspaceFileIgnore.ts).
const createIgnoreMatcher = ignoreFactory as unknown as () => Ignore;

interface IgnoreScope {
  /** The directory holding the .gitignore; its rules apply at and below it. */
  directory: string;
  matcher: Ignore;
}

/** Git's precedence: the deepest .gitignore with an opinion about the path decides. */
function isIgnoredByProject(scopes: readonly IgnoreScope[], path: string, directory: boolean): boolean {
  for (let index = scopes.length - 1; index >= 0; index--) {
    const scope = scopes[index]!;
    const verdict = scope.matcher.test(`${toPosix(relative(scope.directory, path))}${directory ? "/" : ""}`);
    if (verdict.ignored) return true;
    if (verdict.unignored) return false;
  }
  return false;
}

/** Deterministic bounded walk for a workspace with no Git at all. */
export async function walkSourceFiles(
  root: string,
  options: Required<Pick<WorkspaceSourceIdentityOptions, "fresh" | "maxFiles" | "maxFileBytes" | "maxWalkDepth">> &
    { namesOnly?: boolean; stopAtLimitation?: boolean; honorIgnoreFiles?: boolean; work?: WorkspaceSourceScanWork },
  signal?: AbortSignal,
): Promise<{ files: WalkedFile[]; limitations: string[] }> {
  const files: WalkedFile[] = [];
  const limitations: string[] = [];
  const walk = async (directory: string, depth: number, inherited: readonly IgnoreScope[]): Promise<void> => {
    signal?.throwIfAborted();
    if (files.length >= options.maxFiles) {
      limitations.push("file-cap-reached");
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      limitations.push(`unreadable-directory:${toPosix(relative(root, directory)) || "."}`);
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    let scopes = inherited;
    if (options.honorIgnoreFiles && entries.some((entry) => entry.isFile() && entry.name === ".gitignore")) {
      const ignorePath = join(directory, ".gitignore");
      try {
        scopes = [...inherited, { directory, matcher: createIgnoreMatcher().add(await readFile(ignorePath, "utf8")) }];
      } catch {
        // Unknown rules: hash everything and say the scan is not complete.
        limitations.push(`unreadable-source:${toPosix(relative(root, ignorePath))}`);
      }
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (options.stopAtLimitation && limitations.length > 0) return;
      // The policy is source even when its own rules match it, and an entry it
      // ignores is no file in scope, so it cannot be one past the cap either.
      const policy = entry.isFile() && entry.name === ".gitignore";
      if (!policy && scopes.length > 0 && isIgnoredByProject(scopes, join(directory, entry.name), entry.isDirectory()))
        continue;
      if (files.length >= options.maxFiles) {
        limitations.push("file-cap-reached");
        return;
      }
      if (entry.isSymbolicLink()) {
        limitations.push(`symlink-skipped:${toPosix(relative(root, join(directory, entry.name)))}`);
        continue;
      }
      if (entry.isDirectory()) {
        const child = join(directory, entry.name);
        const relativeChild = toPosix(relative(root, child));
        if (isExcludedFallbackDirectory(relativeChild)) continue;
        if (depth >= options.maxWalkDepth) {
          limitations.push(`directory-depth-reached:${relativeChild}`);
          continue;
        }
        await walk(child, depth + 1, scopes);
        continue;
      }
      if (!entry.isFile()) continue;
      const absolute = join(directory, entry.name);
      if (options.namesOnly && options.maxFileBytes === Infinity) {
        files.push({ name: toPosix(relative(root, absolute)), digest: "" });
        continue;
      }
      const work = options.work;
      try {
        if (work) {
          work.statOperations++;
          if (!options.namesOnly) work.filesEnumerated++;
        }
        const info = await stat(absolute);
        if (info.size > options.maxFileBytes) {
          limitations.push(`oversized-source:${toPosix(relative(root, absolute))}`);
          continue;
        }
        files.push({
          name: toPosix(relative(root, absolute)),
          // Git 折叠目录只需展开路径，内容在统一的仓库摘要阶段读取。
          digest: options.namesOnly ? "" : await hashSourceFile(absolute, info, signal, { fresh: options.fresh, work }),
        });
      } catch (error) {
        signal?.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        limitations.push(
          `${code === "EUNSTABLE" ? "unstable-source" : "unreadable-source"}:${toPosix(relative(root, absolute))}`,
        );
      }
    }
  };
  await walk(root, 0, []);
  files.sort((left, right) => left.name.localeCompare(right.name));
  return { files, limitations };
}
