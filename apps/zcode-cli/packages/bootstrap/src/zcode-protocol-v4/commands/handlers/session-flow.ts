// 会话流命令组：sendText / stop（模式样板）。
// 每个命令组一个文件：handler 纯函数 (host, envelope) → CommandResult|undefined，
// 决策逻辑直驱 core，环境能力走 host 钩子（见 ../types.ts 的过渡标注）。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
  SubmissionMode,
} from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelection } from "@zcode/shared";
import { createModelExecutionContext } from "../../../zcode-protocol/model-execution.js";
import type { SteerTurnOptions } from "../../../app/types.js";
import { parseProviderQualifiedModelSelection } from "../../../app/provider-registry-selection.js";
import { createTurnStopError, type TurnAttachment } from "@zcode/core";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { admitRecognizedContinueFromSendText, isRecognizedContinueCommand, isSessionBusyForContinue } from "../continue-command.js";
import { inputIntentMetadata } from "../input-intent.js";
import { startPromptTurn, turnBackgroundAttributionOf } from "../prompt-turn.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { V4CommandNoopError } from "../../v4-gateway.js";

/** 等 idle 轮询参数：25ms 间隔、5s 超时。 */
const IDLE_POLL_INTERVAL_MS = 25;
const IDLE_POLL_TIMEOUT_MS = 5_000;
/**
 * T-806: how long a preemption waits for the Core turn record to settle after
 * its foreground execution is gone. Bounded so a turn that never settles cannot
 * hang the command; admission then reports it exactly as before.
 */
export const ACTIVE_TURN_SETTLE_TIMEOUT_MS = 5_000;

export class V4InputAdmissionRejectedError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
  ) {
    super(message);
    this.name = "V4InputAdmissionRejectedError";
  }
}

/** V4 用户输入统一准入：正文或附件至少存在一个。 */
export function hasPromptInput(text: string, attachments: readonly unknown[] | undefined): boolean {
  return text.trim().length > 0 || Boolean(attachments && attachments.length > 0);
}

/** held（inputRouting.mode=choice）下 sendText/sendGoalCommand 缺 disposition → 拒绝。 */
class V4HeldQueueDispositionRequiredError extends Error {
  readonly reasonCode = "heldQueueDispositionRequired";
  constructor() {
    super("held queue requires heldQueueDisposition (clearQueueAndSend | keepQueueAndSend)");
    this.name = "V4HeldQueueDispositionRequiredError";
  }
}

/** 确认框打开后队列被另一端增删：旧确认不能继续清空/保留并发送。 */
class V4HeldQueueConfirmationStaleError extends Error {
  readonly reasonCode = "guard.heldQueueConfirmationStale";
  constructor() {
    super("paused queue changed after send confirmation opened");
    this.name = "V4HeldQueueConfirmationStaleError";
  }
}

/**
 * §9 (SAIHANDOFF MODE-2): the held queue is a deliberate operator pause
 * (durable fact pauseOrigin=user / stopped / manual). An unattended sender
 * (agent_runtime/import) must not start a turn on it — its keepQueueAndSend
 * would keep the queued items but still auto-start work the operator parked.
 * The sender parks truthfully instead; error-held queues (pauseOrigin=system)
 * keep today's deliver-and-repair behavior.
 */
class V4HeldQueueOperatorHoldRefusedError extends Error {
  readonly reasonCode = "heldQueueOperatorHoldRefused";
  constructor(sessionId: string) {
    super(`held queue is an operator pause; unattended sender refused: ${sessionId}`);
    this.name = "V4HeldQueueOperatorHoldRefusedError";
  }
}

/** §9: only a declared machine provenance is unattended; legacy senders and real_user stay attended. */
function isUnattendedQueueSender(provenance: { origin?: unknown } | undefined): boolean {
  const origin = provenance?.origin;
  return origin === "agent_runtime" || origin === "import";
}

