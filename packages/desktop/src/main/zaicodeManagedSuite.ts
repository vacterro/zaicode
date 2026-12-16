import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { managedSuitePaths } from "@zcode/shared/node";

/** First import in desktop Main, before preferences or child processes can read inherited values. */
export function applyManagedSuiteEnvironment(executable: string, env: NodeJS.ProcessEnv): boolean {
  const root = resolve(dirname(executable), "../../../../..");
  const app = join(root, "zcode", "packages", "desktop", "dist", "win-unpacked", "ZAICODE.exe");
  if (app.toLowerCase() !== executable.toLowerCase()) return false;
  const install = join(root, "install");
  if (existsSync(join(install, "payload-pending.json"))) throw new Error("Setup is still pending.");
  const state = join(install, "install-state.json");
  const managed =
    existsSync(state) &&
    JSON.parse(readFileSync(state, "utf8").replace(/^\uFEFF/, ""))?.policy === "MANAGED_INSTALL";
  const payload = existsSync(join(install, "payload-meta.json"));
  if (!managed && !payload) return false;
  if (!managed || !payload) throw new Error("Incomplete suite identity.");

  // Windows 环境键不区分大小写。先移除旧会话、任务凭据及其他安装的选择器，再设置私有路径。
  const suite = managedSuitePaths(root);
  const oldPath = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
  for (const key of Object.keys(env)) {
    if (
      /^(?:(?:ZAICODE_)?(?:SAIPEN|SAIMAIL|SAIFREN)_|ZAICODE_ROUTER_|ZAICODE_HOME$|ZAICODE_INSTALL_(ROOT|POLICY)$|PATH$|PYTHON(?:PATH|HOME|USERBASE)$|VIRTUAL_ENV$|NODE_(PATH|OPTIONS)$)/i.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  const privatePaths = new Set(suite.path.map((part) => part.toLowerCase()));
  const inherited = (oldPath ?? "")
    .split(";")
    .filter((part) => part && !privatePaths.has(part.toLowerCase()));
  Object.assign(env, {
    ZAICODE_INSTALL_ROOT: root,
    ZAICODE_INSTALL_POLICY: "MANAGED_INSTALL",
    ZAICODE_HOME: suite.profile,
    SAIPEN_HOME: suite.home,
    SAIPEN_PYTHON: suite.python,
    SAIPEN_INGRESS_HOOK: suite.hook,
    ZAICODE_SAIMAIL_CLI: suite.mail,
    PYTHONNOUSERSITE: "1",
    PATH: [...suite.path, ...inherited].join(";"),
  });
  return true;
}
