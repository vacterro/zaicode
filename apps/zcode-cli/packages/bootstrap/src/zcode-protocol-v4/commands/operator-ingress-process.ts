import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { applyExecutionTextEnv, applyWindowsPythonNoWindowEnv, prepareWindowsJobAttachment } from "@zcode/adapters";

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
