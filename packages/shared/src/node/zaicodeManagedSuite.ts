import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Launcher contract. Compute every private path from one absolute install root. */
export function managedSuitePaths(root: string) {
  const home = join(root, "saipen");
  const scripts = join(root, ".venv", "Scripts");
  const profile = join(root, ".zaicode", "home");
  return {
    profile,
    routerData: join(root, ".zaicode", "router"),
    home,
    python: join(scripts, "python.exe"),
    hook: join(profile, ".zcode", "hooks", "saipen-guard.py"),
    launcher: join(home, "bin", "saipen.cmd"),
    mail: join(scripts, "saimail-local.exe"),
    path: [
      join(home, "bin"),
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

/**
 * SAIPEN derives its authenticated broker endpoint and registered hook path
 * from Python Path.home(). Only its own children get this private profile.
 */
export function saipenChildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const managed = managedSuiteFromEnv(env);
  if (!managed) return env;
  const child = { ...env };
  for (const key of Object.keys(child)) {
    if (/^(HOME|USERPROFILE|ZAICODE_HOME)$/i.test(key)) delete child[key];
  }
  return {
    ...child,
    HOME: managed.profile,
    USERPROFILE: managed.profile,
    ZAICODE_HOME: managed.profile,
  };
}

/**
 * The legacy (8.x) launcher inside an explicit SAIPEN_HOME, or null.
 * SAIPEN 8.x is retired: there is no machine-wide fallback any more, so a
 * restored machine-wide 8.x install (ProgramData) is never picked up behind the operator's
 * back. SAIPEN 0.0.1 is reached by its own path (resolveSaipen0Executable).
 */
export function resolveSaipenLauncher(
  home: string | null,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const managed = managedSuiteFromEnv(env);
  if (managed) return existsSync(managed.launcher) ? managed.launcher : null;
  const name = platform === "win32" ? "saipen.cmd" : "saipen";
  if (home) {
    const candidate = join(home, "bin", name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
