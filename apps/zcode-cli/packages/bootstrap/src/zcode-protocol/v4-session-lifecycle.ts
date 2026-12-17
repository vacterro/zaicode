import type { SessionId } from "@zcode/contracts";
import type { V4CommandCoreHost } from "../zcode-protocol-v4/commands/types.js";
import type { V4GatewayHost } from "../zcode-protocol-v4/v4-gateway.js";
import { V4CapabilityUnsupportedError } from "../zcode-protocol-v4/commands/handlers/interaction-background.js";
import { V4InputAdmissionRejectedError } from "../zcode-protocol-v4/commands/handlers/session-flow.js";
import { isTaskListSessionType } from "../zcode-protocol-v4/task-list-session-membership.js";
import { resolveWorkspaceRefFromId } from "./mapper.js";
import { decideQueueDrainAfterResume } from "./queue-drain-after-resume.js";
import { activateSessionForResume, createSessionRecordForV4 } from "./server-operations.js";
import { tryRecoverMissingPersistedSession } from "./session-recovery.js";
import { isSessionMarkedDeleted, markSessionDeleted } from "./session-queue-eligibility.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "./server-types.js";

// 生命周期适配器只持有关闭隔离标记，context.sessions / runtime owner 仍是唯一会话所有者。
// delete: admission -> shutdown -> close/protection release -> storage COMMIT -> index cleanup.
// Gateway 仍拥有 READY promise、索引投影与命令去重；此处不建立第二份队列或恢复状态。
export function createV4SessionLifecycle(
  context: ZCodeProtocolAgentServerContext,
  invalidatePersistentCommands: (sessionId: string) => void,
  autoDrainV4QueueIfReady: (record: ZCodeProtocolSessionRecord) => Promise<void>,
) {
  // close 尚未完成/失败的 app 仍由资源 owner 持有，但不能冒充可用 runtime 或被冷恢复复用。
  const unavailableSessionRecords = new WeakSet<ZCodeProtocolSessionRecord>();
  const deletingSessionIds = new Set<string>();
  const availableRecord = (sessionId: string): ZCodeProtocolSessionRecord | undefined => {
    const record = context.sessions.get(sessionId);
    if (deletingSessionIds.has(sessionId) || (record && unavailableSessionRecords.has(record))) {
      throw new V4InputAdmissionRejectedError(
        "fault.command.sessionDeleteDeferred",
        "session runtime is closing or close failed; deletion has not completed",
      );
    }
    return record;
  };
  const isSessionExecuting = (sessionId: string): boolean => {
    const record = context.sessions.get(sessionId);
    if (!record) return false;
    return record.activeAbortController !== undefined ||
      (record.residencyFinalizationCount ?? 0) > 0 ||
      record.app.runtime.hasResidencyBlockingWork?.() !== false ||
      context.v4Interactions.hasPendingForSession(sessionId);
  };

  return {
    // T39: a turn cancelled by the exit settles like any other, and its queue moved on: the
    // next message went to a process that was about to end. It waits for the next start.
    canAutoDrain: (record: ZCodeProtocolSessionRecord): boolean =>
      !unavailableSessionRecords.has(record) &&
      record.app.runtime.isShuttingDown?.() !== true &&
      context.sessions.get(record.app.sessionId) === record,
    commands: {
      // 同一注册表对象引用：view 是旧 record 的结构化窄视图，字段变更双向可见。
      getRecord: availableRecord,
      // closeSession 仍是非持久的关闭；deleteSession 不能复用这里的提前索引驱逐。
      closeSession: async (sessionId) => {
        const record = availableRecord(sessionId);
        if (!record) return;
        record.unsubscribe?.();
        await record.app.close?.();
        context.v4Gateway?.disposeSession(sessionId);
        context.sessions.delete(sessionId);
      },
      deleteSessionRecord: async (sessionId) => {
        const store = context.deps.sessionStore;
        if (!store?.deleteSession || !store.getSession) {
          throw new V4CapabilityUnsupportedError("deleteSessionRecord", sessionId);
        }
        const record = availableRecord(sessionId);
        deletingSessionIds.add(sessionId);
        let closed = false;
        try {
          // 先读持久 workspace，冷会话不应为删除而激活模型或伪造 registry record。
          const stored = await store.getSession(sessionId as SessionId);
          if (context.sessions.get(sessionId) !== record) {
            throw new V4InputAdmissionRejectedError(
              "fault.command.sessionDeleteDeferred", "session runtime changed during delete admission",
            );
          }
          if (isSessionExecuting(sessionId)) {
            throw new V4InputAdmissionRejectedError(
              "fault.command.sessionBusy", "cannot delete session while work is actively executing",
            );
          }
          if (record) {
            if (!record.app.close || !record.app.runtime.beginShutdown) {
              throw new V4CapabilityUnsupportedError("closeSession", sessionId);
            }
            unavailableSessionRecords.add(record);
            record.restoreWarning = {
              type: "fault.command.sessionDeleteDeferred",
              message: "Session runtime is closing; deletion has not completed. Reopen after recovery.",
            };
            try {
              // 同步阻止新工作，close resolve 后资源 owner 才释放 protectSessions。
              // 索引/publisher 保留到 storage COMMIT，拒删不再伪装成 session.removed。
              record.app.runtime.beginShutdown();
              record.unsubscribe?.();
              await record.app.close();
              closed = true;
            } catch (cause) {
              throw Object.assign(new Error("session close failed; deletion deferred", { cause }), {
                reasonCode: "fault.command.sessionDeleteDeferred",
              });
            }
          }
          if (context.sessions.get(sessionId) !== record) {
            throw new V4InputAdmissionRejectedError(
              "fault.command.sessionDeleteDeferred", "session runtime changed while closing",
            );
          }
          // T-658: an explicit operator delete resolves its own admitted inputs
          // and goal INSIDE the storage transaction. A refusal rolls that cleanup
          // back with the session intact; the old pre-delete mutation could leave
          // a surviving session with its queue cancelled and its goal erased.
          const deleted = await store.deleteSession(sessionId as SessionId, {
            resolvePendingWork: true,
          });
          if (deleted !== true && deleted !== false) {
            throw new Error("deleteSession storage returned no boolean acknowledgement");
          }
          // ponytail: boolean storage reports refusal only; add predicate detail when the port exposes it.
          if (!deleted && (await store.getSession(sessionId as SessionId)) !== null) {
            throw new V4InputAdmissionRejectedError(
              "fault.command.sessionDeleteRefused", "storage refused deletion; session history is retained",
            );
          }
          markSessionDeleted(sessionId);
          const workspaceId = record && isTaskListSessionType(record.taskType)
            ? record.workspace.workspaceKey
            : stored && isTaskListSessionType(stored.taskType)
              ? String(stored.workspaceID ?? "").trim() || stored.directory
              : undefined;
          // COMMIT 是不可逆边界；仅投影清理失败不能反转已提交的删除 ACK。
          try {
            await context.v4Gateway?.disposeDeletedSession(sessionId, workspaceId);
            invalidatePersistentCommands(sessionId);
          } catch (error) {
            try { context.logger?.warn("v4 committed deletion projection cleanup failed", { sessionId, error }); }
            catch { /* logger 不能把已提交删除变成失败 ACK。 */ }
          }
          return deleted ? "deleted" : "alreadyAbsent";
        } finally {
          // closed app 不可留在 registry 冒充可执行会话；DB/index 保留时下次订阅冷恢复。
          // close 失败则保留资源 owner 与不可用标记，避免另一个 runtime 并发接管。
          if (closed && context.sessions.get(sessionId) === record) context.sessions.delete(sessionId);
          deletingSessionIds.delete(sessionId);
        }
      },
      isSessionExecuting,
      // createSession 的执行面：record 建立/事件接线/catalog 同步/失败自清理全在旧
      // createSession op 内（半初始化 record 的回收顺序修过 bug，不重复实现）。
      // 语义决策（draft persistence / firstInput 走原生 prompt turn）在原生 handler。
      createSessionRecord: async ({
        workspaceId,
        mcpServers,
        offPeakToolEnabled,
        dynamicWorkflowEnabled,
        parentSessionId,
        recoveryReplacement,
      }) => {
        // workspaceId 双形态（Workspace Identity 约束）：
        // - 本地工作区 = workspacePath（identity 缺省时的 fallback）；
        // - 远程 pane（跨 workspace 分屏）= 远程 identity
        //   （remote:ssh/wsl/docker:...:<path>，UI buildRemoteWorkspaceIdentity 构造）。
        //   经统一解析工具还原真实 workspacePath 作 workingDirectory——CLI 本就跑在
        //   远端机器上，path 即本机路径；identity 原样保留进 workspace ref
        //   （workspaceKey = identity，sessions-index topic / 隔离语义不变）。
        // shared parser 统一兼容 WSL legacy 与显式 user identity；非远程格式继续按
        // 本地 workspacePath 处理。
        const created = await createSessionRecordForV4(
          context,
          {
            workspace: resolveWorkspaceRefFromId(workspaceId),
            // 一律 deferred（draft 不进 sqlite）；提升时机归原生 prompt-turn。
            persistence: "deferred",
            // T-755: the durable original->replacement lineage. Core persists this
            // as session.parent_id when the deferred draft is first persisted.
            ...(parentSessionId ? { parentSessionId } : {}),
            // MCP 是 runtime 创建期配置；v4 createSession 必须与 legacy
            // session/create 等价透传，否则创建的 session 永远不会启动这些工具。
            mcpServers,
            // Off-Peak 工具面 flag 同为 runtime 创建期配置，必须随 create 进入 record。
            ...(offPeakToolEnabled === true ? { offPeakToolEnabled: true } : {}),
            // 动态工作流灰度门同为 runtime 创建期配置：
            // v4 createSession 必须与 legacy session/create 等价透传，否则无界面创建的会话
            // 会绕过 Host 的灰度判定，只剩进程级缺省。
            ...(dynamicWorkflowEnabled === true ? { dynamicWorkflowEnabled: true } : {}),
          },
          { dedupeParentReplacement: recoveryReplacement === true },
        );
        return { sessionId: created.sessionId };
      },
    } satisfies Required<Pick<V4CommandCoreHost,
      "getRecord" | "closeSession" | "deleteSessionRecord" | "isSessionExecuting" | "createSessionRecord"
    >>,
    gateway: {
      sessionExists: (sessionId) => {
        const record = context.sessions.get(sessionId);
        return Boolean(record && !deletingSessionIds.has(sessionId) && !unavailableSessionRecords.has(record));
      },
      // Gateway 的单一 READY promise 负责并发与水位；binder 只恢复 runtime。
      resumePersistedSession: async (sessionId, resumeThoughtLevel, workspace) => {
        availableRecord(sessionId);
        if (isSessionMarkedDeleted(sessionId)) {
          // T-748: the operator deleted this session; absence is intentional.
          return { status: "notFound", recoveryOutcome: "INTENTIONALLY_DELETED" };
        }
        let persisted = await context.deps.sessionStore?.getSession(sessionId as SessionId);
        availableRecord(sessionId);
        if (!persisted && context.deps.sessionStore) {
          const recovered = await tryRecoverMissingPersistedSession({
            sessionStore: context.deps.sessionStore,
            sessionId: sessionId as SessionId,
            workspacePath: workspace?.workspacePath,
            logger: context.logger,
          });
          if (recovered.recovered && recovered.session) {
            persisted = recovered.session;
          } else {
            context.logger?.warn("ZCode Protocol v4 cold resume has no persisted session", {
              activeSessionCount: context.sessions.size,
              checkedDbPaths: recovered.checkedDbPaths,
              recoveryOutcome: recovered.outcome,
              event: "zcode_protocol.v4.resume_persisted_missing",
              module: "bootstrap.zcode_protocol",
              sessionId,
            });
            // T-748: only an exhausted, fully inspected recovery proves absence.
            // A temporary storage condition keeps the identity and retries.
            return { status: "notFound", recoveryOutcome: recovered.outcome };
          }
        }
        if (!persisted) {
          context.logger?.warn("ZCode Protocol v4 cold resume has no persisted session", {
            activeSessionCount: context.sessions.size,
            event: "zcode_protocol.v4.resume_persisted_missing",
            module: "bootstrap.zcode_protocol",
            sessionId,
          });
          // No store at all: ownership of the record cannot be established.
          return { status: "notFound", recoveryOutcome: "OWNERSHIP_UNRESOLVED" };
        }
        const activated = await activateSessionForResume(
          context,
          {
            sessionId,
            // session.path 可能是规范化后的执行 cwd，不能覆盖当前 attachment
            // 已知的 workspace 身份。旧 session 没有 attachment 上下文时仍走原有持久化回退。
            ...(workspace ? { workspace } : {}),
            ...(resumeThoughtLevel ? { thoughtLevel: resumeThoughtLevel } : {}),
          },
          { reusePersistedMessages: true },
        );
        // 冷恢复把 durable admitted 输入重放回队列后，没有任何 mutation 会再触发
        // auto-drain：恢复项会永远停在 queued。这里在恢复完成后主动过一次既有闸门。
        // 投影由订阅惰性 hydrate，恢复此刻可能还没有 queue head，因此短暂重试而不是
        // 假定一次就绪。这里只是一次重评，不授予任何权限——被 goal / authority 拒绝
        // 的项仍由 canonical admission 拒绝并留在队列里。
        const resumedRecord = context.sessions.get(sessionId);
        if (resumedRecord) {
          // The projection hydrates lazily on subscribe, so right after resume the
          // recovered queue head may still be invisible. Wait for it (bounded), then
          // run the existing gate exactly once: this is a re-evaluation, never new
          // authority, and a refused item stays queued through canonical admission.
          let remainingChecks = 20;
          const evaluate = async (): Promise<void> => {
            const decision = decideQueueDrainAfterResume({
              recordStillCurrent: context.sessions.get(sessionId) === resumedRecord,
              headVisible: (context.v4Gateway?.getQueueHead(sessionId) ?? null) !== null,
              remainingChecks,
            });
            if (decision === "giveUp") return;
            if (decision === "evaluate") {
              await autoDrainV4QueueIfReady(resumedRecord);
              return;
            }
            remainingChecks -= 1;
            setTimeout(() => {
              void evaluate().catch((error: unknown) => {
                context.logger?.warn("v4 auto-drain reevaluation after cold resume failed", {
                  error: error instanceof Error ? error.message : String(error),
                  sessionId,
                });
              });
            }, 250).unref?.();
          };
          void evaluate().catch((error: unknown) => {
            context.logger?.warn("v4 auto-drain reevaluation after cold resume failed", {
              error: error instanceof Error ? error.message : String(error),
              sessionId,
            });
          });
        }
        return {
          status: "resumed",
          persistedMessages: activated.persistedMessages,
        };
      },
    } satisfies Required<Pick<V4GatewayHost, "sessionExists" | "resumePersistedSession">>,
  };
}
