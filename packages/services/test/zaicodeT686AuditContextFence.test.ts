import assert from "node:assert/strict";
import test from "node:test";
import type { CommandEnvelope } from "@zcode/shared";
import {
  clearDirectorAuditSessionContext,
  directorAuditSessionIdOf,
  openDirectorAuditSession,
} from "../src/zaicode/zaicodeDirectorAuditSession.js";
import type {
  ZCodeAgentListSessionsParams,
  ZCodeSessionInfo,
  ZCodeSessionStateSnapshot,
} from "../src/zcode-agent/zcodeAgent.js";

interface FenceAgent {
  existing: ZCodeSessionInfo[];
  archived: boolean;
  ackError?: Error;
  resumeError?: Error;
  envelopes: CommandEnvelope[];
  resumes: number;
  createdWith: string | null;
  listSessions(params: ZCodeAgentListSessionsParams): Promise<ZCodeSessionInfo[]>;
  resumeSession(params: Record<string, unknown>): Promise<ZCodeSessionStateSnapshot>;
  sendConversationCommandV4(params: { envelope: CommandEnvelope }): Promise<{ status: string }>;
  createSession(params: Record<string, unknown>): Promise<ZCodeSessionStateSnapshot>;
  setMode(params: Record<string, unknown>): Promise<ZCodeSessionStateSnapshot>;
}

function snapshot(sessionId: string): ZCodeSessionStateSnapshot {
  return { session: { sessionId } } as never;
}

function makeAgent(): FenceAgent {
  const agent: FenceAgent = {
    existing: [],
    archived: false,
    envelopes: [],
    resumes: 0,
    createdWith: null,
    async listSessions(params) {
      return agent.existing.filter((session) => params.sessionIds?.includes(session.sessionId));
    },
    async resumeSession() {
      agent.resumes += 1;
      if (agent.resumeError) throw agent.resumeError;
      return snapshot(agent.existing[0]?.sessionId ?? "");
    },
    async sendConversationCommandV4(params) {
      agent.envelopes.push(params.envelope);
      if (agent.ackError) throw agent.ackError;
      return { status: "accepted" };
    },
    async createSession(params) {
      agent.createdWith = (params.sessionId as string) ?? null;
      return snapshot(agent.createdWith ?? "created");
    },
    async setMode() { return snapshot("mode"); },
  };
  return agent;
}

function sessionInfo(sessionId: string, archivedAt: string | null): ZCodeSessionInfo {
  return { sessionId, title: "mirror", archivedAt } as never;
}

const MIRROR_ID = directorAuditSessionIdOf({ workspacePath: "/repo" });

test("C1. SAIHANDOFF-14 §6: no persisted mirror session yet means the first round needs no fence", async () => {
  const agent = makeAgent();
  const fence = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(fence.cleared, false);
  assert.match(fence.reason, /no private audit session/);
  assert.equal(agent.envelopes.length, 0);
});

test("C2. SAIHANDOFF-14 §6: a persisted mirror session is resumed and fenced with one clearConversation command", async () => {
  const agent = makeAgent();
  agent.existing = [sessionInfo(MIRROR_ID, null)];
  const fence = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(fence.cleared, true);
  assert.equal(agent.resumes, 1, "a cold mirror is made live before the v4 command");
  assert.equal(agent.envelopes.length, 1, "exactly one fence command");
  assert.equal(agent.envelopes[0]!.type, "clearConversation");
  assert.equal(agent.envelopes[0]!.sessionId, MIRROR_ID);
  assert.deepEqual(agent.envelopes[0]!.payload, {});
});

test("C3. SAIHANDOFF-14 §6: an archived mirror session is never fenced", async () => {
  const agent = makeAgent();
  agent.existing = [sessionInfo(MIRROR_ID, "2026-12-03T07:00:00.000Z")];
  const fence = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(fence.cleared, false);
  assert.match(fence.reason, /archived/);
  assert.equal(agent.envelopes.length, 0);
});

test("C4. SAIHANDOFF-14 §6: a refused fence never throws and reports the reason", async () => {
  const agent = makeAgent();
  agent.existing = [sessionInfo(MIRROR_ID, null)];
  agent.ackError = new Error("v4 command clearConversation failed (fault.command.executionFailed)");
  const fence = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(fence.cleared, false);
  assert.match(fence.reason, /clearConversation refused/);
  assert.match(fence.reason, /fault\.command\.executionFailed/);
});

test("C5. SAIHANDOFF-14 §6: the fence identity equals openDirectorAuditSession's pinned identity", async () => {
  const agent = makeAgent();
  await openDirectorAuditSession(agent, { workspacePath: "/repo" } as never);
  assert.equal(agent.createdWith, MIRROR_ID);
  // The same workspace identity resolves to the same mirror conversation, so the
  // fence can never target a different session than the one the waves run in.
  const fence = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(fence.cleared, false, "the freshly created mirror has nothing to fence yet");
  agent.existing = [sessionInfo(MIRROR_ID, null)];
  const cut = await clearDirectorAuditSessionContext(agent, { workspacePath: "/repo" });
  assert.equal(cut.cleared, true);
  assert.equal(agent.envelopes[0]!.sessionId, agent.createdWith);
});