export async function enqueueDeferredInputForBusyWork(
  record: V4SessionRecordView,
  text: string,
  options: {
    commandKind?: SteerTurnOptions["commandKind"];
    inputId: string;
    queryId: SteerTurnOptions["queryId"];
    intent?: SteerTurnOptions["intent"];
    attachments?: TurnAttachment[];
    toolDisallowlist?: SteerTurnOptions["toolDisallowlist"];
  },
): Promise<boolean> {
  if (!record.app.enqueueDeferredInput) return false;
  const result = await record.app.enqueueDeferredInput(text, {
    ...(options.commandKind ? { commandKind: options.commandKind } : {}),
    delivery: "queue",
    inputId: options.inputId,
    ...(options.intent ? { intent: options.intent } : {}),
    ...(options.attachments ? { attachments: options.attachments } : {}),
    ...(options.toolDisallowlist ? { toolDisallowlist: options.toolDisallowlist } : {}),
    queryId: options.queryId,
  });
  if (result.kind === "queued") return true;
  throw new V4InputAdmissionRejectedError(
    result.reason === "input_too_large"
      ? "proto.payloadTooLarge"
      : result.reason === "empty_input"
        ? "proto.invalidPayload"
        : "fault.command.inputRejected",
    `deferred input rejected: ${result.reason}`,
  );
}

/** 等 idle 超时（active turn 的 finally 5s 内未释放锁）→ 放弃重发并报错。 */
export class V4SessionIdleTimeoutError extends Error {
  constructor(sessionId: string) {
    super(`v4 timed out waiting for session idle: ${sessionId}`);
    this.name = "V4SessionIdleTimeoutError";
  }
}

/**
 * completed + queue>0 + autoDrain=false（投影 inputRouting.mode=choice）时，
 * 输入不静默入队：
 * clear → 先清空 queue 再 startNow；keep → 保留 queue 直接 startNow；缺省 → reject。
 */
export async function applyHeldQueueDisposition(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  disposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
  expectedQueueItemIds?: readonly string[],
  provenance?: { origin?: unknown },
): Promise<void> {
  const routing = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  if (routing !== "choice") return;
  if (!disposition) {
    throw new V4HeldQueueDispositionRequiredError();
  }
  // §9 cause-aware admission: keepQueueAndSend from an unattended producer on an
  // operator-held queue is a masked auto-start. The durable fact decides the
  // cause; missing/unreadable facts fail closed as operator holds, while a
  // system/error hold (or a durable autoDrain=true) keeps the unattended path
  // that §8 relies on to repair error-paused sessions.
  if (disposition === "keepQueueAndSend" && isUnattendedQueueSender(provenance)) {
    const fact = (await host.getQueueAutoDrainFact?.(record.app.sessionId)) ?? null;
    const operatorHold =
      fact === null ||
      (!fact.autoDrain &&
        (fact.pauseOrigin === "user" ||
          fact.pauseReason === "stopped" ||
          fact.pauseReason === "manual" ||
          // A pause fact with no cause markers at all is a legacy/partial row:
          // fail closed as an operator hold. Technical holds always name their
          // cause (error/system_error), so they never land here.
          (fact.pauseOrigin === undefined && fact.pauseReason === undefined)));
    if (operatorHold) {
      throw new V4HeldQueueOperatorHoldRefusedError(record.app.sessionId);
    }
  }
  if (expectedQueueItemIds) {
    const expected = new Set(expectedQueueItemIds);
    const sameItems =
      expected.size === expectedQueueItemIds.length &&
      host.getQueueLength?.(record.app.sessionId) === expected.size &&
      expectedQueueItemIds.every(
        (queueItemId) => host.getQueueItem?.(record.app.sessionId, queueItemId) !== null,
      );
    if (!sameItems) {
      throw new V4HeldQueueConfirmationStaleError();
    }
  }
  if (disposition === "clearQueueAndSend") {
    await record.app.clearQueueItems();
  }
}

/**
 * 兼容 admission：新发送端显式提交 Selection/Mode；旧发送端在 CLI 接收边界把
 * 当前 Session 值固定进 canonical intent。固定完成后 Queue/Guide 不再读取可变 Session。
 */
