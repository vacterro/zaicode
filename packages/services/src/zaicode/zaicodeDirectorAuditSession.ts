import { createHash } from "node:crypto";
import { createSessionTraceId, DIRECTOR_AUDIT_SESSION_PREFIX, resolveWorkspaceKey } from "@zcode/shared";
import type { IZCodeAgentService, ZCodeAgentCreateSessionParams, ZCodeAgentWorkspaceTarget } from "../zcode-agent/zcodeAgent.js";
import { assertV4CommandAckOk, createHostCommandEnvelope } from "../zcode-agent/zcodeV4HostCommand.js";

/** The stable private audit conversation identity for one workspace. */
export function directorAuditSessionIdOf(params: ZCodeAgentWorkspaceTarget): string {
  const key = resolveWorkspaceKey(params);
  return DIRECTOR_AUDIT_SESSION_PREFIX + createHash("sha256").update(key).digest("hex");
}

/** Re-open by workspace identity even after a Host restart or a failed first dispatch. */
export async function openDirectorAuditSession(
  agent: Pick<IZCodeAgentService, "listSessions" | "resumeSession" | "createSession" | "setMode">,
  params: ZCodeAgentCreateSessionParams,
) {
  const key = resolveWorkspaceKey(params);
  const sessionId = DIRECTOR_AUDIT_SESSION_PREFIX + createHash("sha256").update(key).digest("hex");
  const target = { workspacePath: params.workspacePath, workspaceIdentity: params.workspaceIdentity, sessionId };
  const sessions = await agent.listSessions({ ...target, sessionIds: [sessionId], includeArchived: true });
  const existing = sessions.find((session) => session.sessionId === sessionId);
  if (!existing) {
    return agent.createSession({
      ...params, sessionId, sessionTraceId: createSessionTraceId(),
      titleGenerationEnabled: false,
      // v4 admission 在首发前统一持久化 session 主记录（deferred 边界），随后才写
      // session_input（session 外键）。这里历史上写 "immediate" 跳过了该边界：create
      // 返回成功但 session 行不存在，首条 wave prompt 稳定触发 FOREIGN KEY constraint
      // failed。审计波次全部经 zaicodeRunDispatch（deferPersistenceUntilFirstPrompt:
      // true）派发，镜像必须与普通 job 走同一条首发持久化边界。
      persistence: "deferred",
    });
  }
  if (existing.archivedAt) throw new Error("Director audit session is archived");
  const snapshot = await agent.resumeSession({ ...target, model: params.model, mcpServers: params.mcpServers });
  if (params.mode && snapshot.session.mode !== params.mode) {
    return agent.setMode({ ...target, mode: params.mode });
  }
  return snapshot;
}

/**
 * SAIHANDOFF-14 §6 (T-686): fresh model context per recursive review ROUND.
 *
 * The mirror conversation is deliberately durable (one private session per
 * workspace, §3), so without a fence every later round's inference would run on
 * the accumulated transcript of every earlier round. At each round boundary --
 * the dispatch of a round's first wave -- the Host cuts the SAME session's
 * active branch back to before its first prompt using the product's own
 * clearConversation command: user-facing session identity stays stable, durable
 * evidence lives in the campaign/report artifacts outside the conversation,
 * and the store keeps the cut history (RewindTriggered projection), so nothing
 * the audit pipeline proved is lost. A failed fence NEVER blocks the round:
 * the mission continues on the bounded/accumulated context and the refusal is
 * reported as the reason (§6: classify the limitation, never fake a reset).
 */
export async function clearDirectorAuditSessionContext(
  agent: Pick<IZCodeAgentService, "listSessions" | "resumeSession" | "sendConversationCommandV4">,
  params: ZCodeAgentWorkspaceTarget,
): Promise<{ cleared: boolean; reason: string }> {
  const sessionId = directorAuditSessionIdOf(params);
  const target = { workspacePath: params.workspacePath, workspaceIdentity: params.workspaceIdentity, sessionId };
  const sessions = await agent.listSessions({ ...target, sessionIds: [sessionId], includeArchived: true });
  const existing = sessions.find((session) => session.sessionId === sessionId);
  if (!existing) {
    return { cleared: false, reason: "no private audit session yet; a fresh round needs no fence" };
  }
  if (existing.archivedAt) {
    return { cleared: false, reason: "private audit session is archived; refusing to touch it" };
  }
  try {
    // A cold session has no live record; the v4 command surface needs one. An
    // already-live session rejoins in place, so an unconditional resume is the
    // cheapest correct preparation.
    await agent.resumeSession(target);
  } catch {
    // Resume refusal is not fatal: the clear command below still decides, and
    // a genuinely dead runtime is reported by its own reason.
  }
  try {
    const ack = await agent.sendConversationCommandV4({
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      envelope: createHostCommandEnvelope({ type: "clearConversation", payload: {}, sessionId }),
    });
    assertV4CommandAckOk("clearConversation", ack, `session=${sessionId}`);
    return { cleared: true, reason: "mirror conversation cut back to the round boundary" };
  } catch (error) {
    return {
      cleared: false,
      reason: `clearConversation refused for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
