import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import {
  hashSourceFile,
  MAX_CACHED_SOURCE_DIGESTS,
  workspaceSourceIdentityDigestCacheStats,
  type SourceHashWork,
} from "./workspaceSourceDigestCache.js";
import {
  isExcludedFallbackDirectory,
  isExcludedTrackedSourcePath,
  REPOSITORY_DISCOVERY_EXCLUDED_DIRECTORY_NAMES,
  WORKSPACE_NO_GIT_SOURCE_SCOPE_VERSION,
  WORKSPACE_SOURCE_SCOPE_VERSION,
} from "./workspaceSourceScope.js";

export { WORKSPACE_SOURCE_SCOPE_VERSION, workspaceSourceIdentityDigestCacheStats };
export { WORKSPACE_SOURCE_ROOTS } from "./workspaceSourceScope.js";

/**
 * Content-sensitive workspace source identity.
 *
 * Why this exists: a Git status list is not a content fingerprint. `git status
 * --porcelain` prints the same ` M app.js` line for every possible content of
 * app.js, so two different dirty trees produced the same "source identity" and
 * stale verification evidence kept authorising a changed target (T-659 /
 * SAIHANDOFF MODE 2 §4).
 *
 * The identity hashes the actual bytes of every tracked and relevant untracked
 * source file, plus the Git HEAD it was read under. Files are enumerated by Git
 * (`ls-files --cached --others --exclude-standard`) so the project's own
 * .gitignore policy is the ONE exclusion authority: generated artifacts,
 * dependencies and build output stay out without a second hand-maintained list.
 *
 * Nested repositories are included. A workspace whose product lives in its own
 * Git repository (ignored by the outer one) would otherwise fingerprint none of
 * the code being changed. Each nested repository contributes its own HEAD plus
 * its own content digest, keyed by its path inside the workspace.
 *
 * A workspace without Git falls back to a bounded content walk that still obeys
 * the project's own .gitignore files (T32): a project that writes its ignored
 * logs while a Director watches it must not look like changed source. The result
 * is explicitly NOT authoritative when the walk was truncated; callers that gate
 * completion must fail closed rather than treat a partial scan as identity.
 */

export interface WorkspaceSourceIdentity {
  /**
   * `content:<sha256>` for a Git workspace (root plus nested repositories) or
   * `no-git:<sha256>` for the bounded fallback. Empty only for a missing root.
   */
  identity: string;
  /** The workspace root's own Git HEAD. Null without Git. */
  revision: string | null;
  /** True when any included repository or the fallback walk saw changed bytes. */
  dirty: boolean;
  /** Repositories contributing to the identity (1 for a single-repo workspace). */
  repos: number;
  /** Source files hashed. */
  files: number;
  /** True when a limit or unreadable entry means the identity is not complete. */
  truncated: boolean;
  /** Why the identity is not complete. Empty when `authoritative` is true. */
  limitations: readonly string[];
  /** Callers may rely on this identity only when true. */
  authoritative: boolean;
}

export interface WorkspaceSourceIdentityOptions {
  signal?: AbortSignal;
  /** Bypass cached digests: use for consequential verification, not idle ticks. */
  fresh?: boolean;
  /** Git status is a display fact, not part of the identity; audit scans skip it. */
  withDirty?: boolean;
  gitTimeoutMs?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxWalkDepth?: number;
  /**
   * Stop at the first limitation and return no identity. For callers that can
   * only use an authoritative one, hashing a workspace already known to be
   * incomplete reads gigabytes for an answer they must discard.
   */
  authoritativeOnly?: boolean;
  work?: WorkspaceSourceScanWork;
}

export interface WorkspaceSourceScanWork extends SourceHashWork {
  filesEnumerated: number;
}

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_FILES = MAX_CACHED_SOURCE_DIGESTS;
const DEFAULT_MAX_WALK_DEPTH = 12;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);