export function resolveSubmittedExecutionState(
  record: V4SessionRecordView,
  payload: {
    modelSelection?: ModelSelection;
    mode?: SubmissionMode;
    planEnabled?: boolean;
  },
): { modelSelection: ModelSelection; mode: SubmissionMode; planEnabled: boolean } {
  let modelSelection = payload.modelSelection;
  if (!modelSelection) {
    const runtimeSelection = record.app.runtime?.getSessionModelSelection?.();
    const entrySelection = runtimeSelection
      ? undefined
      : parseProviderQualifiedModelSelection(record.app.getModel());
    if (!runtimeSelection && !entrySelection) {
      throw new Error(`Session model must be provider-qualified: ${record.app.getModel()}`);
    }
    // getThoughtLevel() 是 Active Model 的 effective 展示事实。把它补回
    // canonical intent 会把 Config 默认值伪装成显式 pin；旧发送端只能固定 Session
    // 已经持有的稀疏 Selection，不能在 admission 时重新解释它。
    modelSelection = runtimeSelection
      ? {
          providerId: runtimeSelection.providerId,
          modelId: runtimeSelection.modelId,
          ...(runtimeSelection.options ? { options: { ...runtimeSelection.options } } : {}),
        }
      : {
          providerId: entrySelection!.providerId,
          modelId: entrySelection!.modelId,
          ...(entrySelection!.options ? { options: { ...entrySelection!.options } } : {}),
        };
  }
  const current = resolveExecutionState({
    mode: record.app.getMode?.(),
    planEnabled: record.app.runtime?.getPlanEnabled?.(),
  });
  const state = resolveExecutionState(payload, current);
  return {
    modelSelection,
    mode: state.mode === "auto" ? "build" : state.mode,
    planEnabled: state.planEnabled,
  };
}
/**
 * sendText：只做协议/held/model/附件校验，start/queue 交给同一 session 的 Core admission。
 * held（choice）时仍按 heldQueueDisposition 裁决。
 */
