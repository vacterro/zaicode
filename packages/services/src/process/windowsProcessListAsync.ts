import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ProcessIdentity,
  ProcessTreeTerminatorOptions,
} from "#src/process/processTreeTypes.js";

const WINDOWS_PROCESS_LOOKUP_TIMEOUT_MS = 2_500;
const DOTNET_UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const TICKS_PER_MICROSECOND = 10n;
const WINDOWS_START_TIME_PREFIX = "windows-utc-us:";

type WindowsCimCapability = "cim" | "identity-unavailable";

interface WindowsProcessListFlight {
  promise: Promise<readonly ProcessIdentity[]>;
  startedAtMs: number;
}

let windowsProcessListInFlight: WindowsProcessListFlight | undefined;
let windowsCimCapability: WindowsCimCapability | undefined;
let nativeProcessListHelper: string | null | undefined;

/**
 * T-852 (T818-W6): the native process-table reader shipped with the desktop app (resources/tools), or the
 * one a local build left in packages/desktop/bundled-tools. It prints what the CIM query prints in about
 * 50 ms instead of 650 ms (more under load, past the 2.5 s budget). ZAICODE_PROCESS_LIST_HELPER names
 * another file; set to an empty value it turns the helper off. Without a helper the CIM query is used.
 */
export function resolveWindowsProcessListHelper(): string | null {
  const override = process.env.ZAICODE_PROCESS_LIST_HELPER;
  if (override !== undefined) return override && existsSync(override) ? override : null;
  if (nativeProcessListHelper !== undefined) return nativeProcessListHelper;
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates: string[] = [];
  if (resources) candidates.push(join(resources, "tools", "zaicode-process-list.exe"));
  try {
    candidates.push(
      fileURLToPath(
        new URL("../../../desktop/bundled-tools/zaicode-process-list.exe", import.meta.url),
      ),
    );
  } catch {
    // Not a file URL (a bundle): only the packaged location applies.
  }
  nativeProcessListHelper = candidates.find((candidate) => existsSync(candidate)) ?? null;
  return nativeProcessListHelper;
}

/**
 * The helper's rows for these pids (all when none), or undefined when it failed. It reads the table without
 * opening any process, so a pid it does not print is not running.
 */
function readNativeProcessList(
  helper: string,
  pids: readonly number[],
  timeoutMs: number,
  options: ProcessTreeTerminatorOptions,
): Promise<ProcessIdentity[] | undefined> {
  return new Promise((resolve) => {
    const failed = (error: unknown): void => {
      warn(options, "原生进程表读取失败，改用 PowerShell/CIM:", error);
      resolve(undefined);
    };
    try {
      execFile(
        helper,
        pids.map(String),
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            failed(error);
            return;
          }
          const identities = parseWindowsProcessList(stdout);
          // The whole table is never empty (System is in it): an empty one is a failed read.
          resolve(identities.length > 0 || pids.length > 0 ? identities : undefined);
        },
      );
    } catch (error) {
      // A spawn Windows refuses outright (antivirus, AppLocker, EINVAL) throws here, not in the callback.
      failed(error);
    }
  });
}

function isHardCimUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM";
}

function remainingWindowsCleanupMs(options: ProcessTreeTerminatorOptions): number | undefined {
  return options.windowsCleanupDeadlineAtMs === undefined
    ? undefined
    : Math.max(options.windowsCleanupDeadlineAtMs - Date.now(), 0);
}

function boundedWindowsLookupTimeoutMs(
  defaultTimeoutMs: number,
  options: ProcessTreeTerminatorOptions,
): number {
  const remainingMs = remainingWindowsCleanupMs(options);
  return remainingMs === undefined
    ? defaultTimeoutMs
    : Math.max(Math.min(defaultTimeoutMs, remainingMs), 0);
}

/**
 * T-858 (SAIHANDOFF XI F): what the CIM read may still spend after the native
 * reader failed. The 2.5 s lookup budget minus what the reader already used,
 * and never past the cleanup deadline. The deadline is read NOW, so the time
 * the reader used is already out of it: subtracting it again (the earlier
 * form) left CIM nothing whenever the deadline was the tighter bound.
 */
export function windowsCimFallbackTimeoutMs(
  lookupStartedAtMs: number,
  nowMs: number,
  options: Pick<ProcessTreeTerminatorOptions, "windowsCleanupDeadlineAtMs">,
): number {
  const lookupLeftMs = WINDOWS_PROCESS_LOOKUP_TIMEOUT_MS - (nowMs - lookupStartedAtMs);
  const deadlineLeftMs =
    options.windowsCleanupDeadlineAtMs === undefined
      ? Number.POSITIVE_INFINITY
      : options.windowsCleanupDeadlineAtMs - nowMs;
  return Math.max(Math.min(lookupLeftMs, deadlineLeftMs), 0);
}

async function awaitWindowsProcessListWithinDeadline(
  request: Promise<readonly ProcessIdentity[]>,
  options: ProcessTreeTerminatorOptions,
): Promise<readonly ProcessIdentity[]> {
  const remainingMs = remainingWindowsCleanupMs(options);
  if (remainingMs === undefined) return await request;
  if (remainingMs <= 0) return [];

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<readonly ProcessIdentity[]>((resolve) => {
        deadlineTimer = setTimeout(() => resolve([]), remainingMs);
      }),
    ]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

