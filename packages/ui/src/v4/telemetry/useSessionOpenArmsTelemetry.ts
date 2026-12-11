import { useLayoutEffect, useRef } from "react";
import { createSessionTraceId } from "@zcode/shared";
import type { ConversationOpenTiming, ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  reportSessionOpenResult,
  reportSessionOpenStart,
  getSessionClickStartedAt,
  getSessionClickAttempt,
  clearSessionClick,
  type SessionOpenIdentity,
  type SessionOpenKind,
  type SessionOpenArmsReporter,
  type SessionOpenTrigger,
} from "@/lib/sessionOpenArmsTelemetry.js";
import type { SessionOpenRendererTiming } from "@/v4/conversationProjectionStore.js";

const SESSION_OPEN_TIMEOUT_MS = 30_000;

interface SessionOpenRuntime {
  identity: SessionOpenIdentity;
  startedAt: number;
  finished: boolean;
  commitAt?: number;
  thresholdExceeded: boolean;
  slowWarned: boolean;
  slowTimerId?: ReturnType<typeof setTimeout>;
  thresholdTimerId?: ReturnType<typeof setTimeout>;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function scheduleAfterPaint(callback: () => void): () => void {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  }
  let firstFrame: number | null = null;
  let secondFrame: number | null = null;
  firstFrame = window.requestAnimationFrame(() => {
    secondFrame = window.requestAnimationFrame(callback);
  });
  return () => {
    if (firstFrame !== null) window.cancelAnimationFrame(firstFrame);
    if (secondFrame !== null) window.cancelAnimationFrame(secondFrame);
  };
}

function errorCodeFromMessage(message: string | null): string | undefined {
  if (!message) return undefined;
  return /^fault\.[A-Za-z0-9._-]+$/.test(message.trim())
    ? message.trim()
    : /\((fault\.[A-Za-z0-9._-]+)\)\s*$/.exec(message)?.[1];
}

