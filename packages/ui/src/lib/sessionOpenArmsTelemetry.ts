import type { ArmsCustomEventPayload } from "@zcode/shared";
import { logger } from "@/logger.js";

const SESSION_OPEN_ARMS_GROUP = "ui_perf";
const SESSION_OPEN_EVENT_START = "perf_ui_session_open_start";
const SESSION_OPEN_EVENT_RESULT = "perf_ui_session_open_result";

export type SessionOpenKind = "cold" | "warm" | "keep_warm";
export type SessionOpenTrigger =
  | "sidebar"
  | "search"
  | "deeplink"
  | "reload"
  | "subagent"
  | "selection"
  | "split"
  | "pane";
type SessionOpenStatus =
  | "success"
  | "failed"
  | "timeout"
  | "SLOW_OPEN_WARNING"
  | "OPEN_TIMEOUT_THRESHOLD_EXCEEDED"
  | "EVENTUAL_SUCCESS"
  | "FINAL_FAILURE"
  | "USER_CANCELLED";
type SessionOpenProcessState = "spawned" | "reused";
type SessionOpenRuntimeState = "cold" | "warm";

export interface SessionOpenArmsReporter {
  reportArmsCustomEvent(payload: ArmsCustomEventPayload): Promise<unknown>;
}

export interface SessionOpenIdentity {
  sessionOpenId: string;
  sessionId: string;
  openTrigger: SessionOpenTrigger;
  openKind: SessionOpenKind;
  clientMode: "desktop-continuous";
  /** T-561 S1: which navigation attempt for this session this open is. */
  attemptCount?: number;
}

interface SessionOpenTimingFields {
  clickToShellMs?: number;
  clickToFirstMessageMs?: number;
  clickToInteractiveMs?: number;
  clickToAuthoritativeMs?: number;
  clickToHistoryMs?: number;
  rendererPrepareMs?: number;
  hostPrepareMs?: number;
  providerRegistrySyncMs?: number;
  taskMetaReadMs?: number;
  cliRequestMs?: number;
  cliBootstrapMs?: number;
  cliSessionRestoreMs?: number;
  initialFrameEncodeMs?: number;
  initialFrameTransportMs?: number;
  rendererSnapshotApplyMs?: number;
  reactRenderMs?: number;
  paintToInteractiveMs?: number;
}

interface SessionOpenResultFields extends SessionOpenTimingFields {
  status: SessionOpenStatus;
  totalMs: number;
  errorPhase?: string;
  errorCode?: string;
  cliProcessState?: SessionOpenProcessState;
  sessionRuntimeState?: SessionOpenRuntimeState;
  persistedMessageCount?: number;
  snapshotRowCount?: number;
  snapshotBytes?: number;
  pluginCount?: number;
  skillCount?: number;
  mcpServerCount?: number;
  mcpPendingAtInteractive?: boolean;
}

let reporter: SessionOpenArmsReporter | null = null;

export function setSessionOpenArmsReporter(next: SessionOpenArmsReporter | null): void {
  reporter = next;
}