interface RepoIdentity {
  path: string;
  revision: string;
  digest: string;
  files: number;
  dirty: boolean;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function emptyIdentity(limitations: readonly string[]): WorkspaceSourceIdentity {
  return {
    identity: "",
    revision: null,
    dirty: false,
    repos: 0,
    files: 0,
    truncated: limitations.length > 0,
    limitations,
    authoritative: false,
  };
}

async function git(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  try {
    const result = (await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      timeout: timeoutMs,
      signal,
      windowsHide: true,
    })) as { stdout: string };
    return result.stdout;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * Every `.git`-bearing directory at or below `root`, excluding generated trees.
 *
 * MODE 2 §6: a nested repository is not a wall. A workspace may hold a
 * repository inside a repository, and the discovery walk must reach it. The walk
 * is bounded by depth and by a directory budget; both bounds are REPORTED as
 * limitations, because a bounded discovery may not claim complete coverage.
 */
async function discoverGitRepositoryRoots(
  root: string,
  maxDepth: number,
  timeoutMs: number,
  signal?: AbortSignal,
  work?: WorkspaceSourceScanWork,
): Promise<{ roots: string[]; limitations: string[] }> {
  const found = new Set<string>();
  const limitations: string[] = [];
  const maxDirectories = 4_000;
  let visited = 0;
  const gitMetadataType = (directory: string): "directory" | "other" | "absent" => {
    try {
      // A linked Git worktree has a `.git` FILE pointing at another checkout
      // (the `work/_sync/wt-*` copies in this workspace). Counting it as a
      // nested repository would re-hash one repository as several and treat an
      // operational copy as product source. The workspace ROOT may still be a
      // worktree; only nested discovery requires a real repository directory.
      if (work) work.statOperations++;
      return statSync(join(directory, ".git")).isDirectory() ? "directory" : "other";
    } catch {
      return "absent";
    }
  };
  const hasGitMetadata = (directory: string): boolean => existsSync(join(directory, ".git"));
  if (hasGitMetadata(root)) found.add(resolve(root));
  const walk = async (directory: string, depth: number, ignored: ReadonlySet<string>): Promise<void> => {
    signal?.throwIfAborted();
    if (visited >= maxDirectories) {
      if (!limitations.includes("discovery-directory-cap-reached")) {
        limitations.push("discovery-directory-cap-reached");
      }
      return;
    }
    visited += 1;
    if (found.has(directory)) {
      const output = await git(directory, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], timeoutMs, signal);
      if (output !== null) {
        ignored = new Set(output.split("\0").filter((entry) => entry.endsWith("/")).map((entry) => resolve(directory, entry)));
      }
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      limitations.push(`discovery-unreadable:${toPosix(relative(root, directory)) || "."}`);
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isDirectory() || REPOSITORY_DISCOVERY_EXCLUDED_DIRECTORY_NAMES.has(entry.name)) continue;
      const child = join(directory, entry.name);
      const metadataType = gitMetadataType(child);
      const repository = metadataType === "directory";
      // A `.git` FILE marks a linked worktree or submodule: a checkout of a
      // repository that lives elsewhere. It is neither this workspace's source
      // nor a nested product repository. Do not descend into it -- its tree can
      // be another complete product copy, and its depth is not a limitation of
      // the source this identity claims to cover.
      if (metadataType === "other") continue;
      // Git 的忽略规则确认生成目录后才跳过仓库探测；跟踪文件仍由 Git 单独枚举。
      if (!repository && ignored.has(child) &&
        /^(?:dist-.+|bundled-agents|mock-cdn|\.e2e-.+|\.tools)$/.test(entry.name)) continue;
      if (depth >= maxDepth) {
        const label = `discovery-depth-reached:${toPosix(relative(root, child))}`;
        if (!limitations.includes(label)) limitations.push(label);
        continue;
      }
      if (repository) found.add(resolve(child));
      // Do not stop at the repository boundary: deeper repositories still count.
      await walk(child, depth + 1, ignored);
    }
  };
  await walk(root, 0, new Set());
  return {
    roots: [...found].sort((left, right) => left.localeCompare(right)),
    limitations,
  };
}