function finishSessionOpen(
  runtime: SessionOpenRuntime,
  status:
    | "success"
    | "failed"
    | "timeout"
    | "SLOW_OPEN_WARNING"
    | "OPEN_TIMEOUT_THRESHOLD_EXCEEDED"
    | "EVENTUAL_SUCCESS"
    | "FINAL_FAILURE"
    | "USER_CANCELLED",
  options: {
    snapshot?: ConversationSnapshot | null;
    openTiming?: ConversationOpenTiming;
    rendererTiming?: SessionOpenRendererTiming;
    paintToInteractiveMs?: number;
    errorMessage?: string | null;
    reporter?: SessionOpenArmsReporter | null;
  } = {},
): void {
  if (runtime.finished) return;
  runtime.finished = true;
  if (runtime.slowTimerId !== undefined) clearTimeout(runtime.slowTimerId);
  if (runtime.thresholdTimerId !== undefined) clearTimeout(runtime.thresholdTimerId);
  // Bug 原因：warm/keep-warm 都复用已有 projection store，state 中的 timing 属于上一次
  // cold subscribe；只有本次真正创建 store 并订阅的 cold 打开才能携带这些阶段耗时。
  const hasCurrentSubscribeTiming = runtime.identity.openKind === "cold";
  const openTiming = hasCurrentSubscribeTiming ? options.openTiming : undefined;
  const rendererTiming = hasCurrentSubscribeTiming ? options.rendererTiming : undefined;
  const snapshot = options.snapshot;
  const clickStartedAt = getSessionClickStartedAt(runtime.identity.sessionId);
  if (clickStartedAt !== undefined) {
    clearSessionClick(runtime.identity.sessionId);
  }
  const currentNow = now();
  const clickToInteractiveMs =
    clickStartedAt !== undefined ? Math.max(0, currentNow - clickStartedAt) : undefined;
  const clickToShellMs =
    clickStartedAt !== undefined ? Math.max(0, runtime.startedAt - clickStartedAt) : undefined;
  const clickToFirstMessageMs =
    clickStartedAt !== undefined && (snapshot?.rows.window.length ?? 0) > 0
      ? rendererTiming?.snapshotAppliedAt !== undefined
        ? Math.max(0, rendererTiming.snapshotAppliedAt - clickStartedAt)
        : Math.max(0, currentNow - clickStartedAt)
      : undefined;
  // 「权威投影已落地」与「首个可见历史行已上屏」是两个不同事实：前者可以没有行
  // （真实空会话），后者必须有行。两个字段分别填，不再让其中任何一个空着。
  const clickToAuthoritativeMs =
    clickStartedAt !== undefined && rendererTiming?.snapshotAppliedAt !== undefined
      ? Math.max(0, rendererTiming.snapshotAppliedAt - clickStartedAt)
      : undefined;

  reportSessionOpenResult(
    {
      ...runtime.identity,
      status,
      totalMs: Math.max(0, currentNow - runtime.startedAt),
      clickToShellMs,
      clickToFirstMessageMs,
      clickToInteractiveMs,
      clickToAuthoritativeMs,
      clickToHistoryMs: clickToFirstMessageMs,
      errorPhase: status === "EVENTUAL_SUCCESS" ? undefined : "conversation_subscribe",
      errorCode: errorCodeFromMessage(options.errorMessage ?? null),
      rendererPrepareMs: rendererTiming?.rendererPrepareMs,
      hostPrepareMs: openTiming?.hostPrepareMs,
      providerRegistrySyncMs: openTiming?.providerRegistrySyncMs,
      taskMetaReadMs: openTiming?.taskMetaReadMs,
      cliRequestMs: openTiming?.cliRequestMs,
      cliBootstrapMs: openTiming?.cliBootstrapMs,
      cliSessionRestoreMs: openTiming?.cliSessionRestoreMs,
      initialFrameEncodeMs: openTiming?.initialFrameEncodeMs,
      initialFrameTransportMs: rendererTiming?.initialFrameTransportMs,
      rendererSnapshotApplyMs: rendererTiming?.rendererSnapshotApplyMs,
      reactRenderMs:
        runtime.commitAt !== undefined && rendererTiming?.snapshotAppliedAt !== undefined
          ? Math.max(0, runtime.commitAt - rendererTiming.snapshotAppliedAt)
          : undefined,
      paintToInteractiveMs: options.paintToInteractiveMs,
      cliProcessState: openTiming?.cliProcessState,
      sessionRuntimeState: openTiming?.sessionRuntimeState,
      snapshotRowCount: openTiming?.snapshotRowCount ?? snapshot?.rows.window.length,
    },
    options.reporter,
  );
}

interface UseSessionOpenArmsTelemetryParams {
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  openTiming?: ConversationOpenTiming;
  rendererTiming?: SessionOpenRendererTiming;
  openKind?: SessionOpenKind;
  openTrigger?: SessionOpenTrigger;
  startedAt?: number;
  status: "connecting" | "live" | "error" | "closed";
  lastError: string | null;
  enabled?: boolean;
  readOnly?: boolean;
  reporter?: SessionOpenArmsReporter | null;
}

/**
 * 以 pane 首次 acquire 为 Renderer 可观测的打开起点；同一逻辑打开只发一组 start/result。
 * Web/mobile 即使挂载，也因 reporter 未安装而保持 no-op。
 */
