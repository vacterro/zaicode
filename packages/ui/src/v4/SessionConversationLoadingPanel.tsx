import { useEffect, useRef, useState } from "react";
import { TID_V4_RETRY_SUBSCRIBE } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ConversationStoreStatus } from "@/v4/conversationProjectionStore.js";
import { diagnosticSummaryText } from "@/v4/SessionSubscriptionErrorPanel.js";
import type { SubscriptionDiagnosticsSnapshot } from "@/v4/subscriptionDiagnostics.js";

/**
 * 打开一个已存在的会话时，正文区真实处在哪个阶段。
 *
 * "live" 只说明订阅被接受（ACK），不说明权威投影已落地：ACK 与首个 snapshot 之间
 * 存在一个「订阅健康、投影还空」的窗口。此前该窗口在 UI 上没有任何表达——pane 的
 * emptyState 只服务草稿，已有会话为空时就是一块什么都不画的空白。
 */
export type ConversationOpenStage = "connecting" | "waitingInitialSnapshot" | "recovering";

export function resolveConversationOpenStage(input: {
  status: ConversationStoreStatus;
  hasSnapshot: boolean;
  recoveryAttempts: number;
}): ConversationOpenStage {
  if (input.recoveryAttempts > 0) return "recovering";
  if (input.status === "live" && !input.hasSnapshot) return "waitingInitialSnapshot";
  return "connecting";
}

const STAGE_MESSAGE_IDS: Record<ConversationOpenStage, string> = {
  connecting: "chat.sessionOpen.stage.connecting",
  waitingInitialSnapshot: "chat.sessionOpen.stage.waitingSnapshot",
  recovering: "chat.sessionOpen.stage.recovering",
};

/** 超过该时长才升级成带诊断信息的慢加载面板：正常的亚秒级打开不该看到告警。 */
const SLOW_OPEN_DIAGNOSTIC_MS = 10_000;

const ELAPSED_TICK_MS = 1_000;

/** 与 lease.startedAt 同一时钟域：混用 Date.now() 会把已过时长算成 50 年。 */
function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

interface SessionConversationLoadingPanelProps {
  stage: ConversationOpenStage;
  /** 本 pane 取得 lease 的 Renderer 单调时钟起点；缺失时以挂载时刻起算。 */
  startedAt?: number;
  onReconnect: () => void;
  diagnostics?: SubscriptionDiagnosticsSnapshot | null;
}

/**
 * 已选中会话的空白正文区替代物。
 *
 * 原则：不在已加载的历史上盖加载层（那份投影仍然可读，pane 走 timeline 正常路径），
 * 只在「一份投影都没有」时出现；文案随真实阶段变化，不会永远说 waiting for snapshot。
 */
export function SessionConversationLoadingPanel({
  stage,
  startedAt,
  onReconnect,
  diagnostics = null,
}: SessionConversationLoadingPanelProps) {
  const { intl } = useZCodeIntl();
  const mountedAtRef = useRef<number>(monotonicNow());
  const originAt = startedAt ?? mountedAtRef.current;
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, monotonicNow() - originAt));

  useEffect(() => {
    const tick = () => setElapsedMs(Math.max(0, monotonicNow() - originAt));
    tick();
    const timer = setInterval(tick, ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [originAt]);

  const elapsedSeconds = Math.floor(elapsedMs / ELAPSED_TICK_MS);
  const slow = elapsedMs >= SLOW_OPEN_DIAGNOSTIC_MS;
  const stageLabel = intl.formatMessage({ id: STAGE_MESSAGE_IDS[stage] });

  const handleCopyDiagnostics = () => {
    if (!diagnostics || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(diagnosticSummaryText(diagnostics)).then(() => {
      toast(intl.formatMessage({ id: "chat.error.copyFull.copied" }));
    });
  };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="v4-session-open-loading"
      data-v4-open-stage={stage}
      data-v4-open-slow={slow ? "true" : "false"}
      className="flex min-h-full w-full flex-col items-center justify-center gap-2 p-4 text-ui-base text-[var(--color-foreground-subtle)]"
    >
      <Spinner className="size-4" />
      <p className="text-[var(--color-foreground)]">
        {intl.formatMessage({ id: "chat.sessionOpen.loading" })}
      </p>
      <p data-testid="v4-session-open-stage">{stageLabel}</p>
      {elapsedSeconds > 0 ? (
        <p data-testid="v4-session-open-elapsed">
          {intl.formatMessage({ id: "chat.sessionOpen.elapsed" }, { seconds: elapsedSeconds })}
        </p>
      ) : null}
      {slow ? (
        <p className="text-center text-warning">
          {intl.formatMessage({ id: "chat.sessionOpen.slow" })}
        </p>
      ) : null}
      {slow ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {diagnostics ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="v4-session-open-copy-diagnostics"
              onClick={handleCopyDiagnostics}
            >
              {intl.formatMessage({ id: "chat.sessionOpen.copyDiagnostics" })}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={TID_V4_RETRY_SUBSCRIBE}
            onClick={onReconnect}
          >
            {intl.formatMessage({ id: "workspaceSidebar.reconnect" })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
