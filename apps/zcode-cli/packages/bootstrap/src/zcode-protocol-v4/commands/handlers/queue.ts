// queue 命令组：deleteQueueItem / editQueueItem / reorderQueueItem / setAutoDrain /
// setFollowupMode / sendQueuedNow（原生重做，组文件样板见 session-flow.ts）。
// 决策逻辑直驱 core（app 层 queue API，批1 已搬运）；queueItemId ≡ core 的
// pendingInputId（同一 id 空间，无需翻译）。queue 变更的事件由 core runtime 自发，
// 经 gateway ingest 推进 v4 投影——本组不需要 legacy 广播钩子。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { materializeAttachmentRefsForQueue } from "../attachment-materialization.js";
import { admitRecognizedContinue, isRecognizedContinueCommand } from "../continue-command.js";
import { inputIntentMetadataFromQueueItem } from "../input-intent.js";
import { startPromptTurn } from "../prompt-turn.js";
import {
  publishOperatorTaskCarrier,
  revokeOperatorIngressReceipts,
} from "../operator-task-carrier.js";
import { cancelOperatorTask } from "../operator-task-cancellation.js";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import {
  applyGoalCommand,
  parseGoalObjectiveFromCommandText,
  startManualCompact,
  V4GoalCompactRejectedError,
} from "./goal-compact.js";
import { preemptActiveTurnAndWait } from "./session-flow.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import { commandExecutionContextOf } from "../executor.js";
import { commitPromotionRemoval } from "./promotion-commit.js";
import { watchPromotedInputConsumption } from "./promotion-consumption-watch.js";
export { V4SessionIdleTimeoutError } from "./session-flow.js";

const QUEUE_LEDGER_DISPOSITION_NOOP = {
  promoted: ["queue.alreadyConsumed", "the message was already delivered into the conversation"],
  cancelled: ["queue.alreadyCancelled", "the message was already cancelled"],
  discarded: ["queue.alreadyDiscarded", "the message was already settled as not deliverable"],
  failed: ["queue.deliveryFailed", "the message delivery failed; it is no longer pending"],
  admitted: [
    "queue.dispositionUnknown",
    "the message is still pending in the ledger but not in the runtime queue",
  ],
} as const;

async function buildAuthoritativeQueueItemNoop(
  host: V4CommandCoreHost,
  sessionId: string,
  queueItemId: string,
  before: { dispatch: { state: string } } | null,
): Promise<V4CommandNoopError> {
  if (before?.dispatch.state === "reserved" || before?.dispatch.state === "promoting") {
    return new V4CommandNoopError(
      "queue.dispatchInProgress",
      "the message is already being delivered by the active turn",
    );
  }
  const disposition =
    (await host.getSessionInputDisposition?.(sessionId, queueItemId)) ?? "missing";
  const entry = disposition !== "missing" ? QUEUE_LEDGER_DISPOSITION_NOOP[disposition] : undefined;
  if (entry && disposition !== "admitted")
    host.dropSettledQueueItem?.(sessionId, queueItemId, disposition === "promoted");
  return entry
    ? new V4CommandNoopError(entry[0], entry[1])
    : new V4CommandNoopError(
        "queue.dispositionUnknown",
        "no authoritative disposition exists for this message",
      );
}

