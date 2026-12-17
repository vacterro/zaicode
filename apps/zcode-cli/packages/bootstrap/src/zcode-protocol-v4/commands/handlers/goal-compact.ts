// goal/compact 命令组：compact / sendGoalCommand / pauseGoal / resumeGoal。
// 语义自旧 server-operations compactSession/goalSession/continueGoalAfterChange 搬运，
// 决策逻辑（compact 去重 / active turn barrier / goal 续跑）直驱 core，不经旧协议 op。
//
// 与旧协议路径的映射（保真基线）：
// - compactSession（server-operations.ts:1805）→ compact
// - goalSession action:"set"（:1919，含重复 set 收敛 replace）→ sendGoalCommand
// - goalSession action:"resume"（:1980）→ resumeGoal
// - continueGoalAfterChange / runGoalContinuationInBackground（:2204-2269）→ ../continue-command 共用
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { createTurnStopError } from "@zcode/core";
import type { SteerTurnOptions } from "../../../app/types.js";
import { runWithSessionResidencyFinalization } from "../../../zcode-protocol/session-residency.js";
import { inputIntentMetadata } from "../input-intent.js";
import {
  goalGenerationBindingOf,
  overTerminalAuthorizationOf,
  staleAutomaticGoalWriteReason,
  terminalReactivationRefusal,
} from "../goal-generation-fence.js";
import { continueGoalAfterChange } from "../continue-command.js";
import { goalCommandQueueText } from "../goal-command-text.js";
import {
  admitBusyGoalCommand,
  alreadyOwnedAutomaticGoalRefusal,
  automaticGoalTakeUp,
} from "../automatic-goal-admission.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
export { parseGoalObjectiveFromCommandText } from "../goal-command-text.js";
import { V4GoalCompactRejectedError, resumeGoalInPlace } from "../goal-resume.js";
export { V4GoalCompactRejectedError };
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import {
  applyHeldQueueDisposition,
  enqueueDeferredInputForBusyWork,
  resolveSubmittedExecutionState,
  V4InputAdmissionRejectedError,
  requireAutomaticRetryIdle,
} from "./session-flow.js";

// 手动 compact 在后台 turn 真正登记前，下一条 command 已可能完成 admission。
// 仅看 runtime activeTurn 会留下一个极短的重复 compact 窗口；controller WeakSet 只补齐
// operation lock 的同步边界，不复制 queue 或 lifecycle 业务状态。
const manualCompactControllers = new WeakSet<AbortController>();

/**
 * compact：手动上下文压缩（v4 payload 为空对象，无 instructions 变体）。
 *
 * barrier 语义：
 * 1. running/goal verifier/goal continuation/tool work → typed compact intent 入 FIFO。
 * 2. held queue → 追加队尾，不绕过既有 future intent。
 * 3. running 或 queued compact 已存在 → compactOperationLock，禁止重复压缩。
 */
