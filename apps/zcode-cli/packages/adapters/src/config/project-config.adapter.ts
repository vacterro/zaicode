import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { McpServerConfig, RuntimeConfigPatch } from "@zcode/contracts";
import {
  createWorkspaceHookSourceInput,
  discoverWorkspaceHookConfigPaths,
  isClaudeLocalSettingsPath,
  readWorkspaceHookDeclaration,
  workspaceHookConfigBaseDir,
  workspaceHooksConfigSchema,
  type WorkspaceHookSourceInput,
} from "@zcode/shared/workspace-hook-discovery";
import { loadFileConfig, type LoadedConfig } from "./file-config.adapter.js";
import { parseConfigFileToRuntimePatchWithDiagnostics } from "./schema.js";

const CURRENT_DIRECTORY = ".";

export interface ProjectConfigFile {
  baseDir: string;
  config: RuntimeConfigPatch;
  diagnostics: LoadedConfig["diagnostics"];
  hookCandidate?: WorkspaceHookSourceInput;
  loaded: boolean;
  path: string;
}

export interface ProjectConfigDiscovery {
  files: ProjectConfigFile[];
  diagnostics: LoadedConfig["diagnostics"];
  hookCandidates: WorkspaceHookSourceInput[];
  loaded: boolean;
  paths: string[];
  mcpServerNames: string[];
}

export function loadProjectConfigs(
  workingDirectory?: string,
  explicitProjectConfigPath?: string,
): ProjectConfigDiscovery {
  const resolvedWorkingDirectory = resolve(workingDirectory ?? process.cwd());
  const files = discoverWorkspaceHookConfigPaths({
    workingDirectory: resolvedWorkingDirectory,
    ...(explicitProjectConfigPath ? { explicitProjectConfigPath } : {}),
  }).map((ref, discoveryOrder) =>
    loadProjectConfigFile(ref.path, {
      discoveryOrder,
      explicitProjectConfig: ref.explicitProjectConfig,
      workingDirectory: resolvedWorkingDirectory,
    }),
  );

  return summarizeProjectConfigs(files);
}

export function loadProjectConfigFile(
  path: string,
  options: {
    discoveryOrder?: number;
    explicitProjectConfig?: boolean;
    workingDirectory?: string;
  } = {},
): ProjectConfigFile {
  const result = isClaudeLocalSettingsPath(path) ? loadClaudeLocalSettings(path) : loadFileConfig(path);
  const baseDir = workspaceHookConfigBaseDir(result.path);
  const diagnostics = [...result.diagnostics];
  const hooks = result.loaded ? result.config.hooks : undefined;

  if (hooks) {
    diagnostics.push({
      code: "config_project_hooks_pending_trust",
      filePath: result.path,
      message: "Project hooks are pending workspace trust and remain blocked",
      path: "hooks",
      severity: "warning",
    });
  }

  return {
    baseDir,
    config: result.loaded ? normalizeProjectConfig(result.config, baseDir) : {},
    diagnostics,
    ...(hooks
      ? {
          hookCandidate: createWorkspaceHookSourceInput({
            path: result.path,
            workingDirectory: resolve(options.workingDirectory ?? baseDir),
            // hooks 字段已由 loadFileConfig 经 ZCodeConfigFileSchema（shared 单源
            // schema）完成运行时校验；这里的 parse 仅做类型桥接——HooksRuntimeConfigPatch
            // 与 WorkspaceHooksConfig 是两个领域类型（执行 side vs 配置 side，字段语义有
            // 微差），不共享 TS 结构。禁止改成 as 断言绕过校验。
            hooks: workspaceHooksConfigSchema.parse(hooks),
            discoveryOrder: options.discoveryOrder ?? 0,
            explicitProjectConfig: options.explicitProjectConfig,
          }),
        }
      : {}),
    loaded: result.loaded,
    path: result.path,
  };
}

