/* oxlint-disable eslint(max-lines) -- saipen state, pending commands and fresh session coordinator */
import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { resolveWorkspaceKey, type ZaicodeSaipen0Read } from "@zcode/shared";
import { zaicodeMainKeyForm } from "./zaicodeMainSession.js";
import { useZaicodeSaipenOn } from "./zaicodeSaipenSwitch.js";
import {
  zaicodeSaipenSnapshotFromV1,
  zaicodeSaipenUnreadable,
  type ZaicodeSaipenSnapshot,
} from "./zaicodeSaipenModel.js";

export { type ZaicodeSaipenSnapshot } from "./zaicodeSaipenModel.js";

/** The desktop host caches `saipen json` by the store's file stamps, so a 3 s ask is cheap. */
const POLL_MS = 3000;
/**
 * Projects without a SAIPEN store are re-checked rarely (someone may run
 * `saipen init`). SRC-610:R009: every sidebar row subscribes, so a workspace
 * list full of plain projects must not pay a read each 3 s.
 */
export const ZAICODE_SAIPEN_MISSING_POLL_MS = 60_000;
/** A store SAIPEN could not read is retried sooner: it may be transient. */
const READ_ERROR_POLL_MS = 15000;

interface Saipen0Bridge {
  getZaicodeSaipen0?(projectPath: string): Promise<ZaicodeSaipen0Read | null>;
}

function saipen0Bridge(): Saipen0Bridge | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { zcode?: Saipen0Bridge }).zcode;
}

type Listener = (snapshot: ZaicodeSaipenSnapshot | null) => void;

/**
 * One poller per project, shared by every consumer (composer strip, SAIPEN
 * pane, sidebar row). It asks the desktop host for `saipen json`; the host
 * answers from its cache until a file in the store changes. Paused while the
 * window is hidden. Without the desktop bridge (a remote workspace) the
 * project reads as plain.
 */
class SaipenPoller {
  private readonly listeners = new Set<Listener>();
  private snapshot: ZaicodeSaipenSnapshot | null = null;
  private lastReadAt = -1;
  private timer: number | null = null;
  private running = false;

  constructor(private readonly projectPath: string) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    if (this.listeners.size === 1) void this.tick();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.timer !== null) {
        window.clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  get idle(): boolean {
    return this.listeners.size === 0;
  }

  private schedule(delay: number) {
    if (this.listeners.size === 0) return;
    this.timer = window.setTimeout(() => void this.tick(), delay);
  }

  private emit(snapshot: ZaicodeSaipenSnapshot | null) {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener(snapshot);
  }

  private async tick() {
    this.timer = null;
    if (this.running || this.listeners.size === 0) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      this.schedule(POLL_MS);
      return;
    }
    const bridge = saipen0Bridge();
    if (!bridge?.getZaicodeSaipen0) {
      if (this.snapshot !== null) this.emit(null);
      return;
    }
    this.running = true;
    let delay = POLL_MS;
    try {
      const read = await bridge.getZaicodeSaipen0(this.projectPath);
      if (read?.snapshot) {
        // The host answers from its cache: the same readAt is the same answer.
        if (read.readAt !== this.lastReadAt || !this.snapshot?.v1) {
          this.lastReadAt = read.readAt;
          this.emit(zaicodeSaipenSnapshotFromV1(read.snapshot, read.readAt));
        }
      } else if (read?.reason) {
        this.lastReadAt = -1;
        delay = READ_ERROR_POLL_MS;
        this.emit(zaicodeSaipenUnreadable(read.reason));
      } else {
        this.lastReadAt = -1;
        if (this.snapshot !== null) this.emit(null);
        delay = ZAICODE_SAIPEN_MISSING_POLL_MS;
      }
    } catch (error) {
      this.lastReadAt = -1;
      delay = READ_ERROR_POLL_MS;
      this.emit(zaicodeSaipenUnreadable(error instanceof Error ? error.message : String(error ?? "")));
    } finally {
      this.running = false;
      this.schedule(delay);
    }
  }

  /** Ask again now: after a style change, and the RETRY of an unreadable store. */
  recheck(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.lastReadAt = -1;
    void this.tick();
  }
}

/** Cache key for the shared per-project poller (T-289: identity-scoped). */
export function zaicodeSaipenPollerKey(workspacePath: string, workspaceIdentity?: string): string {
  return resolveWorkspaceKey({ workspacePath, workspaceIdentity });
}

const pollers = new Map<string, SaipenPoller>();