async function compact(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const activeTurn = record.app.runtime.getActiveTurnInfo();
  const activeController = record.activeAbortController;
  if (
    activeTurn?.kind === "compact" ||
    (activeController ? manualCompactControllers.has(activeController) : false) ||
    host.hasQueueItemKind?.(record.app.sessionId, "compact")
  ) {
    host.logger?.info?.("v4 compact already running or queued, rejected", {
      commandId: envelope.commandId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
    throw new V4GoalCompactRejectedError(
      "compactOperationLock",
      "Compact is already running or queued",
    );
  }
  if (record.restoreWarning) {
    // 与 prompt-turn 相同的闸门：恢复失败的会话不能静默续写（含 compact turn）。
    throw new V4GoalCompactRejectedError("restoreWarning", record.restoreWarning.message);
  }

  const routingMode = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  const busy = Boolean(record.activeAbortController) || Boolean(activeTurn);
  if (busy || routingMode === "enqueue" || routingMode === "guide" || routingMode === "choice") {
    const intent = inputIntentMetadata(envelope, {
      requestedDelivery: "queue",
      text: "/compact",
    });
    const queueOptions = {
      commandKind: "compact" as const,
      inputId: envelope.commandId,
      intent,
      queryId: envelope.commandId as NonNullable<SteerTurnOptions["queryId"]>,
    };
    if (await enqueueDeferredInputForBusyWork(record, "/compact", queueOptions)) {
      return undefined;
    }
    const queued = await record.app.steerTurn("/compact", {
      ...queueOptions,
      delivery: "queue",
    });
    if (queued.kind === "rejected") {
      throw new V4InputAdmissionRejectedError(
        queued.reason === "input_too_large"
          ? "proto.payloadTooLarge"
          : queued.reason === "empty_input"
            ? "proto.invalidPayload"
            : "fault.command.inputRejected",
        `compact input queue rejected: ${queued.reason}`,
      );
    }
    return undefined;
  }

  await startManualCompact(host, record, envelope.commandId);
  return undefined;
}

/** queue promotion 与直接命令共用唯一手动 compact 启动路径。 */
export async function startManualCompact(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  inputId: string,
  foregroundPromotionLeaseId?: string,
): Promise<void> {
  if (record.restoreWarning) {
    throw new V4GoalCompactRejectedError("restoreWarning", record.restoreWarning.message);
  }
  // 冷恢复后用户可能直接触发 /compact（不先经 sendText），compact 的后台模型请求
  // 同样需要模型就绪检查——钩子（见 types.ts）。
  await host.ensureModelReady?.(record);
  const abortController = new AbortController();
  // compact 的真实模型请求在后台执行，但 Stop 仍通过
  // record.activeAbortController 中断。不登记 controller，压缩中的请求会跑到自然结束。
  record.activeAbortController = abortController;
  manualCompactControllers.add(abortController);
  void runWithSessionResidencyFinalization(record, () =>
    runCompactTurnInBackground(host, record, {
      abortController,
      foregroundPromotionLeaseId,
      inputId,
    }),
  ).catch(() => {
    // 后台 compact 的错误经事件流（CompactStarted/终态 marker）降级上报；兜底防 unhandled rejection。
  });
}

async function runCompactTurnInBackground(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    abortController: AbortController;
    foregroundPromotionLeaseId?: string;
    inputId: string;
  },
): Promise<void> {
  const startedAt = Date.now();
  let mutationReason = "session_compacted";
  let lifecycleStatus: "success" | "failed" | "cancelled" = "success";
  host.logger?.info?.("v4 background compact started", {
    inputId: params.inputId,
    sessionId: record.app.sessionId,
    workspacePath: record.workspace.workspacePath,
  });
  try {
    await record.app.submitPrompt("/compact", {
      abortSignal: params.abortController.signal,
      inputId: params.inputId,
    });
  } catch (error) {
    lifecycleStatus = params.abortController.signal.aborted ? "cancelled" : "failed";
    mutationReason =
      lifecycleStatus === "cancelled" ? "session_compact_cancelled" : "session_compact_failed";
    if ((host.getQueueLength?.(record.app.sessionId) ?? 0) > 0) {
      try {
        // queued compact 是 FIFO barrier；失败/Stop 后若继续 auto-drain，
        // 后续文本会越过用户显式维护意图。与普通 Stop 一致切为 held。
        // T-559: compact 的中断是 runtime 事实，不是操作者裁决。無歸因的呼叫
        // 會被投影默認為 manual/user，把一次可恢復的壓縮中斷永久標成「你用
        // 戶暫停了隊列」。真正的操作者 Stop 已經在 session-flow 寫下 user 事實，
        // 投影的操作者優先規則不會把它降級成 system。
        await record.app.setQueueAutoDrain(false, {
          pauseReason: "system_error",
          pauseOrigin: "system",
        });
      } catch (holdError) {
        host.logger?.warn?.("v4 compact failed to hold following queue", {
          error: holdError instanceof Error ? holdError.message : String(holdError),
          inputId: params.inputId,
          sessionId: record.app.sessionId,
        });
      }
    }
    host.logger?.warn?.("v4 background compact failed", {
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      inputId: params.inputId,
      sessionId: record.app.sessionId,
      workspacePath: record.workspace.workspacePath,
    });
  } finally {
    if (params.foregroundPromotionLeaseId) {
      record.app.runtime.releaseForegroundPromotionLease(params.foregroundPromotionLeaseId);
    }
    manualCompactControllers.delete(params.abortController);
    if (record.activeAbortController === params.abortController) {
      // ready 边界（关键约束）：compact 结束后必须先释放 active lock 再广播；
      // 否则 queued prompt 或后续 /compact 会在 ready 边界短暂撞上旧 controller。
      record.activeAbortController = undefined;
    }
  }
  try {
    // compact 没有 user message，不能依赖 SessionInputPromoted 解 pin；无论 lifecycle
    // 成功/失败/取消，都用 timeline command fact 阻止重启后把已执行命令再次提示重放。
    await host.recordPersistentCommandFact?.(
      record.app.sessionId,
      "timeline",
      {
        commandId: params.inputId,
        status: "accepted",
        revisionAtDecision: 0,
      },
      { lifecycleStatus },
    );
  } catch (error) {
    // compact 已执行，不能因查重旁路写失败伪装为模型执行失败。
    host.logger?.warn?.("v4 compact persistent command fact failed", {
      commandId: params.inputId,
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
  }
  // 旧协议路径在此调 afterStateMutation → 用钩子等价替代（随旧广播删除）。
  await host.afterLegacyStateMutation?.(record, mutationReason);
}

/**
 * sendGoalCommand：设置/更新 goal（旧 goalSession action:"set"）。
 *
 * barrier 语义（自旧协议路径保真 + v4 队列补齐）：
 * 1. active turn → 入队为 sendGoalCommand：/goal 是目标状态写入，不是普通 prompt；
 *    运行中不能直接改 target，但也不能丢弃。队列项必须保留命令身份，等 ready 边界执行。
 * 2. 重复 set 收敛 replace 语义（关键约束）：输入框里的 `/goal 新目标` 是用户
 *    显式提交的新目标；已有目标时继续要求 replace 会让用户以为目标已变更但数据库仍保留
 *    旧目标。这里读到已有 target 就按替换路径处理（差异只体现在广播 reason）。
 */
async function sendGoalCommand(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendGoalCommand"];
  const record = requireRecord(host, envelope.sessionId);
  const objective = payload.text.trim();
  requireAutomaticRetryIdle(host, record, payload.idleOnly);
  if (objective.length === 0) {
    throw new V4GoalCompactRejectedError("emptyObjective", "Usage: /goal <objective>");
  }
  const submittedExecutionState = resolveSubmittedExecutionState(record, payload);
  if (submittedExecutionState.planEnabled) {
    throw new V4GoalCompactRejectedError(
      "guard.planGoalMutuallyExclusive",
      "Plan and Goal cannot be active at the same time.",
    );
  }
  const routingMode = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  // 代次绑定必须在构建 intent 之前取：它说明这条命令是针对哪个 durable goal 决定的。
  const admittedGoalGeneration = await goalGenerationBindingOf(record.app);
  // Wave 1 P1: 自动命令越过已终态目标写入所需的授权，也是 admission 时从账本读出
  // 的事实，不能留到写入前才判断——那样一条陈旧命令就能借后来的人类输入复活终态目标。
  const admittedOverTerminalAuthorization = await overTerminalAuthorizationOf(record.app);
  const submissionIntent = (options: Parameters<typeof inputIntentMetadata>[1]) =>
    inputIntentMetadata(envelope, {
      ...options,
      ...submittedExecutionState,
      // Wave 1: admission 记录这条命令对准的 durable goal 代次，供提升/重放判定陈旧。
      ...(admittedGoalGeneration ? { goalGeneration: admittedGoalGeneration } : {}),
      // Wave 1 P1: over-terminal 授权同样由宿主持久证明，生产者不能声明它。
      ...(admittedOverTerminalAuthorization
        ? { overTerminalHumanInputID: admittedOverTerminalAuthorization }
        : {}),
      // T-283: a producer may DECLARE its provenance; admission classifies it.
      ...(payload.inputProvenance ? { inputProvenance: payload.inputProvenance } : {}),
    });
  if (record.activeAbortController || routingMode === "enqueue" || routingMode === "guide") {
    // /goal 是目标控制命令，active turn 中不能直接写 target；
    // 但产品语义要求 running/compacting/goal verifier 可入队。busy projection 可能
    // 早于 controller 登记，因此同时消费 inputRouting；commandKind 保住控制命令身份，
    // 后续消费时走 sendGoalCommand，而不是普通 user prompt。
    // T-558 (SAIHANDOFF MODE 2): every busy /goal producer reaches the queue
    // through ONE admission entry, which is also the only place a provably
    // automatic duplicate is coalesced. N producers built N commandIds, so
    // key-level idempotency could not see them as one goal decision.
    await admitBusyGoalCommand({
      host,
      record,
      commandId: envelope.commandId,
      objective,
      queuedText: goalCommandQueueText(payload.displayText, objective),
      intent: submissionIntent({ requestedDelivery: "queue", text: objective }),
    });
    return undefined;
  }
  await applyGoalCommand(host, record, {
    displayText: goalCommandQueueText(payload.displayText, objective),
    heldQueueDisposition: payload.heldQueueDisposition,
    expectedHeldQueueItemIds: payload.expectedHeldQueueItemIds,
    inputId: envelope.commandId,
    objective,
    idleOnly: payload.idleOnly,
    intent: submissionIntent({ requestedDelivery: "startNow", text: objective }),
  });
  return undefined;
}

export async function applyGoalCommand(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  params: {
    displayText?: string;
    heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend";
    expectedHeldQueueItemIds?: readonly string[];
    inputId: string;
    objective: string;
    idleOnly?: boolean;
    foregroundPromotionLeaseId?: string;
    intent?: SteerTurnOptions["intent"];
    /**
     * §9: true when this goal write is the promotion of an ALREADY admitted
     * queued item (sendQueuedNow). The promotion gesture itself is the
     * operator's keep-the-rest decision, so the item's own provenance (its
     * original author, e.g. an automatic /goal) must not be re-read as the
     * promoter's identity; a fresh automatic goal write stays unattended.
     */
    heldQueuePromotion?: boolean;
  },
): Promise<void> {
  // 目标行在任何写入之前读一次：already-owned 判定与终态栅栏读的是同一行。
  const existingTarget = await record.app.readTarget();
  // T-558: an automatic command that asks for the goal ALREADY open, on the same
  // generation, with the same objective is not new work. Writing it used to
  // start a replacement generation and a fresh continuation turn -- the idle
  // re-dispatch the operator sees as "cc 空转". The goal simply stays monitored.
  // Ordered after nothing and before every write: a terminal generation never
  // reaches here (status must be `active`), so the terminal fence keeps its say.
  const takeUp = automaticGoalTakeUp(
    existingTarget,
    params.intent?.provenance,
    params.objective,
    params.idleOnly === true,
  );
  // 恢复只能继续计划时看到的目标。即使文本相同，换代后也不能落入 setTarget。
  const claim = params.intent?.provenance;
  if (claim && (claim.recoveryTargetId !== undefined ||
      ["zaicode-crash-resume", "zaicode-turn-retry-watch", "zaicode-replay-recovery", "zaicode-background-supervisor"].includes(claim.producerId ?? "")) &&
      (!existingTarget || claim.recoveryTargetId !== existingTarget.targetID ||
       claim.goalGenerationId !== existingTarget.targetID || existingTarget.objective.trim() !== params.objective.trim() ||
       (!takeUp && existingTarget.status !== "active"))) {
    throw new V4GoalCompactRejectedError("guard.goalGenerationTerminal", "recovery requires the original goal");
  }
  // A sendQueuedNow promotion is the operator's own gesture, whoever wrote the item.
  if (takeUp === "operatorPaused" && !params.heldQueuePromotion) {
    throw new V4GoalCompactRejectedError(
      "guard.goalPausedByOperator",
      "the goal is paused and the runtime did not pause it: resume the goal to go on",
    );
  }
  const alreadyOwned = takeUp ? null : alreadyOwnedAutomaticGoalRefusal(
    existingTarget,
    params.intent?.provenance,
    params.objective,
  );
  if (alreadyOwned) throw new V4CommandNoopError("goal.automaticAlreadyOwned", alreadyOwned);
  if (claim?.recoveryTargetId && !takeUp) {
    throw new V4GoalCompactRejectedError("guard.goalGenerationTerminal", "recovery requires an idle goal");
  }
  // held choice 裁决（同 sendText；sendGoalCommand）。
  await applyHeldQueueDisposition(
    host,
    record,
    params.heldQueueDisposition,
    params.expectedHeldQueueItemIds,
    // §9: an automatic goal continuation is unattended — the same operator
    // hold that refuses a Director handoff must refuse this auto /goal too.
    // A sendQueuedNow promotion is the operator's own gesture and stays
    // attended even when the promoted item was originally automatic.
    params.heldQueuePromotion ? undefined : params.intent?.provenance,
  );
  // Wave 1 terminal fence：直接命令、sendQueuedNow 提升、retry/edit 都汇聚到这里，
  // 写入前用同一 durable 行裁决一次；拒绝时 sendQueuedNow 的 finally 回滚 reservation。
  const staleReason =
    existingTarget && staleAutomaticGoalWriteReason(params.intent?.provenance, existingTarget);
  if (staleReason) {
    throw new V4GoalCompactRejectedError("guard.goalGenerationTerminal", staleReason);
  }
  const replacesExistingGoal = Boolean(existingTarget);
  // Goal 的提交也已冻结执行状态；先关闭本次明确取消的 Plan，不能按旧 Runtime 状态拦住续跑。
  if (params.intent?.planEnabled !== undefined) {
    if (params.intent.planEnabled)
      throw new V4GoalCompactRejectedError(
        "guard.planGoalMutuallyExclusive",
        "Plan and Goal cannot be active at the same time.",
      );
    await record.app.runtime.setExecutionState(
      { mode: params.intent.mode, planEnabled: false },
      record.traceContext,
    );
  }
  requireAutomaticRetryIdle(host, record, params.idleOnly);
  if (existingTarget && takeUp) return await resumeGoalInPlace(host, record, existingTarget, params);
  // T-538 (SRC-384): an empty read is not an unconditional write. A human Goal B
  // committed between `readTarget()` and this call used to be replaced by this
  // automatic command, because "target was absent" reached the store as "no
  // condition at all". An automatic command that decided against an empty target
  // therefore writes with EXPECT_ABSENT: insert only while the row is still
  // absent, refuse otherwise. A human-authored command keeps the unconditional
  // replace semantics it is entitled to.
  const expectsAbsent =
    !existingTarget && params.intent?.provenance?.humanAuthored !== true;
  let writtenTarget;
  try {
    writtenTarget = await record.app.setTarget({
      ...(params.displayText ? { displayText: params.displayText } : {}),
      objective: params.objective,
      status: "active",
      ...(existingTarget
        ? {
            expectedTargetID: existingTarget.targetID,
            expectedTargetStatus: existingTarget.status,
            expectedTargetUpdatedAt: existingTarget.time.updated,
          }
        : expectsAbsent
          ? { expectAbsent: true as const }
          : {}),
      ...(params.intent ? { intent: params.intent } : {}),
    });
  } catch (error) {
    // The row appeared after this command decided against an empty target: the
    // winning writer (an operator goal) stays byte-identical and this command is
    // refused before any continuation, so it executes nothing.
    if ((error as { code?: string } | null)?.code === "goal_expect_absent_conflict") {
      throw new V4GoalCompactRejectedError(
        "guard.goalGenerationTerminal",
        "a goal was written while this automatic command expected none: resend the goal explicitly",
      );
    }
    throw error;
  }
  // The pre-write fence is still required for a precise refusal, but it is not
  // atomic. `setTarget` therefore compares the same generation in SQL. Any
  // interleaved terminal/replacement write leaves its row untouched and comes
  // back with a different/current id; never continue execution on that result.
  if (existingTarget && writtenTarget.targetID === existingTarget.targetID) {
    throw new V4GoalCompactRejectedError(
      "guard.goalGenerationTerminal",
      `the goal generation this command targeted (${existingTarget.targetID}) changed before the write: resend the goal explicitly`,
    );
  }
  await continueGoalAfterChange(host, record, {
    foregroundPromotionLeaseId: params.foregroundPromotionLeaseId,
    inputId: params.inputId,
    intent: params.intent,
    reason: replacesExistingGoal ? "goal_replaced" : "goal_set",
  });
}

/**
 * pauseGoal：独立 target 控制，不复用通用 stop 的 queue hold/disposition。
 * 旧 V4 只有 stop，导致没有 active controller 时无法暂停目标，也让 UI 无法
 * 准确表达“暂停目标”与“终止本轮”的差别。先结算 target active run，再终止当前 goal work。
 */
async function pauseGoal(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  const target = await record.app.readTarget();
  if (!target || target.status !== "active") {
    return undefined;
  }

  const activeController = record.activeAbortController;
  // T-478: /goal pause is the operator's explicit gesture.
  const paused = await record.app.updateTargetStatus("paused", "operator");
  if (!paused) return undefined;

  activeController?.abort(createTurnStopError("operator", "v4 goal paused"));
  await host.afterLegacyStateMutation?.(record, "goal_paused");
  return undefined;
}

/**
 * resumeGoal：paused → active（stopPausesActiveGoalTarget 的逆操作）。
 * 无 target → 幂等成功（旧协议路径返回 "No goal to resume." 且不改状态，不抛错）。
 */
async function resumeGoal(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (record.activeAbortController) {
    // 同 sendGoalCommand：resume 属旧 goalSession 的非 pause 动作，运行中拒绝。
    throw new V4GoalCompactRejectedError(
      "activeTurn",
      "Cannot manage goals while a prompt is running",
    );
  }
  // 只跳过续跑仍会留下 active Goal + Plan；恢复目标前就检查，不能先写入再拒绝。
  const planEnabled = record.app.runtime?.getPlanEnabled?.() ?? record.app.getMode?.() === "plan";
  if (planEnabled && (await record.app.readTarget())) {
    throw new V4GoalCompactRejectedError(
      "guard.planGoalMutuallyExclusive",
      "Plan and Goal cannot be active at the same time.",
    );
  }
  // Wave 1 P2：resume 是 status → active 的复活路径。一个已终态的代次不能被它静默
  // 重启，除非有宿主持久证明的新人类授权（旧协议 op 的 resume 走同一把尺子）。
  const currentTarget = await record.app.readTarget();
  // 没有账本可证 = 没有授权：绝不能凭渲染器本地状态复活终态目标。
  const reactivationRefusal = terminalReactivationRefusal(
    currentTarget,
    await record.app.readLatestHumanIngress?.(),
  );
  if (reactivationRefusal) {
    throw new V4GoalCompactRejectedError("guard.goalGenerationTerminal", reactivationRefusal);
  }
  if (!currentTarget) {
    host.logger?.info?.("v4 resumeGoal without target, noop", {
      commandId: envelope.commandId,
      sessionId: record.app.sessionId,
    });
    return undefined;
  }
  await resumeGoalInPlace(host, record, currentTarget, { inputId: envelope.commandId });
  return undefined;
}
export const goalCompactHandlers = { compact, pauseGoal, resumeGoal, sendGoalCommand };