function roundedNonNegative(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function positiveOrZeroInteger(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function emit(
  payload: ArmsCustomEventPayload,
  targetReporter: SessionOpenArmsReporter | null | undefined = reporter,
): void {
  if (!targetReporter) return;
  try {
    void Promise.resolve(targetReporter.reportArmsCustomEvent(payload)).catch((error) => {
      logger.warn("[session-open] ARMS 上报失败", { name: payload.name, error });
    });
  } catch (error) {
    logger.warn("[session-open] ARMS 上报异常", { name: payload.name, error });
  }
}

function identityProperties(identity: SessionOpenIdentity): Record<string, string> {
  return {
    session_open_id: identity.sessionOpenId,
    session_id: identity.sessionId,
    open_trigger: identity.openTrigger,
    open_kind: identity.openKind,
    client_mode: identity.clientMode,
  };
}

function buildSessionOpenStartArmsPayload(identity: SessionOpenIdentity): ArmsCustomEventPayload {
  return {
    name: SESSION_OPEN_EVENT_START,
    group: SESSION_OPEN_ARMS_GROUP,
    value: 1,
    properties: identityProperties(identity),
  };
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * 点击时间戳保留窗口。
 *
 * 旧实现用 120s 的读取上限把「慢打开」本身丢弃：一个真实耗时 2-3 分钟的打开，
 * 恰好在到达终态时失去 click_to_* 字段，于是最需要解释的那次打开在数据里消失。
 * 正确的边界是内存有界，而不是观测时间有界——保留窗口只负责回收无人消费的残留
 * （导航被取消/组件卸载未走 finish），不参与「这次打开是否还值得记录」的判断。
 */
const SESSION_CLICK_RETENTION_MS = 30 * 60_000;
/** 残留时间戳上限：只装有未收口的一次导航尝试，正常远低于此值。 */
const SESSION_CLICK_REGISTRY_CAPACITY = 64;

/** Map 的插入顺序即尝试顺序：淘汰从最旧的导航尝试开始。 */
const clickTimestamps = new Map<string, number>();
/**
 * T-561 S1：同一会话的连续点击是**多次导航尝试**，不能只留最后一个时间戳。
 * 点击时间戳仍以最新一次为准（它才定义「这次打开从何时算起」），尝试次数单独计数，
 * 否则快速 A/B/A 导航在数据里会被合并成一次，其中最慢的那次打开无迹可寻。
 */
const clickAttempts = new Map<string, number>();

function pruneClickRegistry(now: number): void {
  for (const [sessionId, startedAt] of clickTimestamps) {
    if (now - startedAt >= SESSION_CLICK_RETENTION_MS) {
      clickTimestamps.delete(sessionId);
      clickAttempts.delete(sessionId);
    }
  }
  while (clickTimestamps.size > SESSION_CLICK_REGISTRY_CAPACITY) {
    const oldest = clickTimestamps.keys().next();
    if (oldest.done) break;
    clickTimestamps.delete(oldest.value);
    clickAttempts.delete(oldest.value);
  }
}

export function recordSessionClick(sessionId: string): void {
  if (!sessionId) return;
  const now = monotonicNow();
  pruneClickRegistry(now);
  // 同一 session 的重复点击 = 新的一次导航尝试：时间戳以最新点击为准，尝试次数递增。
  clickTimestamps.delete(sessionId);
  clickTimestamps.set(sessionId, now);
  clickAttempts.set(sessionId, (clickAttempts.get(sessionId) ?? 0) + 1);
}

/** 这次导航会话内针对 `sessionId` 已发生的点击次数（未点击时 undefined）。 */
export function getSessionClickAttempt(sessionId: string | null | undefined): number | undefined {
  if (!sessionId) return undefined;
  return clickAttempts.get(sessionId);
}

export function getSessionClickStartedAt(sessionId: string | null | undefined): number | undefined {
  if (!sessionId) return undefined;
  const time = clickTimestamps.get(sessionId);
  if (time === undefined) return undefined;
  if (monotonicNow() - time >= SESSION_CLICK_RETENTION_MS) {
    clickTimestamps.delete(sessionId);
    clickAttempts.delete(sessionId);
    return undefined;
  }
  return time;
}

export function clearSessionClick(sessionId: string): void {
  clickTimestamps.delete(sessionId);
  clickAttempts.delete(sessionId);
}

function buildSessionOpenResultArmsPayload(
  identity: SessionOpenIdentity & SessionOpenResultFields,
): ArmsCustomEventPayload {
  const properties: Record<string, string | number | boolean | undefined> = {
    ...identityProperties(identity),
    status: identity.status,
    error_phase: identity.errorPhase,
    error_code: identity.errorCode,
    total_ms: roundedNonNegative(identity.totalMs),
    click_to_shell_ms: roundedNonNegative(identity.clickToShellMs),
    click_to_first_message_ms: roundedNonNegative(identity.clickToFirstMessageMs),
    click_to_interactive_ms: roundedNonNegative(identity.clickToInteractiveMs),
    click_to_authoritative_ms: roundedNonNegative(identity.clickToAuthoritativeMs),
    click_to_history_ms: roundedNonNegative(identity.clickToHistoryMs),
    renderer_prepare_ms: roundedNonNegative(identity.rendererPrepareMs),
    host_prepare_ms: roundedNonNegative(identity.hostPrepareMs),
    provider_registry_sync_ms: roundedNonNegative(identity.providerRegistrySyncMs),
    task_meta_read_ms: roundedNonNegative(identity.taskMetaReadMs),
    cli_request_ms: roundedNonNegative(identity.cliRequestMs),
    cli_bootstrap_ms: roundedNonNegative(identity.cliBootstrapMs),
    cli_session_restore_ms: roundedNonNegative(identity.cliSessionRestoreMs),
    initial_frame_encode_ms: roundedNonNegative(identity.initialFrameEncodeMs),
    initial_frame_transport_ms: roundedNonNegative(identity.initialFrameTransportMs),
    renderer_snapshot_apply_ms: roundedNonNegative(identity.rendererSnapshotApplyMs),
    react_render_ms: roundedNonNegative(identity.reactRenderMs),
    paint_to_interactive_ms: roundedNonNegative(identity.paintToInteractiveMs),
    cli_process_state: identity.cliProcessState,
    session_runtime_state: identity.sessionRuntimeState,
    attempt_count: positiveOrZeroInteger(identity.attemptCount),
    persisted_message_count: positiveOrZeroInteger(identity.persistedMessageCount),
    snapshot_row_count: positiveOrZeroInteger(identity.snapshotRowCount),
    snapshot_bytes: positiveOrZeroInteger(identity.snapshotBytes),
    plugin_count: positiveOrZeroInteger(identity.pluginCount),
    skill_count: positiveOrZeroInteger(identity.skillCount),
    mcp_server_count: positiveOrZeroInteger(identity.mcpServerCount),
    mcp_pending_at_interactive: identity.mcpPendingAtInteractive,
  };
  return {
    name: SESSION_OPEN_EVENT_RESULT,
    group: SESSION_OPEN_ARMS_GROUP,
    value: roundedNonNegative(identity.totalMs) ?? 0,
    properties,
  };
}

export function reportSessionOpenStart(
  identity: SessionOpenIdentity,
  targetReporter?: SessionOpenArmsReporter | null,
): void {
  emit(buildSessionOpenStartArmsPayload(identity), targetReporter);
}

export function reportSessionOpenResult(
  identity: SessionOpenIdentity & SessionOpenResultFields,
  targetReporter?: SessionOpenArmsReporter | null,
): void {
  emit(buildSessionOpenResultArmsPayload(identity), targetReporter);
}