function acquirePoller(workspacePath: string, workspaceIdentity?: string): SaipenPoller {
  const key = zaicodeSaipenPollerKey(workspacePath, workspaceIdentity);
  let poller = pollers.get(key);
  if (!poller) {
    poller = new SaipenPoller(workspacePath.replace(/[\\/]+$/, ""));
    pollers.set(key, poller);
  }
  return poller;
}

/**
 * The project's SAIPEN state as the store says, whatever the switch says:
 * null when it has no store. `enabled` false asks nothing and answers null.
 */
export function useZaicodeSaipenStore(
  workspacePath: string,
  workspaceIdentity?: string,
  enabled = true,
): ZaicodeSaipenSnapshot | null {
  const [snapshot, setSnapshot] = useState<ZaicodeSaipenSnapshot | null>(null);

  useEffect(() => {
    if (!workspacePath || !enabled) {
      setSnapshot(null);
      return;
    }
    const poller = acquirePoller(workspacePath, workspaceIdentity);
    const unsubscribe = poller.subscribe(setSnapshot);
    return () => {
      unsubscribe();
      if (poller.idle) {
        for (const [key, value] of pollers) if (value === poller) pollers.delete(key);
      }
    };
  }, [enabled, workspacePath, workspaceIdentity]);

  return enabled ? snapshot : null;
}

/**
 * The project's SAIPEN state, or null when it has none. T-815: switched off
 * for the project (or for `sessionId`) reads as "none" too, so every consumer
 * falls back to its plain behaviour and nothing asks SAIPEN.
 */
export function useZaicodeSaipen(
  workspacePath: string,
  workspaceIdentity?: string,
  sessionId?: string | null,
): ZaicodeSaipenSnapshot | null {
  const on = useZaicodeSaipenOn(workspacePath, workspaceIdentity, sessionId);
  return useZaicodeSaipenStore(workspacePath, workspaceIdentity, on);
}

/** Ask the shared poller for a fresh read now (style change, RETRY). */
export function useZaicodeSaipenRefresh(workspacePath: string, workspaceIdentity?: string): () => void {
  return useCallback(() => {
    if (!workspacePath) return;
    acquirePoller(workspacePath, workspaceIdentity).recheck();
  }, [workspacePath, workspaceIdentity]);
}

/**
 * One-shot command queued for a workspace's next composer (the project row
 * START button: open a fresh chat, then send `cc`). The SAIPEN strip in that
 * composer consumes it once the composer can submit.
 */
export interface ZaicodePendingTarget {
  workspaceIdentity?: string;
  /** null means a fresh draft, never an arbitrary existing session. */
  sessionId?: string | null;
}

export interface ZaicodePendingCommandItem {
  command: string;
}

interface ZaicodePendingCommandState {
  byWorkspace: Record<string, ZaicodePendingCommandItem[]>;
  queue: (
    workspacePath: string,
    command: string,
    target?: ZaicodePendingTarget,
  ) => void;
  take: (
    workspacePath: string,
    target?: ZaicodePendingTarget,
  ) => ZaicodePendingCommandItem | null;
  peek: (
    workspacePath: string,
    target?: ZaicodePendingTarget,
  ) => ZaicodePendingCommandItem | null;
  restore: (
    workspacePath: string,
    item: ZaicodePendingCommandItem,
    target?: ZaicodePendingTarget,
  ) => void;
}

function workspaceCommandKey(workspacePath: string, target?: ZaicodePendingTarget): string {
  return JSON.stringify([
    zaicodeMainKeyForm(target?.workspaceIdentity?.trim() || workspacePath),
    target?.sessionId ?? null,
  ]);
}

export const useZaicodePendingCommand = create<ZaicodePendingCommandState>((set, get) => ({
  byWorkspace: {},
  queue: (workspacePath, command, target) =>
    set((state) => ({
      byWorkspace: {
        ...state.byWorkspace,
        [workspaceCommandKey(workspacePath, target)]: [
          ...(state.byWorkspace[workspaceCommandKey(workspacePath, target)] ?? []),
          { command },
        ],
      },
    })),
  take: (workspacePath, target) => {
    const key = workspaceCommandKey(workspacePath, target);
    const [first, ...rest] = get().byWorkspace[key] ?? [];
    if (!first) return null;
    const next = { ...get().byWorkspace };
    if (rest.length > 0) next[key] = rest;
    else delete next[key];
    set({ byWorkspace: next });
    return first;
  },
  peek: (workspacePath, target) => get().byWorkspace[workspaceCommandKey(workspacePath, target)]?.[0] ?? null,
  restore: (workspacePath, item, target) => {
    const key = workspaceCommandKey(workspacePath, target);
    set((state) => ({
      byWorkspace: {
        ...state.byWorkspace,
        [key]: [item, ...(state.byWorkspace[key] ?? [])],
      },
    }));
  },
}));