async function sendText(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendText"];
  const record = requireRecord(host, envelope.sessionId);
  requireAutomaticRetryIdle(host, record, payload.idleOnly);
  // 旧校验只看正文，UI 已允许的 attachment-only query 会在 CLI 被误判为空。
  if (!hasPromptInput(payload.text, payload.attachments)) {
    throw new V4InputAdmissionRejectedError("proto.invalidPayload", "input must not be empty");
  }
  const attachments = await mapAttachmentRefsToTurnAttachments(record.app, payload.attachments);
  const submittedExecutionState = resolveSubmittedExecutionState(record, payload);
  const submissionIntent = (options: Parameters<typeof inputIntentMetadata>[1]) =>
    inputIntentMetadata(envelope, {
      ...options,
      ...submittedExecutionState,
      // T-283: a producer may DECLARE its provenance; admission classifies it.
      ...(payload.inputProvenance ? { inputProvenance: payload.inputProvenance } : {}),
    });
  const routingMode = host.getInputRoutingMode?.(envelope.sessionId ?? "") ?? null;
  // T-853: a recognized continuation ("cc", "continue", ...) adds no message
  // ahead of the held items -- it resumes the Work and the queue stays held.
  // The composer therefore never asks the clear/keep question for it, so an
  // absent disposition here means "keep". Requiring one refused every typed
  // "cc" on a held queue with heldQueueDispositionRequired. Unattended
  // producers still pass the operator-hold check in applyHeldQueueDisposition.
  const heldQueueDisposition =
    payload.heldQueueDisposition ??
    (isRecognizedContinueCommand(payload.text, payload.attachments)
      ? ("keepQueueAndSend" as const)
      : undefined);
  // P0 (operator rule): a deliberate mid-turn message must never cancel the
  // agent's current action. A running turn (`enqueue`/`guide` routing) therefore
  // DOWNGRADES an explicit startNow to the deferred lane: the message is admitted
  // now and starts at the next turn boundary. Only the Stop command aborts a
  // turn -- sending, however deliberate, never does.
  const turnBusy = routingMode === "enqueue" || routingMode === "guide";
  const requestedStartNow = payload.requestedDelivery === "startNow";
  const forceStartNow = requestedStartNow && !turnBusy;
  const effectiveDelivery = requestedStartNow && turnBusy ? "queue" : payload.requestedDelivery;
  const foregroundPromotionLeaseId = forceStartNow ? `send-now:${envelope.commandId}` : undefined;
  let foregroundPromotionLeaseAcquired = false;
  const releaseForegroundPromotionLease = () => {
    if (!foregroundPromotionLeaseAcquired || !foregroundPromotionLeaseId) return;
    record.app.runtime.releaseForegroundPromotionLease(foregroundPromotionLeaseId);
    foregroundPromotionLeaseAcquired = false;
  };
  if (forceStartNow) {
    // Idle session: the "send now" lease only keeps the start atomic. There is no
    // turn to preempt here -- a busy send was downgraded to the queue above, so
    // this branch can never abort an action the agent is running.
    const leaseResult = record.app.runtime.acquireForegroundPromotionLease({
      leaseId: foregroundPromotionLeaseId!,
      mode: "after-current",
      promotedInputId: envelope.commandId,
    });
    if (leaseResult.kind !== "acquired") {
      throw new V4InputAdmissionRejectedError(
        "fault.command.inputRejected",
        "send now foreground promotion is busy",
      );
    }
    foregroundPromotionLeaseAcquired = true;
    try {
      // startNow 旧分支把 held queue 裁决误当成默认路由的一部分整体跳过，
      // 导致用户确认“清空队列并发送”后旧输入仍可能被 drain。单条消息的
      // delivery 只决定新输入何时消费，不能绕过已有队列的用户裁决和过期校验。
      await applyHeldQueueDisposition(
        host,
        record,
        heldQueueDisposition,
        payload.expectedHeldQueueItemIds,
        payload.inputProvenance,
      );
    } catch (error) {
      releaseForegroundPromotionLease();
      throw error;
    }
  }
  if (!forceStartNow) {
    await applyHeldQueueDisposition(
      host,
      record,
      heldQueueDisposition,
      payload.expectedHeldQueueItemIds,
      payload.inputProvenance,
    );
  }
  // T-284 (SAIHANDOFF F-04): a recognized mechanical continuation is never a
  // model prompt; the shared helper admits it or refuses with a receipt.
  if (
    isRecognizedContinueCommand(payload.text, payload.attachments) &&
    !isSessionBusyForContinue(record)
  ) {
    try {
      return (await admitRecognizedContinueFromSendText(host, record, envelope, payload, routingMode)) ?? undefined;
    } finally {
      releaseForegroundPromotionLease();
    }
  }
  let started;
  // 附件命令面：AttachmentRef → TurnAttachment 在闸门后映射（active turn 已排除）。
  try {
    const intent = submissionIntent({
      text: payload.text,
      requestedDelivery:
        effectiveDelivery ??
        (routingMode === "guide" ? "guide" : routingMode === "enqueue" ? "queue" : "startNow"),
      ...(routingMode === "guide" && attachments?.length
        ? { fallbackReasonCode: "guide.attachmentsUnsupported" }
        : {}),
      attachmentRefs: payload.attachments,
      sharedContextRefs: payload.context_refs,
    });
    started = await startPromptTurn(host, record, {
      content: payload.text,
      ...(payload.browserAmbientContext
        ? { browserAmbientContext: payload.browserAmbientContext }
        : {}),
      inputId: envelope.commandId,
      intent,
      ...(payload.context_refs ? { sharedContextRefs: payload.context_refs } : {}),
      ...(payload.auditCampaignId ? { auditCampaignId: payload.auditCampaignId } : {}),
      ...turnBackgroundAttributionOf(payload),
      toolDisallowlist: payload.toolDisallowlist,
      ...(payload.modelExecution
        ? { modelExecution: createModelExecutionContext(payload.modelExecution) }
        : {}),
      ...(attachments ? { attachments } : {}),
      // promotion lease 本身属于 Core busy authority；若不声明 requireIdle，
      // 抢占完成后的 startNow 会先落 deferred queue，待 lease 释放后再被自动 drain。
      ...(forceStartNow || payload.idleOnly ? { requireIdle: true } : {}),
    });
  } finally {
    releaseForegroundPromotionLease();
  }
  if (started.admission.kind === "queued") {
    return {
      type: "inputAccepted",
      delivery: "queue",
      inputId: envelope.commandId,
    };
  }
  return {
    type: "inputAccepted",
    delivery: "startNow",
    inputId: envelope.commandId,
  };
}

/** 自动重试复用 Core admission；已有工作或队列时，绝不能又塞一条 cc。 */
export function requireAutomaticRetryIdle(host: V4CommandCoreHost, record: V4SessionRecordView, idleOnly?: boolean): void {
  if (!idleOnly) return;
  const routing = host.getInputRoutingMode?.(record.app.sessionId);
  if (record.activeAbortController || record.app.runtime.hasActiveOrQueuedTurnWork() ||
      (host.getQueueLength?.(record.app.sessionId) ?? 0) > 0 || (routing != null && routing !== "startNow")) {
    throw new V4InputAdmissionRejectedError("guard.automaticRetryRequiresIdle", "Automatic retry requires an idle session with no queued input");
  }
}

