import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { applyExecutionTextEnv, applyWindowsPythonNoWindowEnv } from "@zcode/adapters";

export interface OperatorIngressHookOutcome {
  stdout: string;
  exitCode: number | null;
  error: string | null;
}

export function resolveOperatorIngressPython(env: NodeJS.ProcessEnv = process.env): string {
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

export function runOperatorIngressHookProcess(
  python: string,
  args: string[],
  payload: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<OperatorIngressHookOutcome> {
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
    for (const [key, value] of Object.entries(env)) {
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
    const finish = (outcome: OperatorIngressHookOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid) {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("error", () => child.kill());
      } else {
        child.kill();
      }
      finish({ stdout, exitCode: null, error: "the SAIPEN ingress hook did not answer in time" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", (error) =>
      finish({
        stdout,
        exitCode: null,
        error: `the SAIPEN ingress hook could not be started: ${error.message}`,
      }),
    );
    child.on("close", (code) => finish({ stdout, exitCode: code, error: null }));
    child.stdin.on("error", () => {
      /* the hook may exit before reading stdin; the exit code is the verdict */
    });
    child.stdin.end(payload, "utf8");
  });
}
