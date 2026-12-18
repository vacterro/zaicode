import { create } from "zustand";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";

/** The session briefs the sidebar publishes: what every continue rule reads. */

export function briefEqual(a: ZaicodeSessionBrief, b: ZaicodeSessionBrief): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.title === b.title &&
    a.projectKey === b.projectKey &&
    a.running === b.running &&
    a.foregroundExecutionId === b.foregroundExecutionId &&
    a.foregroundStartedAt === b.foregroundStartedAt &&
    a.waiting === b.waiting &&
    a.failed === b.failed &&
    a.observedCompletion === b.observedCompletion &&
    a.interrupted === b.interrupted &&
    a.manuallyStopped === b.manuallyStopped &&
    a.interruptionUnconfirmed === b.interruptionUnconfirmed &&
    a.crashCut === b.crashCut &&
    a.updatedAt === b.updatedAt &&
    a.model === b.model &&
    a.unreadAt === b.unreadAt &&
    a.goalTargetId === b.goalTargetId &&
    a.goalStatus === b.goalStatus &&
    a.goalObjective === b.goalObjective &&
    JSON.stringify(a.queue ?? null) === JSON.stringify(b.queue ?? null) &&
    JSON.stringify(a.failure ?? null) === JSON.stringify(b.failure ?? null)
  );
}

export function areZaicodeSessionBriefsEqual(
  prev: readonly ZaicodeSessionBrief[],
  next: readonly ZaicodeSessionBrief[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!briefEqual(prev[i]!, next[i]!)) return false;
  }
  return true;
}

function briefSignature(brief: ZaicodeSessionBrief): string {
  return [
    brief.sessionId,
    brief.title,
    brief.projectKey,
    brief.running ? 1 : 0,
    brief.foregroundExecutionId ?? "",
    brief.foregroundStartedAt ?? "",
    brief.waiting ? 1 : 0,
    brief.failed ? 1 : 0,
    brief.observedCompletion ? 1 : 0,
    brief.interrupted ? 1 : 0,
    brief.manuallyStopped ? 1 : 0,
    brief.interruptionUnconfirmed ? 1 : 0,
    brief.crashCut ? 1 : 0,
    brief.updatedAt,
    brief.model ?? "",
    brief.unreadAt ?? "",
    brief.goalTargetId ?? "",
    brief.goalStatus ?? "",
    brief.goalObjective ?? "",
    brief.queue ? JSON.stringify(brief.queue) : "",
    brief.failure ? JSON.stringify(brief.failure) : "",
  ].join("\u0001");
}

interface ZaicodeSessionBriefState {
  sessions: ZaicodeSessionBrief[];
  signature: string;
  publish: (sessions: ZaicodeSessionBrief[]) => void;
}

/** Published by the sidebar on every task-list change; unchanged facts keep their identity. */
export const useZaicodeSessionBriefs = create<ZaicodeSessionBriefState>((set, get) => ({
  sessions: [],
  signature: "",
  publish: (sessions) => {
    const current = get().sessions;
    if (areZaicodeSessionBriefsEqual(current, sessions)) return;
    const signature = sessions.length <= 100 ? sessions.map(briefSignature).join("\u0002") : `count:${sessions.length}:${sessions[0]?.sessionId ?? ""}`;
    set({ sessions, signature });
  },
}));
