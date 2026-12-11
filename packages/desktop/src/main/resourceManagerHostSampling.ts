import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import {
  HostMessageTypes,
  type HostResourceUsageProcess,
  type HostResourceUsageSnapshotResultResponse,
} from "@zcode/shared";

/**
 * 资源管理器 main → Host 采样 fan-out。
 * 每次快照按 requestId 向每个存活 Host 发一次请求；超时用该 Host 上一轮结果兜底，避免列表闪空。
 */

/** Host 采样 fan-out 的等待上限 */
const HOST_SNAPSHOT_TIMEOUT_MS = 3_000;
const HOST_REQUEST_DEADLINE_MS = 6_000;
const HOST_SAMPLE_MAX_AGE_MS = 20_000;

interface PendingHostRequest {
  label: string;
  cancel: () => void;
  resolve: (result: HostResourceUsageSnapshotResultResponse) => void;
}

const pendingHostRequests = new Map<string, PendingHostRequest>();
const requestIdByHost = new Map<string, string>();
const lastHostResults = new Map<string, { sampledAt: number; processes: HostResourceUsageProcess[] }>();

function cachedHostProcesses(label: string): HostResourceUsageProcess[] {
  const cached = lastHostResults.get(label);
  if (!cached) return [];
  if (Date.now() - cached.sampledAt <= HOST_SAMPLE_MAX_AGE_MS) return cached.processes;
  lastHostResults.delete(label);
  return [];
}

/** desktopHostProcess 收到 Host 回帖时调用 */
export function resolveHostResourceUsageResult(
  label: string,
  result: HostResourceUsageSnapshotResultResponse,
): void {
  const pending = pendingHostRequests.get(result.requestId);
  // 关闭/重开后的旧结果不得写回新采样会话；requestId 也必须属于回帖 Host。
  if (!pending || pending.label !== label) return;
  if (result.available !== false) {
    lastHostResults.set(label, {
      sampledAt: result.sampledAt,
      processes: result.processes.map((row) => ({ ...row, sampledAt: result.sampledAt })),
    });
  }
  pending.resolve(result);
}

/** Host 退出时清掉它的兜底缓存 */
export function forgetHostResourceUsage(label: string): void {
  const requestId = requestIdByHost.get(label);
  if (requestId) pendingHostRequests.get(requestId)?.cancel();
  lastHostResults.delete(label);
}

export function requestHostResourceUsage(
  label: string,
  child: Pick<ElectronUtilityProcess, "postMessage">,
  timeoutMs: number = HOST_SNAPSHOT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<HostResourceUsageProcess[]> {
  if (signal?.aborted) return Promise.resolve([]);
  // 展示等待超时后仍复用同一轮采样；不能按 UI 节拍不断向慢 Host 追加请求。
  if (requestIdByHost.has(label)) return Promise.resolve(cachedHostProcesses(label));
  return new Promise((resolve) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      resolve(cachedHostProcesses(label));
    }, timeoutMs);
    const deadline = setTimeout(() => cancel(), HOST_REQUEST_DEADLINE_MS);
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      pendingHostRequests.delete(requestId);
      if (requestIdByHost.get(label) === requestId) requestIdByHost.delete(label);
    };
    const cancel = () => {
      finish();
      lastHostResults.delete(label);
      try {
        child.postMessage({ type: HostMessageTypes.ResourceUsageSnapshotCancel, requestId });
      } catch {
        /* Host 已退出，无需继续取消。 */
      }
      resolve([]);
    };
    requestIdByHost.set(label, requestId);
    pendingHostRequests.set(requestId, {
      label,
      cancel,
      resolve: () => {
        finish();
        resolve(cachedHostProcesses(label));
      },
    });
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      child.postMessage({ type: HostMessageTypes.ResourceUsageSnapshotRequest, requestId });
    } catch {
      finish();
      resolve(cachedHostProcesses(label));
    }
  });
}
