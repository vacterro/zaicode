import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { managedSuiteFromEnv, saipenChildEnvironment } from "@zcode/shared/node";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { applyExecutionTextEnv, applyWindowsPythonNoWindowEnv, prepareWindowsJobAttachment } from "@zcode/adapters";

/** Where the installed ingress hook lives, relative to the host's own home. */
export const OPERATOR_INGRESS_HOOK_RELATIVE = join(".zcode", "hooks", "saipen-guard.py");

/** The env var that overrides the hook path (the SAIPEN installer sets it). */
export const OPERATOR_INGRESS_HOOK_ENV = "SAIPEN_INGRESS_HOOK";

/** Where the installed ingress hook is, or null when it is not installed. */
export function resolveOperatorIngressHook(env: NodeJS.ProcessEnv = process.env): string | null {
  const managed = managedSuiteFromEnv(env);
  if (managed) return existsSync(managed.hook) ? managed.hook : null;
  const declared = env[OPERATOR_INGRESS_HOOK_ENV]?.trim();
  if (declared && existsSync(declared)) return declared;
  // The hook is installed into the host's real home (~/.zcode), not into
  // ZAICODE's isolated profile home: ZAICODE_HOME names the product's own
  // skills/instructions, while the running host reads its hooks from the
  // operator's home (USERPROFILE/HOME).
  // 旧环境变量或 HOME 可以指向已移走的独立 profile；依次检查真实用户目录，
  // 不让一次过期声明把已安装的 hook 误判为缺失。
  for (const home of [env.HOME?.trim(), env.USERPROFILE?.trim(), homedir()]) {
    if (!home) continue;
    const candidate = join(home, OPERATOR_INGRESS_HOOK_RELATIVE);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface OperatorIngressHookOutcome {
  stdout: string;
  exitCode: number | null;
  error: string | null;
}

export function resolveOperatorIngressPython(env: NodeJS.ProcessEnv = process.env): string {
  const managed = managedSuiteFromEnv(env);
  if (managed) return managed.python;
  const declared = env.SAIPEN_PYTHON?.trim();
  if (declared && existsSync(declared)) return declared;
  if (process.platform === "win32") {
    const machineRoot = "C:\\ProgramData\\SAI\\SAIPEN\\python";
    try {
      const dirs = readdirSync(machineRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const dir of dirs) {
        const candidate = join(machineRoot, dir, "python.exe");
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // Fallback to legacy path / PATH python.
    }
    const machine = "C:\\ProgramData\\SAI\\SAIPEN\\python\\3.11.9-64\\python.exe";
    if (existsSync(machine)) return machine;
  }
  return "python";
}

export async function runOperatorIngressHookProcess(
  python: string,
  args: string[],
  payload: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  lifetime: "hook" | "independent-service" = "hook",
): Promise<OperatorIngressHookOutcome> {
  const attach = lifetime === "hook" ? await prepareWindowsJobAttachment() : undefined;
  return new Promise<OperatorIngressHookOutcome>((resolve) => {
    let stdout = "";
    let settled = false;
    // The event is written as UTF-8 JSON on stdin. Python decodes `sys.stdin`
    // with the process locale, so on a Windows machine whose locale is not
    // UTF-8 (cp1251/cp1252) the operator's own non-ASCII bytes arrive
    // mojibake'd, the hook's `request_digest` check fails, and a Cyrillic or
    // emoji prompt is refused as INGRESS_TASK_MISMATCH forever. A child that
    // exists to read this payload must be told to decode it as UTF-8.
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(saipenChildEnvironment(env))) {
      if (value !== undefined) childEnv[key] = value;
    }
    applyExecutionTextEnv(childEnv, process.platform);
    applyWindowsPythonNoWindowEnv(childEnv);
    const child = spawn(python, args, {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Attach before sending the ingress event. A broker startup is deliberately
    // excluded because it can launch a service shared by multiple clients.
    const job = child.pid ? attach?.(child.pid) : undefined;
    let expired = false;
    let closed = false;
    let overflow = false;
    let check: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const finish = (error: string | null, exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(check);
      clearTimeout(grace);
      job?.close();
      resolve({ stdout: overflow ? "" : stdout, exitCode, error });
    };
    const stop = (): void => {
      // Only a private Job handle or the original ChildProcess can authorize
      // termination. Never reopen a process by PID at timeout.
      try {
        if (job) job.terminate();
        else if (!closed) child.kill();
      } catch {
        if (!closed) child.kill();
      }
      const deadline = performance.now() + 1500;
      const inspect = (): void => {
        if (settled) return;
        const empty = job?.isEmpty?.() === true;
        if (closed && (!job || empty)) {
          finish("the SAIPEN ingress hook did not answer in time; " +
            (empty ? "job empty" : "root closed, descendants unverified"), null);
        } else if (performance.now() >= deadline) {
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          child.unref();
          finish("the SAIPEN ingress hook did not answer in time; cleanup unverified", null);
        } else {
          check = setTimeout(inspect, 25);
        }
      };
      inspect();
    };
    const timer = setTimeout(() => {
      expired = true;
      // Let an admitted write return its signed verdict before forcing a stop.
      grace = setTimeout(stop, 750);
    }, timeoutMs);
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > 1024 * 1024) overflow = true;
      if (!overflow) stdout += chunk;
    });
    child.once("error", (error) => {
      if (!child.pid) finish(`the SAIPEN ingress hook could not be started: ${error.message}`, null);
    });
    child.once("close", (code) => {
      closed = true;
      if (expired && check) return;
      finish(overflow ? "the SAIPEN ingress hook answer exceeded the output limit" : null, code);
    });
    child.stdin.on("error", () => {
      /* the hook may exit before reading stdin; the exit code is the verdict */
    });
    child.stdin.end(payload, "utf8");
  });
}