function warn(options: ProcessTreeTerminatorOptions, message: string, ...args: unknown[]): void {
  options.log?.warn(options.traceId, message, ...args);
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegativeInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseWindowsProcessList(stdout: string): ProcessIdentity[] {
  const identities: ProcessIdentity[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [pidText, parentPidText, rawStartTime] = line.trim().split(/\s+/);
    const pid = parsePositiveInteger(pidText);
    const parentPid = parseNonNegativeInteger(parentPidText);
    const startTime = normalizePowerShellStartTime(rawStartTime);
    if (pid === undefined || parentPid === undefined || !startTime) continue;
    identities.push({ parentPid, pid, startTime });
  }
  return identities;
}

function normalizePowerShellStartTime(rawStartTime: string | undefined): string | undefined {
  if (!rawStartTime) return undefined;
  try {
    const unixMicroseconds =
      (BigInt(rawStartTime) - DOTNET_UNIX_EPOCH_TICKS) / TICKS_PER_MICROSECOND;
    return `${WINDOWS_START_TIME_PREFIX}${unixMicroseconds}`;
  } catch {
    return undefined;
  }
}

export async function verifyWindowsProcessIdentityAsync(
  identity: ProcessIdentity,
  timeoutMs: number,
  options: ProcessTreeTerminatorOptions = {},
): Promise<boolean> {
  if (process.platform !== "win32" || timeoutMs <= 0) return false;
  const helper = resolveWindowsProcessListHelper();
  if (helper) {
    const startedAtMs = Date.now();
    const native = await readNativeProcessList(helper, [identity.pid], timeoutMs, options);
    if (native)
      return native.find((row) => row.pid === identity.pid)?.startTime === identity.startTime;
    // The helper failed: CIM decides with the time that is left.
    timeoutMs -= Date.now() - startedAtMs;
    if (timeoutMs <= 0) return false;
  }
  if (windowsCimCapability === "identity-unavailable") return false;
  // Windows 11 24H2 及部分 Win10 镜像不再提供 WMIC；Windows 10+ 统一使用
  // PowerShell/CIM，查询失败仍按 CreationDate 无法确认处理，禁止绕过身份校验强杀。
  return await new Promise<boolean>((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "ProcessId = ${identity.pid}" | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks }`,
      ],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error || !stdout) {
          if (isHardCimUnavailable(error)) windowsCimCapability = "identity-unavailable";
          warn(
            options,
            `Windows root 身份 PowerShell 复核失败 pid=${identity.pid}:`,
            error ?? stderr,
          );
          resolve(false);
          return;
        }
        const current = parseWindowsProcessList(stdout).find(
          (processIdentity) => processIdentity.pid === identity.pid,
        );
        windowsCimCapability = "cim";
        resolve(current?.startTime === identity.startTime);
      },
    );
  });
}

export async function readWindowsProcessListAsync(
  options: ProcessTreeTerminatorOptions,
): Promise<readonly ProcessIdentity[]> {
  if (windowsCimCapability === "identity-unavailable" && !resolveWindowsProcessListHelper())
    return [];
  const ownedProcessStartedAtMs = options.ownedProcessStartedAtMs;
  if (
    windowsProcessListInFlight &&
    (ownedProcessStartedAtMs === undefined ||
      ownedProcessStartedAtMs < windowsProcessListInFlight.startedAtMs)
  ) {
    return await awaitWindowsProcessListWithinDeadline(windowsProcessListInFlight.promise, options);
  }

  // Get-CimInstance 在部分 Windows 机器上会超过 1 秒。同步等待会阻塞 Host
  // 的退出 deadline；共享同一个异步查询后，多个 workspace 可以复用一次系统进程表。
  // 旧共享 Promise 可能早于新 Agent 的 spawn 开始，复用这张进程表必然找不到
  // 新 root 并退化为 unverified。只有严格晚于 root 启动的查询才具备可复用资格。
  const startedAtMs = Date.now();
  const request = new Promise<readonly ProcessIdentity[]>((resolve) => {
    // 移除 WMIC 后直接走受支持的 CIM 后端，避免 ENOENT fallback 消耗 cleanup
    // deadline；查询失败返回空身份，调用方继续沿 fail-closed 路径观察退出。
    // Settle on any throw below: an unsettled request would hold every later caller behind it.
    void (async () => {
      let timeoutMs = boundedWindowsLookupTimeoutMs(WINDOWS_PROCESS_LOOKUP_TIMEOUT_MS, options);
      if (timeoutMs <= 0) {
        resolve([]);
        return;
      }
      const helper = resolveWindowsProcessListHelper();
      if (helper) {
        const native = await readNativeProcessList(helper, [], timeoutMs, options);
        if (native) {
          resolve(native);
          return;
        }
        timeoutMs = windowsCimFallbackTimeoutMs(startedAtMs, Date.now(), options);
        if (timeoutMs <= 0) {
          resolve([]);
          return;
        }
      }
      if (windowsCimCapability === "identity-unavailable") {
        resolve([]);
        return;
      }

      execFile(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks }",
        ],
        {
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error || !stdout) {
            if (isHardCimUnavailable(error)) windowsCimCapability = "identity-unavailable";
            warn(options, "查询 Windows runtime 进程表失败（异步）:", error ?? stderr);
            resolve([]);
            return;
          }
          const identities = parseWindowsProcessList(stdout);
          if (identities.length === 0)
            warn(options, "PowerShell 未返回可解析的 Windows runtime 进程表");
          if (identities.length > 0) windowsCimCapability = "cim";
          resolve(identities);
        },
      );
    })().catch((error: unknown) => {
      warn(options, "查询 Windows runtime 进程表失败（异步）:", error);
      resolve([]);
    });
  }).finally(() => {
    if (windowsProcessListInFlight?.promise === request) windowsProcessListInFlight = undefined;
  });
  windowsProcessListInFlight = { promise: request, startedAtMs };
  return await awaitWindowsProcessListWithinDeadline(request, options);
}