/**
 * Hands the next queued command for this composer to `send`, once. A refusal
 * (`false`, a rejected promise or a throw) puts it back at the head, so the
 * command is never lost and never sent twice by one attempt.
 */
export function deliverZaicodePendingCommand(
  workspacePath: string,
  target: ZaicodePendingTarget,
  send: (command: string) => boolean | void | Promise<boolean | void>,
): string | null {
  const taken = useZaicodePendingCommand.getState().take(workspacePath, target);
  if (!taken) return null;
  const restore = () => useZaicodePendingCommand.getState().restore(workspacePath, taken, target);
  try {
    const result = send(taken.command);
    if (result instanceof Promise) {
      void result.then((ok) => {
        if (ok === false) restore();
      }, restore);
    } else if (result === false) {
      restore();
    }
  } catch {
    restore();
  }
  return taken.command;
}

export function hasZaicodePendingCommand(
  state: ZaicodePendingCommandState,
  workspacePath: string,
  target?: ZaicodePendingTarget,
): boolean {
  return Boolean(state.byWorkspace[workspaceCommandKey(workspacePath, target)]?.length);
}

/**
 * Request for a brand-new session in a project (CLEAR in "open a new session"
 * mode, the sidebar project START). The shell layout owns draft creation, so
 * the request is published here and consumed there once; an optional command
 * is queued for the fresh composer to send. The composer's own CONTINUE does
 * NOT come through here: it sends in the session that has focus (T-318).
 */
export interface ZaicodeFreshSessionRequest {
  id: number;
  workspacePath: string;
  workspaceIdentity?: string;
  command: string | null;
  originSessionId?: string | null;
}

export interface ZaicodeSessionCreationAck {
  sessionId: string;
  requestId?: number;
  workspacePath?: string;
  workspaceIdentity?: string;
}

interface ZaicodeFreshSessionState {
  request: ZaicodeFreshSessionRequest | null;
  queue: ZaicodeFreshSessionRequest[];
  currentId: number | null;
  open: (
    workspacePath: string,
    workspaceIdentity: string | undefined,
    command: string | null,
    originSessionId?: string | null,
  ) => void;
  consume: (id: number) => void;
  confirmSession: (ack: string | ZaicodeSessionCreationAck) => boolean;
  advance: (timedOut?: boolean) => void;
  reset: () => void;
}

/** A draft the shell never confirmed frees the queue after this long. */
const FRESH_SESSION_SAFETY_MS = 10_000;

export const useZaicodeFreshSession = create<ZaicodeFreshSessionState>((set, get) => {
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  const confirmedSessionIds = new Set<string>();

  const clearSafetyTimer = () => {
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
  };

  const armSafetyTimer = (id: number) => {
    clearSafetyTimer();
    safetyTimer = setTimeout(() => {
      if (get().currentId === id) advanceNext(true);
    }, FRESH_SESSION_SAFETY_MS);
  };

  const advanceNext = (timedOut = false) => {
    clearSafetyTimer();
    const state = get();
    if (timedOut && state.currentId !== null) {
      // The draft never came: its queued command must not land in a later composer.
      const timedOutReq = state.queue.find((r) => r.id === state.currentId);
      if (timedOutReq?.command) {
        useZaicodePendingCommand.getState().take(timedOutReq.workspacePath, { workspaceIdentity: timedOutReq.workspaceIdentity });
      }
    }
    const remaining = state.queue.filter((r) => r.id !== state.currentId);
    const nextReq = remaining[0] ?? null;
    set({ queue: remaining, currentId: nextReq ? nextReq.id : null, request: nextReq });
    if (nextReq) armSafetyTimer(nextReq.id);
  };

  return {
    request: null,
    queue: [],
    currentId: null,
    open: (workspacePath, workspaceIdentity, command, originSessionId) => {
      const state = get();
      const lastId =
        state.queue.length > 0
          ? (state.queue.at(-1)?.id ?? 0)
          : (state.currentId ?? state.request?.id ?? 0);
      const nextId = lastId + 1;
      const newReq: ZaicodeFreshSessionRequest = {
        id: nextId,
        workspacePath,
        workspaceIdentity,
        command,
        originSessionId: originSessionId ?? null,
      };
      if (command) {
        useZaicodePendingCommand.getState().queue(workspacePath, command, { workspaceIdentity });
      }
      const nextQueue = [...state.queue, newReq];
      if (state.currentId === null && state.request === null) {
        set({ queue: nextQueue, currentId: nextId, request: newReq });
        armSafetyTimer(nextId);
      } else {
        set({ queue: nextQueue });
      }
    },
    consume: (id) => {
      if (get().request?.id === id) set({ request: null });
    },
    confirmSession: (ack) => {
      const state = get();
      if (!state.currentId) return false;
      const currentReq = state.queue.find((r) => r.id === state.currentId);
      if (!currentReq) return false;
      const sessionId = typeof ack === "string" ? ack : ack.sessionId;
      if (!sessionId) return false;
      // The session the request was opened from cannot confirm its successor.
      if (currentReq.originSessionId && currentReq.originSessionId === sessionId) return false;
      if (typeof ack !== "string") {
        // A delayed ACK must not confirm the next request, nor one of another project.
        if (ack.requestId !== undefined && ack.requestId !== currentReq.id) return false;
        if (ack.workspaceIdentity && currentReq.workspaceIdentity && ack.workspaceIdentity !== currentReq.workspaceIdentity) {
          return false;
        }
        if (ack.workspacePath && currentReq.workspacePath) {
          const keyA = zaicodeMainKeyForm(currentReq.workspaceIdentity?.trim() || currentReq.workspacePath);
          const keyB = zaicodeMainKeyForm(ack.workspaceIdentity?.trim() || ack.workspacePath);
          if (keyA !== keyB) return false;
        }
      }
      if (confirmedSessionIds.has(sessionId)) return false;
      confirmedSessionIds.add(sessionId);
      advanceNext(false);
      return true;
    },
    advance: (timedOut = true) => {
      advanceNext(timedOut);
    },
    reset: () => {
      clearSafetyTimer();
      confirmedSessionIds.clear();
      set({ request: null, queue: [], currentId: null });
    },
  };
});