/** stop：精确取消投影中看到的 runtime 前台执行，并把 active goal 收口为 paused。 */
async function stop(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const payload = envelope.payload as CommandPayloadMap["stop"];
  // T-805 (SRC-612, supersedes T-776): Stop pauses the queue whoever authored
  // its head. The operator's own queued prompt waits behind the "Jätka" hold
  // instead of being sent the moment the response is cancelled.
  const runtimeStop = record.app.runtime?.stopActiveForegroundExecution?.({
    expectedForegroundExecutionId: payload.expectedForegroundExecutionId,
    operatorStop: true,
    preserveQueueAutoDrainOnCancel: false,
    reason: "v4 session stopped",
  });
  host.logger?.info?.("v4 stop foreground execution inspected", {
    activeForegroundExecutionId:
      runtimeStop?.kind === "mismatch"
        ? runtimeStop.activeForegroundExecutionId
        : runtimeStop?.kind === "stopped"
          ? runtimeStop.foregroundExecutionId
          : undefined,
    event: "v4.stop.foreground_execution_inspected",
    expectedForegroundExecutionId: payload.expectedForegroundExecutionId,
    module: "bootstrap.zcode_protocol_v4.commands",
    runtimeStopKind: runtimeStop?.kind ?? "unsupported",
    sessionId: record.app.sessionId,
  });
  if (
    payload.expectedForegroundExecutionId !== undefined &&
    (runtimeStop?.kind === "idle" || runtimeStop?.kind === "mismatch")
  ) {
    // T-710: the Stop raced a newly started execution (usually an automatic
    // continuation/retry). Killing that unseen run would be wrong, but doing
    // nothing made Stop look broken: the goal stayed open and the next
    // continuation started at once. The operator's gesture still takes effect
    // on FUTURE automation -- hold the queue and pause the goal -- then report
    // the no-op so the renderer can refresh its expected execution id.
    await holdQueueAndPauseGoal(host, record);
    throw new V4CommandNoopError("guard.stopTargetChanged");
  }
  if (runtimeStop?.kind === "stopped") {
    // 先打断 runtime-owned verifier/continuation，再等待 goal pause；否则 verifier 可能在
    // pause RPC 完成前通过并接入下一次 continuation。
    record.activeAbortController?.abort(createTurnStopError("operator", "v4 session stopped"));
    await holdQueueAndPauseGoal(host, record);
    return undefined;
  }
  // 兼容 compact 与旧客户端：它们没有 runtime foreground execution token，仍由
  // bootstrap 外层 controller 提供取消窗口。
  const activePrompt = record.activeAbortController;
  if (!activePrompt) return undefined;
  // 先提交暂停请求，再立即取消计算；目标库延迟只影响命令确认。
  const settleStop = holdQueueAndPauseGoal(host, record);
  activePrompt.abort(createTurnStopError("operator", "v4 session stopped"));
  await settleStop;
  return undefined;
}

/**
 * The part of Stop that outlives the racing execution identity (T-710): a held
 * queue and a paused goal are what make the operator's gesture stick.
 *
 * T-805 (SRC-612): every queue is held, an operator-authored head included --
 * the operator asked that Stop pause what is queued rather than send it next
 * (this reverses T-776). The durable goal is paused by the same gesture.
 *
 * Written BEFORE the abort is fully observable elsewhere, so a later
 * TurnComplete(cancelled) finds the queue already proven operator-paused
 * (T-559) and cannot rewrite the attribution.
 */
async function holdQueueAndPauseGoal(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): Promise<void> {
  const queueLength = host.getQueueLength?.(record.app.sessionId) ?? 0;
  if (queueLength > 0) {
    try {
      // verifier 已越过普通 turn catch，不能依赖 TurnComplete(cancelled)
      // 翻转 runtime queue gate；显式写入 false，确保 future queue 原位 held。
      // T-559: 这条事實是操作者的手勢，必須帶自己的 provenance。無歸因的
      // setAutoDrain(false) 會被投影默認成 manual/user，banner 於是只能說一句
      // 泛泛的「隊列已暫停」，而恢復分類也拿不到 operator_stopped 這個權威事實。
      await record.app.setQueueAutoDrain(false, {
        pauseReason: "stopped",
        pauseOrigin: "user",
        pauseReasonCode: "operator_stopped",
      });
    } catch (error) {
      host.logger?.warn?.("v4 stop failed to hold following queue", {
        error: error instanceof Error ? error.message : String(error),
        sessionId: record.app.sessionId,
      });
    }
  }
  const pausedGoal = await pauseActiveGoal(host, record);
  if (pausedGoal) {
    await host.afterLegacyStateMutation?.(record, "session_stop_goal_paused");
  }
}