export function useSessionOpenArmsTelemetry({
  sessionId,
  snapshot,
  openTiming,
  rendererTiming,
  openKind,
  openTrigger,
  startedAt,
  status,
  lastError,
  enabled = true,
  readOnly = false,
  reporter,
}: UseSessionOpenArmsTelemetryParams): void {
  const runtimeRef = useRef<SessionOpenRuntime | null>(null);
  const latestTimingRef = useRef<{
    openTiming?: ConversationOpenTiming;
    rendererTiming?: SessionOpenRendererTiming;
  }>({ openTiming, rendererTiming });
  latestTimingRef.current = { openTiming, rendererTiming };

  useLayoutEffect(() => {
    if (!enabled || readOnly || !sessionId) {
      runtimeRef.current = null;
      return undefined;
    }
    const resolvedOpenKind: SessionOpenKind =
      openKind ?? (snapshot?.sessionId === sessionId ? "keep_warm" : "cold");
    const runtime: SessionOpenRuntime = {
      identity: {
        sessionOpenId: createSessionTraceId(),
        sessionId,
        openTrigger: openTrigger ?? "pane",
        openKind: resolvedOpenKind,
        clientMode: "desktop-continuous",
        // T-561 S1: 同一会话的第几次导航尝试；快速 A/B/A 不再被合并成一次。
        attemptCount: getSessionClickAttempt(sessionId),
      },
      startedAt: startedAt ?? now(),
      finished: false,
      thresholdExceeded: false,
      slowWarned: false,
    };
    runtimeRef.current = runtime;
    reportSessionOpenStart(runtime.identity, reporter);
    // 慢打开先告警，但不把仍在进行中的会话标成最终失败；30s 只是诊断阈值。
    runtime.slowTimerId = setTimeout(() => {
      if (runtime.finished) return;
      const latestTiming = latestTimingRef.current;
      reportSessionOpenResult(
        {
          ...runtime.identity,
          status: "SLOW_OPEN_WARNING",
          totalMs: Math.max(0, now() - runtime.startedAt),
          openTiming: latestTiming.openTiming,
          rendererTiming: latestTiming.rendererTiming,
        } as any,
        reporter,
      );
      runtime.slowWarned = true;
    }, 10_000);
    runtime.thresholdTimerId = setTimeout(() => {
      if (runtime.finished) return;
      const latestTiming = latestTimingRef.current;
      reportSessionOpenResult(
        {
          ...runtime.identity,
          status: "OPEN_TIMEOUT_THRESHOLD_EXCEEDED",
          totalMs: Math.max(0, now() - runtime.startedAt),
          openTiming: latestTiming.openTiming,
          rendererTiming: latestTiming.rendererTiming,
        } as any,
        reporter,
      );
      runtime.thresholdExceeded = true;
    }, SESSION_OPEN_TIMEOUT_MS);
    return () => {
      if (runtime.slowTimerId !== undefined) clearTimeout(runtime.slowTimerId);
      if (runtime.thresholdTimerId !== undefined) clearTimeout(runtime.thresholdTimerId);
      if (!runtime.finished && runtimeRef.current === runtime) {
        finishSessionOpen(runtime, "USER_CANCELLED", {
          openTiming: latestTimingRef.current.openTiming,
          rendererTiming: latestTimingRef.current.rendererTiming,
          reporter,
        });
      }
      if (runtimeRef.current === runtime) runtimeRef.current = null;
    };
  }, [enabled, openKind, openTrigger, readOnly, reporter, sessionId, startedAt]);

  useLayoutEffect(() => {
    const runtime = runtimeRef.current;
    // Bug 原因：runtime 重连会保留旧 snapshot；connecting/error 时仅凭 sessionId 命中会把
    // 尚不可交互或最终失败的打开提前记成 success。成功终态必须与 UI 的 live 状态一致。
    if (
      !runtime ||
      runtime.finished ||
      status !== "live" ||
      !sessionId ||
      snapshot?.sessionId !== sessionId
    ) {
      return;
    }
    runtime.commitAt = now();
    const cancelPaint = scheduleAfterPaint(() => {
      finishSessionOpen(runtime, "EVENTUAL_SUCCESS", {
        snapshot,
        openTiming,
        rendererTiming,
        paintToInteractiveMs: Math.max(0, now() - runtime.commitAt!),
        reporter,
      });
    });
    return cancelPaint;
  }, [openTiming, rendererTiming, reporter, sessionId, snapshot, status]);

  useLayoutEffect(() => {
    const runtime = runtimeRef.current;
    if (!runtime || runtime.finished || status !== "error") return;
    finishSessionOpen(runtime, "FINAL_FAILURE", {
      openTiming,
      rendererTiming,
      errorMessage: lastError,
      reporter,
    });
  }, [lastError, openTiming, rendererTiming, reporter, status]);
}
