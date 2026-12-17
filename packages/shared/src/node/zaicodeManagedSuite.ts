import { isAbsolute, join } from "node:path";

/**
 * Launcher contract. Compute every private path from one absolute install root.
 * SAIPEN is the pinned 0.x saipen.exe in the per-user home (resolveSaipen0Executable):
 * a managed suite has no SAIPEN 8.x home, launcher or guard hook of its own.
 */
export function managedSuitePaths(root: string) {
  const scripts = join(root, ".venv", "Scripts");
  const profile = join(root, ".zaicode", "home");
  return {
    profile,
    routerData: join(root, ".zaicode", "router"),
    python: join(scripts, "python.exe"),
    mail: join(scripts, "saimail-local.exe"),
    path: [
      scripts,
      join(root, ".tools", "git", "cmd"),
      join(root, ".tools", "node"),
      join(root, ".tools", "python", "tools"),
    ],
  };
}

export function managedSuiteFromEnv(env: NodeJS.ProcessEnv = process.env) {
  if (env.ZAICODE_INSTALL_POLICY !== "MANAGED_INSTALL") return undefined;
  const root = env.ZAICODE_INSTALL_ROOT;
  // 托管安装缺少根目录时必须拒绝，不能借用工作目录或全局工具。
  if (!root || !isAbsolute(root)) throw new Error("Missing managed ZAICODE installation root");
  return managedSuitePaths(root);
}