/**
 * An explicit operator Stop pauses the durable goal. Nothing else does: a
 * technical preemption only holds the execution attempt (see
 * `preemptActiveTurnAndWait`), because a persisted PAUSED used as a temporary
 * mutex outlives a crash and parks the goal forever (T-620 §5).
 */
async function pauseActiveGoal(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): Promise<boolean> {
  // 注意：方法必须经 app 调用（不可解构，实现可能依赖 this 绑定）。
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return false;
  }
  try {
    // T-478: only the operator's own gesture stamps the operator origin.
    const paused = await record.app.updateTargetStatus("paused", "operator");
    return Boolean(paused);
  } catch (error) {
    host.logger?.warn?.("v4 stop failed to pause active goal", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
    return false;
  }
}

/** 轮询等 Bootstrap turn 与 Core foreground command 的 finally 都释放 authority。 */
async function waitForSessionIdle(record: V4SessionRecordView): Promise<void> {
  const deadline = Date.now() + IDLE_POLL_TIMEOUT_MS;
  while (
    record.activeAbortController !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined
  ) {
    const runtimeActive =
      record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined;
    if (!runtimeActive && record.activeAbortController?.signal.aborted) {
      // T-780: the Core execution is gone and the bootstrap turn was aborted.
      // A continuation wrapper that never settles post-abort must not keep the
      // session busy forever; the wrapper's own finally is identity-guarded.
      record.activeAbortController = undefined;
      continue;
    }
    if (Date.now() >= deadline) {
      throw new V4SessionIdleTimeoutError(record.app.sessionId);
    }
    await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_INTERVAL_MS));
  }
  // T-806 (SRC-613): the Core turn can outlive its foreground execution -- a
  // stream that honours the abort late, or the T-780 grace release. Admitting
  // the promoted input (Suuna / sendQueuedNow, edit, retry) while that turn
  // record still exists is refused as `turn_not_steerable`, so wait for it too.
  const settleDeadline = Date.now() + ACTIVE_TURN_SETTLE_TIMEOUT_MS;
  while (
    record.app.runtime?.getActiveTurnInfo?.() !== undefined &&
    Date.now() < settleDeadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_INTERVAL_MS));
  }
}

/** 等待旧执行释放，返回 Core 是否实际取消了前台执行。 */
export async function preemptActiveTurnAndWait(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  options: {
    abortMessage: string;
    preserveQueueAutoDrainOnCancel?: boolean;
    /**
     * Set only when the caller IS the operator's own gesture (CLEAR drops the
     * goal). A technical preemption must never park the durable goal.
     */
    operatorGoalPause?: { mutationReason: string };
  },
): Promise<boolean> {
  const bootstrapAbortController = record.activeAbortController;
  // background notification 的 model-only turn 由 Core runtime command
  // 独立持有 foreground authority，不会创建 Bootstrap activeAbortController。
  // 忽略这点会误判 idle，随后把被提升的 queue item steer 回旧 notification turn。
  const runtimeStop = record.app.runtime?.stopActiveForegroundExecution?.({
    preserveQueueAutoDrainOnCancel: options.preserveQueueAutoDrainOnCancel === true,
    preemption: true,
    reason: options.abortMessage,
  });
  if (bootstrapAbortController || runtimeStop?.kind === "stopped") {
    // T-620 §5: stop THIS attempt only. The goal stays ACTIVE; the barrier below
    // plus the foreground promotion lease keep a parallel continuation out until
    // the old execution has released authority, so no durable PAUSED is needed
    // as a mutex. Only an explicit operator gesture may pause the goal.
    if (options.operatorGoalPause) {
      const pausedGoal = await pauseActiveGoal(host, record);
      if (pausedGoal) {
        await host.afterLegacyStateMutation?.(record, options.operatorGoalPause.mutationReason);
      }
    }
    bootstrapAbortController?.abort(createTurnStopError("preemption", options.abortMessage));
  }
  await waitForSessionIdle(record);
  return runtimeStop?.kind === "stopped";
}

export const sessionFlowHandlers = { sendText, stop };
import { resolveExecutionState } from "@zcode/shared";
