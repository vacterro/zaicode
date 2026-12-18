import type { IZCodeAgentService, IZCodeTaskService } from "@zcode/services";
import { isZaicodeJobTerminal, resolveWorkspaceKey } from "@zcode/shared";
import type { CommandAck, CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { ensureAgentV4ConnectionHandshake } from "@/v4/agentV4ConnectionHandshake.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { zaicodeProjectContinueHandle, type ZaicodeContinueCommand, type ZaicodeProjectContinueHandle, type ZaicodeContinueOptions } from "./zaicodeContinue.js";
import { readZaicodeLocalServices } from "./home/zaicodeHomeFeed.js";

/**
 * T-558: the Host's admission coalesced this automatic goal onto the operation
 * that is already pending or already running. That IS the outcome the producer
 * asked for -- one pending decision, not a second queue row -- so it must not be
 * reported as a failed send (a failure makes the owner retry at the next turn
 * end and produce the very duplicate admission just refused).
 */
export const ZAICODE_GOAL_COALESCED_ACK_REASONS: ReadonlySet<string> = new Set([
  "goal.automaticCoalesced",
  "goal.automaticAlreadyOwned",
]);

/** An automatic session recovery must yield to the queue's durable job owner. */
export async function canRecoverZaicodeSession(target: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): Promise<boolean> {
  const service = readZaicodeLocalServices()?.zaicodeJobService;
  if (!service) return true;
  try {
    // The existing bounded view always includes nonterminal jobs, regardless of age.
    const { jobs } = await service.list({ workspaceKey: resolveWorkspaceKey(target), limit: 1 });
    return !jobs.some((job) => job.sessionId === target.sessionId && !isZaicodeJobTerminal(job.status));
  } catch {
    return false;
  }
}

/**
 * How a project row reaches its own host to continue a session it does not
 * show (SRC-043). Same path as the off-peak "resume" dispatch: resumeTask
 * hydrates a cold session, then one v4 command goes in -- `sendGoalCommand`
 * for a goal (a real goal, not "/goal ..." as prose), `sendText` otherwise.
 * An existing held queue is kept and the input sent after it, like the
 * composer's "keep queue and send".
 */
export function createZaicodeContinueHandle(target: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskService: Pick<IZCodeTaskService, "resumeTask" | "createTask" | "setTaskUnread">;
  agentService: Pick<IZCodeAgentService, "sendConversationCommandV4" | "helloConversationV4" | "initializeConversationV4">;
}): ZaicodeProjectContinueHandle {
  const scope = {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };

  /**
   * T-487 (SAIHANDOFF section 9): a session id from another workspace must not
   * cross the boundary. `resumeTask` hydrates the session the id names and hands
   * back ITS own target; if that target is a different workspace than the one
   * this handle was built for, the send fails closed instead of dispatching a
   * continuation into a project the caller never bound.
   */
  const assertResumedInScope = (meta: { workspacePath?: string | null; workspaceIdentity?: string | null }): void => {
    const expectedIdentity = target.workspaceIdentity?.trim() ?? "";
    const actualIdentity = (meta.workspaceIdentity ?? "").trim();
    const actualPath = (meta.workspacePath ?? "").trim();
    if (actualPath && normalizeZaicodeWorkspacePath(actualPath) !== normalizeZaicodeWorkspacePath(target.workspacePath)) {
      throw new Error("continuation.workspaceMismatch");
    }
    // An identity is authoritative when either side declares one; an identity-aware
    // scope never silently accepts an identity-less session (paths alone can be reused).
    if ((expectedIdentity || actualIdentity) && actualIdentity !== expectedIdentity) {
      throw new Error("continuation.workspaceIdentityMismatch");
    }
  };

  const resumeInScope = async (sessionId: string): Promise<void> => {
    const meta = await target.taskService.resumeTask({ ...scope, taskId: sessionId });
    assertResumedInScope(meta ?? {});
  };

  const sendCommand = async (sessionId: string, command: ZaicodeContinueCommand, options?: ZaicodeContinueOptions): Promise<void> => {
    // A recovery that only needs another model must not widen what the session may do on its own.
    const scheduledMode = options?.keepSessionMode ? {} : { mode: "yolo" as const, planEnabled: false };
    const selection = options?.modelSelection ? { modelSelection: options.modelSelection, ...scheduledMode } : {};
    const tools = {
      ...(options?.toolAllowlist ? { toolAllowlist: [...options.toolAllowlist] } : {}),
      ...(options?.toolDisallowlist ? { toolDisallowlist: [...options.toolDisallowlist] } : {}),
    };
    const envelope: CommandEnvelope =
      command.kind === "goal"
        ? createCommandEnvelope({
            type: "sendGoalCommand",
            sessionId,
            payload: {
              text: command.objective,
              displayText: `/goal ${command.objective}`,
              heldQueueDisposition: "keepQueueAndSend",
              ...(options?.idleOnly ? { idleOnly: true } : {}),
              ...selection,
              // T-283: a declared provenance rides the unchanged transport envelope.
              ...(options?.inputProvenance ? { inputProvenance: options.inputProvenance } : {}),
            },
          })
        : createCommandEnvelope({
            type: "sendText",
            sessionId,
            payload: {
              text: command.text,
              heldQueueDisposition: "keepQueueAndSend",
              ...(options?.idleOnly ? { idleOnly: true } : {}),
              ...selection,
              ...tools,
              // T-283: a declared provenance rides the unchanged transport envelope.
              ...(options?.inputProvenance ? { inputProvenance: options.inputProvenance } : {}),
            },
          });
    if (options?.commandId) envelope.commandId = options.commandId;
    pendingCommandRegistry.record(envelope);
    await ensureAgentV4ConnectionHandshake(target.agentService);
    if (options?.canDispatch && !options.canDispatch()) {
      pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
      throw new Error("Scheduled dispatch was cancelled");
    }
    let ack: CommandAck;
    try {
      ack = await target.agentService.sendConversationCommandV4({
        ...scope,
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        envelope,
      });
    } catch (error) {
      pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
      throw error;
    }
    pendingCommandRegistry.applyAck(envelope, ack);
    if (ack.status !== "accepted" && ack.status !== "duplicate") {
      // T-558: admission coalesced this operation onto the one already owned.
      if (ack.status === "noop" && ZAICODE_GOAL_COALESCED_ACK_REASONS.has(ack.reasonCode ?? "")) {
        return;
      }
      throw new Error(ack.reasonCode ?? `host answered ${ack.status}`);
    }
  };

  /** A control command (stop, clear): "noop" is fine, the session was already in that state. */
  const sendControl = async (envelope: CommandEnvelope, guarded = false): Promise<void> => {
    pendingCommandRegistry.record(envelope);
    await ensureAgentV4ConnectionHandshake(target.agentService);
    let ack: CommandAck;
    try {
      ack = await target.agentService.sendConversationCommandV4({
        ...scope,
        ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        envelope,
      });
    } catch (error) {
      pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
      throw error;
    }
    pendingCommandRegistry.applyAck(envelope, ack);
    // 带执行代号的 stop 若被主机拒为 noop，不能当作停机成功再启动回退。
    if (ack.status !== "accepted" && ack.status !== "duplicate" && (guarded || ack.status !== "noop")) {
      throw new Error(ack.reasonCode ?? `host answered ${ack.status}`);
    }
  };

  /**
   * T-493: `setAutoDrain` is a CAS command. The pane sends it with the projection's
   * own revision, but this host has no pane and no snapshot, so it starts at 0 and
   * converges on the host's `revisionAtDecision` — the same stale-retry the pane's
   * config CAS uses. Without this the envelope factory throws inside the renderer,
   * the command never leaves the window, and a hidden session's queue is never
   * promoted (the episode dies as "rejected").
   */
  const sendSetAutoDrain = async (sessionId: string): Promise<void> => {
    let baseRevision = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const envelope = createCommandEnvelope({
        type: "setAutoDrain",
        sessionId,
        payload: { autoDrain: true },
        baseRevision,
      });
      pendingCommandRegistry.record(envelope);
      await ensureAgentV4ConnectionHandshake(target.agentService);
      let ack: CommandAck;
      try {
        ack = await target.agentService.sendConversationCommandV4({
          ...scope,
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
          envelope,
        });
      } catch (error) {
        pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
        throw error;
      }
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status === "stale") {
        baseRevision = ack.revisionAtDecision;
        continue;
      }
      if (ack.status !== "accepted" && ack.status !== "duplicate" && ack.status !== "noop") {
        throw new Error(ack.reasonCode ?? `host answered ${ack.status}`);
      }
      return;
    }
    throw new Error("setAutoDrain stayed stale after 3 attempts");
  };

  return {
    send: async (sessionId, command, options) => {
      // A session nobody has open is cold in the agent: hydrate it first (idempotent when warm),
      // and prove it belongs to THIS workspace before any continuation goes out.
      await resumeInScope(sessionId);
      await sendCommand(sessionId, command, options);
    },
    stop: (sessionId, expectedForegroundExecutionId) => sendControl(createCommandEnvelope({ type: "stop", sessionId, payload: expectedForegroundExecutionId ? { expectedForegroundExecutionId } : {} }), Boolean(expectedForegroundExecutionId)),
    clear: async (sessionId) => {
      // Same as the composer's CLEAR in place, for a session no pane shows: hydrate, then clearConversation.
      await resumeInScope(sessionId);
      await sendControl(createCommandEnvelope({ type: "clearConversation", sessionId, payload: {} }));
    },
    markUnread: (sessionId) =>
      target.taskService
        .setTaskUnread({ ...scope, taskId: sessionId, unread: true })
        .then(() => undefined),
    start: async (command, options) => {
      const task = await target.taskService.createTask({
        ...scope,
        // Headless create + first input, like the queue executor: the first command persists it.
        deferPersistenceUntilFirstPrompt: true,
      });
      options?.onCreated?.(task.taskId);
      await sendCommand(task.taskId, command, options);
      return task.taskId;
    },
    resumeQueue: async (sessionId: string) => {
      await resumeInScope(sessionId);
      await sendSetAutoDrain(sessionId);
    },
  };
}

/** Windows paths are case-insensitive and separator-agnostic; compare them that way. */
function normalizeZaicodeWorkspacePath(path: string): string {
  return path.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * The handle for a project from anywhere (SRC-046): its sidebar row's own when
 * the row is mounted; for a local project otherwise one built on the local host
 * services, so the SCHEDULER and the crash auto-continue also work in the Group
 * view or with folded slots. A remote project needs its row (its own host).
 */
export function zaicodeContinueHandleFor(target: { key: string; path: string; identity?: string }): ZaicodeProjectContinueHandle | null {
  const registered = zaicodeProjectContinueHandle(target.key);
  if (registered) return registered;
  if (target.identity?.trim()) return null;
  const services = readZaicodeLocalServices();
  if (!services) return null;
  return createZaicodeContinueHandle({
    workspacePath: target.path,
    taskService: services.zcodeTaskService,
    agentService: services.zcodeAgentService,
  });
}