async function hashRepository(
  repositoryRoot: string,
  timeoutMs: number,
  maxFileBytes: number,
  maxFiles: number,
  fresh: boolean,
  withDirty: boolean,
  authoritativeOnly: boolean,
  signal?: AbortSignal,
  work?: WorkspaceSourceScanWork,
): Promise<{ repo: RepoIdentity | null; limitations: string[] }> {
  const limitations: string[] = [];
  const revisionOutput = await git(repositoryRoot, ["rev-parse", "HEAD"], timeoutMs, signal);
  if (revisionOutput === null) {
    return { repo: null, limitations: [`git-unreadable:${toPosix(repositoryRoot)}`] };
  }
  const revision = revisionOutput.trim();
  // MODE 2 §6: the project's own .gitignore is the ONE exclusion authority.
  // No hand-maintained source-root list may narrow the scope, because a fixed
  // list derived from one build layout silently omits everything else.
  // `--directory` collapses untracked directories, which keeps Git from walking
  // a large ignored tree (the ZAICODE workspace spends seconds there); the
  // collapsed entries are expanded by the bounded walk below, so their source
  // stays covered.
  const listedOutput = await git(
    repositoryRoot,
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--directory"],
    timeoutMs,
    signal,
  );
  if (listedOutput === null) {
    return { repo: null, limitations: [`git-ls-files-unreadable:${toPosix(repositoryRoot)}`] };
  }
  const listedFiles = new Set<string>();
  const maxUntrackedDirectories = 2_000;
  let untrackedDirectories = 0;
  for (const name of listedOutput.split("\0").filter(Boolean)) {
    if (!name.endsWith("/")) { listedFiles.add(name); continue; }
    const directory = name.slice(0, -1);
    // Filter BEFORE walking: a collapsed `.saipen/evidence` tree can hold tens
    // of thousands of generated files, and hashing them only to drop the names
    // afterwards is the same disk storm this exclusion exists to prevent.
    if (isExcludedTrackedSourcePath(directory) || isExcludedFallbackDirectory(directory)) continue;
    if (untrackedDirectories >= maxUntrackedDirectories) { limitations.push("untracked-directory-cap-reached"); break; }
    untrackedDirectories += 1;
    const expanded = await walkSourceFiles(
      join(repositoryRoot, directory),
      { fresh, maxFiles: Math.max(1, maxFiles - listedFiles.size), maxFileBytes, maxWalkDepth: DEFAULT_MAX_WALK_DEPTH, namesOnly: true, work },
      signal,
    );
    for (const file of expanded.files) listedFiles.add(`${directory}/${file.name}`);
    limitations.push(...expanded.limitations.map((entry) => `untracked-${entry}`));
  }
  const allNames = [...listedFiles]
    .filter((name) => !isExcludedTrackedSourcePath(name))
    .sort();
  if (work) work.filesEnumerated += allNames.length;
  let names = allNames;
  if (names.length > maxFiles) {
    // A bounded scan may never claim complete coverage.
    limitations.push(`file-cap-reached:${toPosix(repositoryRoot)}:${names.length}`);
    names = names.slice(0, maxFiles);
  }
  if (authoritativeOnly && limitations.length > 0) return { repo: null, limitations };
  const statusOutput = withDirty
    ? ((await git(repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=normal"], timeoutMs, signal)) ?? "")
    : "";
  const hash = createHash("sha256").update(
    `scope:${WORKSPACE_SOURCE_SCOPE_VERSION}\0revision:${revision}\0`,
  );
  let files = 0;
  for (let offset = 0; offset < names.length; offset += 32) {
    signal?.throwIfAborted();
    const batch = names.slice(offset, offset + 32);
    const digests = await Promise.all(
      batch.map(async (name) => {
        const absolute = join(repositoryRoot, name);
        try {
          if (work) work.statOperations++;
          const info = await stat(absolute);
          if (!info.isFile()) {
            // A nested repository or submodule appears as a directory entry.
            // Its bytes are contributed by that repository's own identity, so
            // the entry itself is skipped rather than making this scan partial.
            return "DIRECTORY";
          }
          if (info.size > maxFileBytes) {
            limitations.push(`oversized-source:${toPosix(name)}`);
            return `OVERSIZED:${info.size}`;
          }
          return await hashSourceFile(absolute, info, signal, { fresh, work });
        } catch (error) {
          signal?.throwIfAborted();
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") return "ABSENT";
          if (code === "EUNSTABLE") {
            limitations.push(`unstable-source:${toPosix(name)}`);
            return "UNSTABLE";
          }
          limitations.push(`unreadable-source:${toPosix(name)}`);
          return "UNREADABLE";
        }
      }),
    );
    batch.forEach((name, index) => {
      hash.update(`\0${name}\0${digests[index] ?? "UNREADABLE"}`);
      files += 1;
    });
  }
  return {
    repo: {
      path: repositoryRoot,
      revision,
      digest: hash.digest("hex"),
      files,
      dirty: statusOutput.trim().length > 0,
    },
    limitations,
  };
}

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
async function walkSourceFiles(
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
      if (files.length >= options.maxFiles) {
        limitations.push("file-cap-reached");
        return;
      }
      if (scopes.length > 0 && isIgnoredByProject(scopes, join(directory, entry.name), entry.isDirectory())) continue;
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

/**
 * Compute the workspace's content-bound source identity.
 *
 * Two calls over unchanged bytes are identical. A changed byte in any included
 * file, a changed HEAD, an added/removed source file or a changed nested
 * repository changes the identity. The result is never a status string.
 */
export async function collectWorkspaceSourceIdentity(
  workspaceRoot: string,
  options: WorkspaceSourceIdentityOptions = {},
): Promise<WorkspaceSourceIdentity> {
  const { signal, work } = options;
  signal?.throwIfAborted();
  const root = resolve(workspaceRoot);
  if (!existsSync(root)) return emptyIdentity([`workspace-missing:${toPosix(root)}`]);

  const gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const fresh = options.fresh ?? false;
  const withDirty = options.withDirty ?? true;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? Infinity;
  const maxWalkDepth = options.maxWalkDepth ?? DEFAULT_MAX_WALK_DEPTH;
  const authoritativeOnly = options.authoritativeOnly ?? false;

  const discovery = await discoverGitRepositoryRoots(root, maxWalkDepth, gitTimeoutMs, signal, work);
  const repositories: RepoIdentity[] = [];
  const limitations: string[] = [...discovery.limitations];
  for (const repositoryRoot of discovery.roots) {
    if (authoritativeOnly && limitations.length > 0) return emptyIdentity(limitations);
    const result = await hashRepository(
      repositoryRoot, gitTimeoutMs, maxFileBytes, maxFiles, fresh, withDirty, authoritativeOnly, signal, work,
    );
    limitations.push(...result.limitations);
    if (result.repo) repositories.push(result.repo);
  }

  if (authoritativeOnly && limitations.length > 0) return emptyIdentity(limitations);

  if (repositories.length === 0) {
    if (authoritativeOnly) {
      const names = await walkSourceFiles(
        root, { fresh, maxFiles, maxFileBytes, maxWalkDepth, namesOnly: true, stopAtLimitation: true, honorIgnoreFiles: true, work }, signal,
      );
      if (names.limitations.length > 0) return emptyIdentity(names.limitations);
    }
    const walked = await walkSourceFiles(root, { fresh, maxFiles, maxFileBytes, maxWalkDepth, honorIgnoreFiles: true, work }, signal);
    signal?.throwIfAborted();
    const hash = createHash("sha256").update(`scope:${WORKSPACE_NO_GIT_SOURCE_SCOPE_VERSION}\0`);
    for (const file of walked.files) hash.update(`\0${file.name}\0${file.digest}`);
    return {
      identity: `no-git:${hash.digest("hex")}`,
      revision: null,
      dirty: walked.files.length > 0,
      repos: 0,
      files: walked.files.length,
      truncated: walked.limitations.length > 0 || limitations.length > 0,
      limitations: [...new Set([...limitations, ...walked.limitations])],
      authoritative: walked.limitations.length === 0 && limitations.length === 0,
    };
  }

  const canonical = repositories
    .map((repo) => {
      const relativePath = toPosix(relative(root, repo.path)) || ".";
      return `${relativePath}\0${repo.revision}\0${repo.digest}`;
    })
    .sort()
    .join("\n");
  const uniqueLimitations = [...new Set(limitations)];
  signal?.throwIfAborted();
  return {
    identity: `content:${sha256Hex(canonical)}`,
    revision: repositories.find((repo) => resolve(repo.path) === root)?.revision ?? null,
    dirty: repositories.some((repo) => repo.dirty),
    repos: repositories.length,
    files: repositories.reduce((total, repo) => total + repo.files, 0),
    truncated: uniqueLimitations.length > 0,
    limitations: uniqueLimitations,
    authoritative: uniqueLimitations.length === 0,
  };
}

/**
 * The identity a completion gate may rely on, or nothing. Returns undefined as
 * soon as the scan cannot be complete; gates then fail closed.
 */
export async function authoritativeWorkspaceSourceIdentity(
  workspaceRoot: string | undefined,
): Promise<string | undefined> {
  const root = workspaceRoot?.trim();
  if (!root) return undefined;
  try {
    const identity = await collectWorkspaceSourceIdentity(root, { authoritativeOnly: true, withDirty: false });
    return identity.authoritative && identity.identity ? identity.identity : undefined;
  } catch {
    return undefined;
  }
}