export function summarizeProjectConfigs(files: ProjectConfigFile[]): ProjectConfigDiscovery {
  const loadedFiles = files.filter((file) => file.loaded);
  const mcpServerNames = new Set<string>();

  for (const file of loadedFiles) {
    for (const name of Object.keys(file.config.mcp?.servers ?? {})) {
      mcpServerNames.add(name);
    }
  }

  return {
    diagnostics: files.flatMap((file) => file.diagnostics),
    files: loadedFiles,
    hookCandidates: loadedFiles.flatMap((file) => (file.hookCandidate ? [file.hookCandidate] : [])),
    loaded: loadedFiles.length > 0,
    paths: loadedFiles.map((file) => file.path),
    mcpServerNames: [...mcpServerNames],
  };
}

/**
 * `.claude/settings.local.json` is Claude Code's settings file, where
 * `saipen init --claude` writes SAIPEN 0.x's hooks (SAIHANDOFF XXVIII
 * addendum 4). It is not a ZCode config: only its hooks are read, through the
 * same `readWorkspaceHookDeclaration` the trust review uses, so the runtime
 * and the review cannot disagree about what the file declares. Claude's own
 * keys never enter the runtime config and never make the file invalid; broken
 * JSON or a malformed hook declaration is an explicit `config_file_invalid`,
 * never a silent drop. The file is only read, never rewritten.
 */
function loadClaudeLocalSettings(path: string): LoadedConfig {
  const resolvedPath = resolve(path);
  if (!existsSync(resolvedPath)) return { config: {}, diagnostics: [], path: resolvedPath, loaded: false };
  try {
    const value = JSON.parse(readFileSync(resolvedPath, "utf-8")) as unknown;
    const declaration = readWorkspaceHookDeclaration(resolvedPath, value);
    const ignored = declaration.ignored.map((item) => ({
      code: "config_claude_hook_ignored" as const,
      filePath: resolvedPath,
      message:
        item.reason === "unsupported_event"
          ? "This Claude hook event is not run by ZAICODE; the file's other hooks still are"
          : "This Claude hook entry is not a command hook; ZAICODE does not run it",
      path: item.path,
      severity: "warning" as const,
    }));
    if (declaration.hooks === undefined) {
      return { config: {}, diagnostics: ignored, path: resolvedPath, loaded: true };
    }
    const result = parseConfigFileToRuntimePatchWithDiagnostics({ hooks: declaration.hooks });
    return {
      config: result.config,
      diagnostics: [
        ...ignored,
        ...result.diagnostics.map((d) => ({ ...d, filePath: d.filePath ?? resolvedPath })),
      ],
      path: resolvedPath,
      loaded: true,
    };
  } catch (error) {
    return {
      config: {},
      diagnostics: [
        {
          code: "config_file_invalid",
          filePath: resolvedPath,
          message: error instanceof Error ? error.message : "Unable to parse config file.",
          severity: "error",
        },
      ],
      path: resolvedPath,
      loaded: false,
    };
  }
}

function normalizeProjectConfig(config: RuntimeConfigPatch, baseDir: string): RuntimeConfigPatch {
  const normalized: RuntimeConfigPatch = config.hooks
    ? (() => {
        const { hooks: _hooks, ...safeConfig } = config;
        // Project Hook declarations are retained only in the immutable candidate side-channel.
        // The executable RuntimeConfigPatch remains hook-free until a later admission phase.
        return safeConfig;
      })()
    : { ...config };

  if (!normalized.mcp?.servers) return normalized;

  return {
    ...normalized,
    mcp: {
      ...normalized.mcp,
      servers: Object.fromEntries(
        Object.entries(normalized.mcp.servers).map(([name, server]) => [
          name,
          normalizeProjectMcpServer(server, baseDir),
        ]),
      ),
    },
  };
}

function normalizeProjectMcpServer(server: McpServerConfig, baseDir: string): McpServerConfig {
  if (server.type !== "stdio") return server;

  const cwd = server.cwd ?? CURRENT_DIRECTORY;
  return {
    ...server,
    cwd: isAbsolute(cwd) ? cwd : resolve(baseDir, cwd),
  };
}