/**
 * CLEAR in place: the composer strip asks the session pane that shows
 * `sessionId` to empty it (v4 `clearConversation`). The pane owns the command
 * channel, so the operation lives in `zaicodeClearSession` -- one operationId
 * per click, session-scoped, claimed once, settled only by the Host-confirmed
 * projection.
 */
export {
  CLEAR_CLAIM_DEADLINE_MS,
  CLEAR_VERIFY_DEADLINE_MS,
  expireClearOperations,
  isZaicodeClearInFlight,
  isZaicodeClearProjectionVerified,
  useZaicodeClearSession,
  zaicodeClearFailureCopy,
  type ZaicodeClearFailureReason,
  type ZaicodeClearOperation,
  type ZaicodeClearPhase,
} from "./zaicodeClearSession.js";

/**
 * The follow-up of a CLEAR-then-run (T-318), armed by the session pane once the
 * clear is acknowledged and consumed by the composer that owns `sessionId`:
 * only the composer knows how a command is normally submitted here (plan mode,
 * attachments, the Auto-Goal suffix, queue disposition), so the pane never
 * sends it itself.
 */
export interface ZaicodeAfterClearRequest {
  sessionId: string;
  command: string;
}

interface ZaicodeAfterClearState {
  request: ZaicodeAfterClearRequest | null;
  arm: (sessionId: string, command: string) => void;
  take: (sessionId: string) => string | null;
}

export const useZaicodeAfterClear = create<ZaicodeAfterClearState>((set, get) => ({
  request: null,
  arm: (sessionId, command) => set({ request: { sessionId, command } }),
  take: (sessionId) => {
    const current = get().request;
    if (!current || current.sessionId !== sessionId) return null;
    set({ request: null });
    return current.command;
  },
}));

/** What Continue sends: SAIPEN's plain resume of the open goal. */
export const ZAICODE_SAIPEN_CONTINUE_COMMAND = "cc";

/**
 * Request to open an existing session (the composer's "→ MAIN" jump, the
 * project row ◆ button). Like the fresh-session request, the shell layout
 * owns navigation and consumes it once.
 */
export interface ZaicodeOpenSessionRequest {
  id: number;
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

interface ZaicodeOpenSessionState {
  request: ZaicodeOpenSessionRequest | null;
  open: (workspacePath: string, workspaceIdentity: string | undefined, sessionId: string) => void;
  consume: (id: number) => void;
}

export const useZaicodeOpenSession = create<ZaicodeOpenSessionState>((set, get) => ({
  request: null,
  open: (workspacePath, workspaceIdentity, sessionId) =>
    set({
      request: { id: (get().request?.id ?? 0) + 1, workspacePath, workspaceIdentity, sessionId },
    }),
  consume: (id) => {
    if (get().request?.id === id) set({ request: null });
  },
}));