class V4QueueItemReservedError extends Error {
  readonly reasonCode = "guard.queueItemReserved";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow queue item already reserved: ${queueItemId}`);
    this.name = "V4QueueItemReservedError";
  }
}

/** T-804: the projection no longer holds the promoted item (its own start consumed it). */
function promotedItemLeftQueue(
  host: V4CommandCoreHost,
  sessionId: string,
  queueItemId: string,
): boolean {
  return host.getQueueItem !== undefined && host.getQueueItem(sessionId, queueItemId) === null;
}

class V4QueuePromotionCommitError extends Error {
  readonly reasonCode = "fault.command.queuePromotionCommitFailed";
  constructor(queueItemId: string) {
    super(`v4 sendQueuedNow started but failed to remove queue item: ${queueItemId}`);
    this.name = "V4QueuePromotionCommitError";
  }
}

class V4QueueItemNotEditableError extends Error {
  readonly reasonCode = "guard.queueItemNotEditable";
  constructor(queueItemId: string) {
    super(`v4 queue item is not editable: ${queueItemId}`);
    this.name = "V4QueueItemNotEditableError";
  }
}

export class V4QueuePromotionLeaseUnavailableError extends Error {
  readonly reasonCode = "guard.queuePromotionBusy";
  constructor(activeLeaseId?: string) {
    super(
      activeLeaseId
        ? `v4 queue promotion is owned by another lease: ${activeLeaseId}`
        : "v4 queue promotion requires an idle Core runtime",
    );
    this.name = "V4QueuePromotionLeaseUnavailableError";
  }
}

/** T-394: 编辑撞上 reserved/promoting——该项已经归属一次 dispatch，不能再改文本。 */
class V4QueueItemEditReservedError extends Error {
  readonly reasonCode = "guard.queueItemReserved";
  constructor(queueItemId: string) {
    super(`v4 queue item is reserved for another dispatch: ${queueItemId}`);
    this.name = "V4QueueItemEditReservedError";
  }
}

/** T-738: a typed maintenance intent or a non-steerable turn cannot take a guide. */
class V4QueueItemNotGuideableError extends Error {
  readonly reasonCode = "guard.queueItemNotGuideable";
  constructor(queueItemId: string, detail: string) {
    super(`v4 queue item cannot become a guide: ${queueItemId} (${detail})`);
    this.name = "V4QueueItemNotGuideableError";
  }
}

async function changeQueueItemDelivery(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
  delivery: "guide" | "queue",
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as { queueItemId: string; expectedTurnId?: string };
  const record = requireRecord(host, envelope.sessionId);
  const traceOptions = { traceContext: record.traceContext };
  const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  if (queueItem === null) {
    throw await buildAuthoritativeQueueItemNoop(
      host,
      record.app.sessionId,
      payload.queueItemId,
      null,
    );
  }
  if (queueItem.kind === "compact" || queueItem.kind === "sendGoalCommand") {
    throw new V4QueueItemNotGuideableError(payload.queueItemId, "typed-maintenance");
  }
  if (queueItem.dispatch.state !== "queued") {
    throw new V4QueueItemEditReservedError(payload.queueItemId);
  }
  // T-753: cross-turn guide items need mapped TurnAttachment bytes, not just refs.
  const attachments =
    delivery === "guide" && Array.isArray(queueItem.attachments) && queueItem.attachments.length > 0
      ? await mapAttachmentRefsToTurnAttachments(record.app, queueItem.attachments)
      : undefined;
  const outcome = await record.app.setQueueItemDelivery(payload.queueItemId, delivery, {
    ...(payload.expectedTurnId ? { expectedTurnId: payload.expectedTurnId } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...traceOptions,
  });
  if (outcome === "missing") {
    throw await buildAuthoritativeQueueItemNoop(
      host,
      record.app.sessionId,
      payload.queueItemId,
      queueItem,
    );
  }
  if (outcome === "reserved") throw new V4QueueItemEditReservedError(payload.queueItemId);
  if (outcome === "turn_mismatch") throw new V4CommandNoopError("queue.turnChanged");
  if (outcome === "not_steerable" || outcome === "not_guideable") {
    throw new V4QueueItemNotGuideableError(payload.queueItemId, outcome);
  }
  // "changed" and idempotent "unchanged" are both truthful success.
  return undefined;
}

async function promoteQueueItemToGuide(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  return changeQueueItemDelivery(host, envelope, "guide");
}

async function returnQueueItemToQueue(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  return changeQueueItemDelivery(host, envelope, "queue");
}

async function deleteQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["deleteQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  // T-750: read the projection BEFORE the mutation so a lost race is classifiable.
  const before = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  // T-749 / T-755 / T-756 / T-757: cancellation records the operator's intent
  // first, then the local removal, then the authority fence. Any interruption
  // between them leaves a durable obligation a trusted boundary settles.
  const cancellation = await cancelOperatorTask(
    record.workspace.workspacePath,
    payload.queueItemId,
    () => record.app.removeQueueItem(payload.queueItemId),
  );
  if (cancellation.removed) {
    if (!cancellation.revocation?.admissionAuthoritative) {
      host.logger?.warn?.(
        "v4 deleteQueueItem local cancellation without authoritative revocation",
        {
          queueItemId: payload.queueItemId,
          sessionId: record.app.sessionId,
          revocationStatus: cancellation.revocation?.status ?? null,
          obligationPath: cancellation.revocation?.obligationPath ?? null,
        },
      );
    }
    return undefined;
  }
  host.logger?.info?.("v4 deleteQueueItem settled without removal", {
    queueItemId: payload.queueItemId,
    sessionId: record.app.sessionId,
    dispatchState: before?.dispatch.state ?? null,
  });
  throw await buildAuthoritativeQueueItemNoop(
    host,
    record.app.sessionId,
    payload.queueItemId,
    before,
  );
}

async function editQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
  if (queueItem === null) {
    // T-394 / T-750: 未命中的项不是"已编辑"，也不把缺席伪造成消费；按账本权威终态回复。
    host.logger?.info?.("v4 editQueueItem settled without live item", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
    throw await buildAuthoritativeQueueItemNoop(
      host,
      record.app.sessionId,
      payload.queueItemId,
      null,
    );
  }
  if (queueItem.kind === "compact") {
    // compact 是 typed maintenance intent；允许改文本会把它伪装成普通输入，
    // 但 commandKind 仍是 compact，消费时产生与 UI 文案不一致的压缩副作用。
    throw new V4QueueItemNotEditableError(payload.queueItemId);
  }
  if (queueItem.dispatch.state !== "queued") {
    // reserved/promoting：该项已经归属一次 dispatch，改文本会与那次提升竞态。
    throw new V4QueueItemEditReservedError(payload.queueItemId);
  }
  // T-738: hold the item out of the guide drain while text and attachments are
  // replaced. Without this, a drain can consume the new text with the old file
  // set (or the reverse) between the two authoritative writes.
  record.app.runtime?.beginPendingInputEdit?.(payload.queueItemId);
  try {
    // T-425: attachments (when present) replace the item's whole file set, and
    // the bytes must be materialised BEFORE the ledger moves: a ref that is still
    // a bare local path would silently downgrade an item T-419 made recoverable.
    // `[]` is a real instruction ("this item now carries none"), so presence --
    // never length -- decides whether this is a replace.
    const replacement =
      payload.attachments === undefined
        ? undefined
        : await (async () => {
            const refs = await materializeAttachmentRefsForQueue(record.app, payload.attachments);
            // core requires one mapping per ref; an empty set maps to undefined,
            // so normalise it back to [] rather than dropping the instruction.
            return {
              refs,
              attachments: (await mapAttachmentRefsToTurnAttachments(record.app, refs)) ?? [],
            };
          })();
    // core reducer 同 id 原地更新（保位）；Core 拒绝 = 权威没改，必须如实上报。
    const edited = await record.app.editQueueItem(payload.queueItemId, payload.newText);
    if (!edited) {
      host.logger?.warn?.("v4 editQueueItem refused", {
        queueItemId: payload.queueItemId,
        sessionId: record.app.sessionId,
      });
      throw new V4QueueItemNotEditableError(payload.queueItemId);
    }
    if (replacement !== undefined) {
      // Two writes, one accepted edit: if the text landed, a refused attachment
      // write must not report the whole command as saved. The files did not move,
      // so restore the old text before reporting refusal.
      const replaced = await record.app.replaceQueueItemAttachments(
        payload.queueItemId,
        replacement.refs,
        replacement.attachments,
        { traceContext: record.traceContext },
      );
      if (!replaced) {
        if (payload.newText !== queueItem.text) {
          await record.app.editQueueItem(payload.queueItemId, queueItem.text).catch((error) => {
            host.logger?.warn?.("v4 editQueueItem text rollback failed", {
              queueItemId: payload.queueItemId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
        host.logger?.warn?.("v4 editQueueItem attachment replace refused", {
          queueItemId: payload.queueItemId,
          sessionId: record.app.sessionId,
        });
        throw new V4QueueItemNotEditableError(payload.queueItemId);
      }
    }
    // T-749 / T-752: the carrier is per-message transport, so an edit must
    // supersede prior ingress receipts and replace its bytes atomically while
    // `beginPendingInputEdit` fences both guide drain and queue promotion.
    // If publishing the edited revision fails, revoke stale receipts so no old
    // or mixed revision can ever be consumed.
    if (payload.newText !== queueItem.text) {
      const republished = await publishOperatorTaskCarrier({
        projectPath: record.workspace.workspacePath,
        text: payload.newText,
        messageId: payload.queueItemId,
        sessionId: record.app.sessionId,
        provenance: queueItem.provenance ?? null,
        logger: host.logger,
      }).catch(async (error: unknown) => {
        host.logger?.warn?.("operator task carrier edit refresh failed", {
          queueItemId: payload.queueItemId,
          error: error instanceof Error ? error.message : String(error),
        });
        const revocation = await revokeOperatorIngressReceipts(
          record.workspace.workspacePath,
          payload.queueItemId,
          { reason: "superseded" },
        ).catch(() => null);
        if (!revocation?.admissionAuthoritative) {
          host.logger?.warn?.("operator task edit supersession authority incomplete", {
            queueItemId: payload.queueItemId,
            failures: revocation?.failures ?? [],
          });
        }
        return null;
      });
      if (!republished && queueItem.provenance?.origin === "real_user") {
        const revocation = await revokeOperatorIngressReceipts(
          record.workspace.workspacePath,
          payload.queueItemId,
          { reason: "superseded" },
        ).catch(() => null);
        if (!revocation?.admissionAuthoritative) {
          host.logger?.warn?.("operator task edit supersession authority incomplete", {
            queueItemId: payload.queueItemId,
            failures: revocation?.failures ?? [],
          });
        }
      } else if (
        republished?.delivery.revocation_status !== undefined &&
        republished.delivery.revocation_admission_authoritative === false
      ) {
        host.logger?.warn?.("operator task edit supersession authority incomplete", {
          queueItemId: payload.queueItemId,
          revocationStatus: republished.delivery.revocation_status,
          failures: republished.delivery.revocation_failures ?? [],
        });
      }
    }
    return undefined;
  } finally {
    record.app.runtime?.endPendingInputEdit?.(payload.queueItemId);
  }
}

async function reorderQueueItem(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["reorderQueueItem"];
  const record = requireRecord(host, envelope.sessionId);
  // beforeQueueItemId = null → 移到队尾（协议与 app API 同形，直传）。
  const moved = await record.app.reorderQueueItem(payload.queueItemId, payload.beforeQueueItemId);
  if (!moved) {
    host.logger?.warn?.("v4 reorderQueueItem missed", {
      queueItemId: payload.queueItemId,
      sessionId: record.app.sessionId,
    });
  }
  return undefined;
}

async function setAutoDrain(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setAutoDrain"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setQueueAutoDrain(payload.autoDrain, {
    pauseReason: payload.autoDrain ? undefined : "manual",
    pauseOrigin: payload.autoDrain ? undefined : "user",
    pauseReasonCode: payload.autoDrain ? undefined : "operator_paused",
  });
  if (payload.autoDrain) {
    // 不能只翻授权位：idle 暂停队列没有 active turn 可替它启动队首。复用 CLI
    // 权威 ready hook，busy 时只武装，idle 时立即按 sendQueuedNow 原子路径提升。
    await host.afterLegacyStateMutation?.(record, "queue_auto_drain_resumed");
  }
  return undefined;
}

async function setFollowupMode(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setFollowupMode"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setFollowupMode(payload.mode);
  return undefined;
}

/**
 * sendQueuedNow：reserve → Core promotion lease → stop barrier → start/promote → remove。
 * - 必须读取完整 QueueItem；text-only fallback 会丢 sourceCommandId/附件/client/order，禁止使用。
 * - stop 复用 session-flow 的语义：goal-pause barrier（否则 verifier 未收 abort 时
 *   queue 无法 drain）→ abort；只 abort 不 await。
 * - 等 idle 语义：锁由后台 turn 的 finally 释放（见 prompt-turn 文件头 3），
 *   abort 后立刻重发会撞 "A prompt is already running"，必须轮询等锁释放。
 * - start 之前任一步失败都 release reservation，原项原位保留；start 成功后才 remove。
 */
async function sendQueuedNow(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["sendQueuedNow"];
  const record = requireRecord(host, envelope.sessionId);
  const reservationId = envelope.commandId;
  const autoDrainPromotion = commandExecutionContextOf(envelope)?.autoDrainPromotion === true;
  const foregroundPromotionLeaseId = `queue-promotion:${reservationId}`;
  const traceOptions = { traceContext: record.traceContext };
  let queueItemReserved = false;
  let startAdmitted = false;
  let leaseReleaseOwnedByBackground = false;
  let foregroundPromotionLeaseAcquired = false;
  let promotedTurnCompletion: Promise<unknown> | undefined;
  try {
    const queueItem = host.getQueueItem?.(record.app.sessionId, payload.queueItemId) ?? null;
    if (queueItem === null) {
      throw await buildAuthoritativeQueueItemNoop(
        host,
        record.app.sessionId,
        payload.queueItemId,
        null,
      );
    }
    const acquirePromotionLease = (mode: "after-current" | "idle-only"): void => {
      const leaseResult = record.app.runtime.acquireForegroundPromotionLease({
        leaseId: foregroundPromotionLeaseId,
        mode,
        promotedInputId: queueItem.sourceCommandId,
      });
      if (leaseResult.kind !== "acquired") {
        throw new V4QueuePromotionLeaseUnavailableError(
          leaseResult.kind === "conflict" ? leaseResult.leaseId : undefined,
        );
      }
      foregroundPromotionLeaseAcquired = true;
    };
    if (autoDrainPromotion) acquirePromotionLease("idle-only");
    if (!(await record.app.reserveQueueItem(payload.queueItemId, reservationId, traceOptions))) {
      // Refused is not always "owned by another dispatch": a message that already ran
      // has nothing left to reserve, and would be refused for ever.
      const noop = await buildAuthoritativeQueueItemNoop(
        host,
        record.app.sessionId,
        payload.queueItemId,
        null,
      );
      throw noop.reasonCode === "queue.dispositionUnknown"
        ? new V4QueueItemReservedError(payload.queueItemId)
        : noop;
    }
    queueItemReserved = true;
    const objective =
      queueItem.kind === "sendGoalCommand"
        ? parseGoalObjectiveFromCommandText(queueItem.text)
        : undefined;
    if (queueItem.kind === "sendGoalCommand" && !objective) {
      throw new V4GoalCompactRejectedError("emptyObjective", "Usage: /goal <objective>");
    }
    // 附件缺失/损坏必须在 reserve 之后再判：先占位，才能保证“失败保留原项原位”。
    // mapAttachmentRefsToTurnAttachments 对不可读 artifact 已改为抛结构化 fault，
    // 因此这里不再需要额外的空洞占位分支——异常会让 finally 释放 reservation。
    const attachments =
      queueItem.kind === "compact"
        ? undefined
        : await mapAttachmentRefsToTurnAttachments(record.app, queueItem.attachments);
    if (!autoDrainPromotion) acquirePromotionLease("after-current");
    let preempted = false;
    if (!autoDrainPromotion) {
      preempted = await preemptActiveTurnAndWait(host, record, {
        abortMessage: "v4 sendQueuedNow preempts active turn",
        preserveQueueAutoDrainOnCancel: true,
      });
    }
    if (
      !(await record.app.markQueueItemPromoting(payload.queueItemId, reservationId, traceOptions))
    ) {
      throw new V4QueueItemReservedError(payload.queueItemId);
    }
    if (queueItem.kind === "compact") {
      await startManualCompact(host, record, queueItem.sourceCommandId, foregroundPromotionLeaseId);
      leaseReleaseOwnedByBackground = true;
    } else if (queueItem.kind === "sendGoalCommand") {
      const intent = inputIntentMetadataFromQueueItem(queueItem, objective ?? queueItem.text);
      const goalContinuationWillStart = !(
        intent.planEnabled ??
        record.app.runtime?.getPlanEnabled?.() ??
        record.app.getMode?.() === "plan"
      );
      await applyGoalCommand(host, record, {
        displayText: queueItem.text,
        foregroundPromotionLeaseId,
        // Selecting one queued item for immediate promotion is already the
        // operator's keep-the-rest decision. Requiring another held-choice field
        // here made every goal promotion fail before reaching its generation fence.
        heldQueueDisposition: payload.heldQueueDisposition ?? "keepQueueAndSend",
        // §9: the promotion gesture is attended even when the queued item was
        // originally authored by an automatic /goal.
        heldQueuePromotion: true,
        inputId: queueItem.sourceCommandId,
        intent,
        objective: objective!,
      });
      leaseReleaseOwnedByBackground = goalContinuationWillStart;
    } else if (
      queueItem.kind === "sendText" &&
      isRecognizedContinueCommand(queueItem.text, queueItem.attachments)
    ) {
      // T-284: a queued bare `cc` promotes into the mechanical continuation
      // (or a refusal that keeps the item queued), never into a model turn.
      const intent = inputIntentMetadataFromQueueItem(queueItem, queueItem.text);
      await admitRecognizedContinue(host, record, {
        inputId: queueItem.sourceCommandId,
        intent,
        operatorText: queueItem.text,
      });
    } else {
      const intent = inputIntentMetadataFromQueueItem(queueItem, queueItem.text);
      const started = await startPromptTurn(host, record, {
        content: queueItem.text,
        inputId: queueItem.sourceCommandId,
        // 手动提升若实际抢占旧执行，同样是 human steer；自动 drain 不产生此标记。
        ...(preempted && !attachments?.length ? { inputPresentation: "user_steer" as const } : {}),
        intent,
        requireIdle: true,
        toolDisallowlist: queueItem.toolDisallowlist,
        ...(attachments ? { attachments } : {}),
      });
      // 旧 fake app/兼容命令可能不返回 admission receipt；真实 app 已在 Core admission
      // 处完成 started 校验。只有明确 queued/rejected 才能判定 promotion 未启动。
      if (started.admission.kind === "queued" || started.admission.kind === "rejected") {
        throw new V4QueuePromotionLeaseUnavailableError();
      }
      promotedTurnCompletion = started.completion;
    }
    startAdmitted = true;
    const removed = await commitPromotionRemoval(
      () => record.app.removeQueueItem(payload.queueItemId, { reason: "promoted", reservationId, ...traceOptions }),
      () => promotedItemLeftQueue(host, record.app.sessionId, payload.queueItemId),
    );
    // T-804 (SRC-611): the started turn promotes its own input (SessionInputPromoted)
    // and that can land before this removal, which then finds nothing to remove.
    // An item that already left the queue is a committed promotion, not a fault:
    // pausing the queue for it stopped every later message behind a turn that ran.
    if (!removed && !promotedItemLeftQueue(host, record.app.sessionId, payload.queueItemId)) {
      throw new V4QueuePromotionCommitError(payload.queueItemId);
    }
    if (queueItem.kind === "compact") {
      // no-op compact 可能在 promoting 项删除前就完成；它的 ready hook 此时看见的
      // 仍是 dispatch=promoting，无法继续消费下一条 typed intent。删除后再过一次 mutation
      // 边界可关闭这个竞态；正常慢 compact 因 active controller 存在不会重复 drain。
      await host.afterLegacyStateMutation?.(record, "queue_compact_promoted");
    }
    if (promotedTurnCompletion) {
      watchPromotedInputConsumption({
        host,
        record,
        queueItem,
        completion: promotedTurnCompletion,
        traceContext: record.traceContext,
      });
    }
    return undefined;
  } finally {
    if (foregroundPromotionLeaseAcquired && !leaseReleaseOwnedByBackground) {
      record.app.runtime.releaseForegroundPromotionLease(foregroundPromotionLeaseId);
    }
    // start 一旦 admitted 就不能 release，否则 remove 异常时另一端会重复执行；此时保持
    // promoting 供显式 resync/故障处理。start 前失败则安全回滚到 queued。
    if (queueItemReserved && !startAdmitted) {
      await record.app.releaseQueueItemReservation(
        payload.queueItemId,
        reservationId,
        traceOptions,
      );
    }
  }
}

export const queueHandlers = {
  deleteQueueItem,
  editQueueItem,
  promoteQueueItemToGuide,
  returnQueueItemToQueue,
  reorderQueueItem,
  setAutoDrain,
  setFollowupMode,
  sendQueuedNow,
};
