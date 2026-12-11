/**
 * T-617 / T-619: singleton, read-only Director Live Console window with
 * explicit Host disconnect/reconnect lifecycle.
 *
 * This module never spawns a Local Host, creates an AI session, starts a
 * campaign or calls sendText. The console renderer is a presentation client;
 * it loads the ordinary renderer with a windowKind flag and attaches a
 * MessagePort from an EXISTING host process. Closing this window cannot stop a
 * campaign because it owns no execution state.
 */

import type {
  ZaicodeDirectorHostLifecycleState,
  ZaicodeDirectorHostStatusPayload,
  ZaicodeDirectorSelection,
} from "@zcode/shared";

export interface DirectorWindowTarget {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  title: string;
  backgroundColor: string;
  preloadPath: string;
}

export interface DirectorWindowHandle {
  id: number;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  on(event: "closed", listener: () => void): void;
  onDomReady(listener: () => void): void;
}

/** Attach to an already-running Host. Never create one. */
export interface DirectorHostAttachment {
  hostId: string;
  hostPid?: number | null;
  mainWindowId?: number | null;
  workspaceLabel?: string | null;
  databaseStartupId: string;
  state?: unknown;
  attach(port: { port1: unknown; port2: unknown }): void;
  /** Optional Host exit subscription so the controller detects Host disappearance/restart. */
  onExit?: (listener: () => void) => () => void;
}

export interface DirectorWindowFactoryOptions {
  create(target: DirectorWindowTarget): DirectorWindowHandle;
  load(handle: DirectorWindowHandle): void;
  attachHost(): DirectorHostAttachment | null;
  sendServicePort(handle: DirectorWindowHandle, startupId: string, port1: unknown): void;
  sendStartupState(handle: DirectorWindowHandle, state: unknown): void;
  sendHostStatus?(handle: DirectorWindowHandle, status: ZaicodeDirectorHostStatusPayload): void;
  /** T-620: deliver the caller's canonical workspace selection to the console. */
  sendSelection?(handle: DirectorWindowHandle, selection: ZaicodeDirectorSelection): void;
  createChannel(): { port1: unknown; port2: unknown };
  now?: () => string;
  logger?: { info(message: string): void; warn?(message: string): void };
}

export const DIRECTOR_LIVE_WINDOW = {
  width: 1280,
  height: 820,
  minWidth: 900,
  minHeight: 600,
  title: "AI Director · Live Console",
  backgroundColor: "#1e1e1e",
} as const;

export const DIRECTOR_LIVE_WINDOW_KIND = "director-live-console";

/** Decide whether a window request should focus the existing console instead of creating another. */
export function shouldFocusExisting(existing: DirectorWindowHandle | null): existing is DirectorWindowHandle {
  return existing !== null && !existing.isDestroyed();
}

export function createDirectorWindowController(
  options: DirectorWindowFactoryOptions,
  paths: { preloadPath: string },
) {
  let instance: DirectorWindowHandle | null = null;
  let domReady = false;
  let attachedHostId: string | null = null;
  let detachExitListener: (() => void) | null = null;
  let wasEverAttached = false;
  let reconnectCount = 0;
  let generation = 0;
  let selectionRequestId = 0;
  let lastSelection: ZaicodeDirectorSelection | null = null;
  const nowIso = () => options.now?.() ?? new Date().toISOString();

  let status: ZaicodeDirectorHostStatusPayload = {
    state: "HOST_DISCONNECTED",
    hostId: null,
    hostPid: null,
    windowId: null,
    workspaceLabel: null,
    generation: 0,
    reconnectCount: 0,
    reason: "No live Host attached yet",
    at: nowIso(),
  };

  const publishStatus = (
    handle: DirectorWindowHandle | null,
    next: Partial<ZaicodeDirectorHostStatusPayload> & { state: ZaicodeDirectorHostLifecycleState },
  ): void => {
    status = {
      ...status,
      ...next,
      generation,
      reconnectCount,
      at: nowIso(),
    };
    if (handle && !handle.isDestroyed()) {
      options.sendHostStatus?.(handle, status);
    }
  };

  const clearExitWatch = (): void => {
    try {
      detachExitListener?.();
    } catch {
      // host already gone
    }
    detachExitListener = null;
  };

  const attachToHost = (
    handle: DirectorWindowHandle,
    host: DirectorHostAttachment | null,
    reattach: boolean,
  ): boolean => {
    clearExitWatch();
    if (!host) {
      attachedHostId = null;
      options.logger?.info("[director-live-console] no live Host to attach; console shows disconnected state");
      options.logger?.warn?.("[director-live-console] no live Host to attach; console shows disconnected state");
      publishStatus(handle, {
        state: "HOST_DISCONNECTED",
        hostId: null,
        hostPid: null,
        windowId: null,
        workspaceLabel: null,
        reason: "No running Local Host is available",
      });
      return false;
    }

    if (reattach) {
      publishStatus(handle, {
        state: "RECONNECTING",
        hostId: host.hostId,
        hostPid: host.hostPid ?? null,
        windowId: host.mainWindowId ?? null,
        workspaceLabel: host.workspaceLabel ?? null,
        reason: `Reattaching to existing Host ${host.hostId}`,
      });
    }

    if (host.state) options.sendStartupState(handle, host.state);
    const channel = options.createChannel();
    host.attach(channel);
    options.sendServicePort(handle, host.databaseStartupId, channel.port1);

    attachedHostId = host.hostId;
    generation += 1;
    if (reattach) reconnectCount += 1;
    const nextState: ZaicodeDirectorHostLifecycleState = reattach ? "HOST_REATTACHED" : "HOST_ATTACHED";
    wasEverAttached = true;

    detachExitListener =
      host.onExit?.(() => {
        notifyHostExited(host.hostId);
      }) ?? null;

    publishStatus(handle, {
      state: nextState,
      hostId: host.hostId,
      hostPid: host.hostPid ?? null,
      windowId: host.mainWindowId ?? null,
      workspaceLabel: host.workspaceLabel ?? null,
      reason: reattach
        ? `Reattached to existing Host ${host.hostId}`
        : `Attached to existing Host ${host.hostId}`,
    });
    options.logger?.info(
      `[director-live-console] ${reattach ? "reattached" : "attached"} read-only port to existing host ${host.hostId}`,
    );
    return true;
  };

  const notifyHostExited = (hostId?: string): void => {
    if (!shouldFocusExisting(instance)) return;
    if (hostId && attachedHostId && attachedHostId !== hostId) return;
    const lostHostId = attachedHostId ?? hostId ?? null;
    clearExitWatch();
    attachedHostId = null;
    publishStatus(instance, {
      state: "HOST_DISCONNECTED",
      hostId: lostHostId,
      hostPid: null,
      windowId: null,
      workspaceLabel: null,
      reason: lostHostId
        ? `Host ${lostHostId} disconnected; waiting for an existing Host`
        : "Host disconnected; waiting for an existing Host",
    });

    // If another main window already owns a live Host, reattach to it without spawning anything.
    const fallbackHost = options.attachHost();
    if (fallbackHost && fallbackHost.hostId !== lostHostId) {
      attachToHost(instance, fallbackHost, true);
    }
  };

  const notifyHostReady = (): boolean => {
    if (!shouldFocusExisting(instance) || !domReady) return false;
    const host = options.attachHost();
    if (!host) return false;
    if (attachedHostId === host.hostId) return false;
    return attachToHost(instance, host, wasEverAttached);
  };

  const switchToFocusedHost = (): boolean => {
    if (!shouldFocusExisting(instance) || !domReady) return false;
    const host = options.attachHost();
    if (!host) {
      if (attachedHostId !== null) notifyHostExited(attachedHostId);
      return false;
    }
    if (attachedHostId === host.hostId) return false;
    return attachToHost(instance, host, wasEverAttached);
  };

  const open = (
    selection?: { workspaceKey?: string | null; workspacePath?: string | null } | null,
  ): { created: boolean; focused: boolean; windowId: number | null; attachedHostId: string | null } => {
    // The selection is recorded BEFORE any window work: a repeated request for
    // the same project must still re-select it in the existing window.
    if (selection && (selection.workspaceKey || selection.workspacePath)) {
      selectionRequestId += 1;
      lastSelection = {
        workspaceKey: selection.workspaceKey ?? null,
        workspacePath: selection.workspacePath ?? null,
        requestId: selectionRequestId,
      };
    }

    if (shouldFocusExisting(instance)) {
      if (instance.isMinimized()) instance.restore();
      instance.show();
      instance.focus();
      // If previously disconnected, try attaching to an already-running Host now (never spawn one).
      if (domReady && attachedHostId === null) {
        const host = options.attachHost();
        if (host) attachToHost(instance, host, wasEverAttached);
      }
      if (lastSelection) options.sendSelection?.(instance, lastSelection);
      return { created: false, focused: true, windowId: instance.id, attachedHostId };
    }

    // Read the host BEFORE creating the window: an auxiliary presentation
    // client must never be the reason a new execution owner is spawned.
    const initialHost = options.attachHost();
    instance = options.create({ ...DIRECTOR_LIVE_WINDOW, preloadPath: paths.preloadPath });
    const opened = instance;
    domReady = false;
    let initialAttachDone = false;
    opened.onDomReady(() => {
      options.logger?.info("[director-live-console] dom-ready, attaching existing Host");
      if (opened.isDestroyed()) return;
      domReady = true;
      if (initialAttachDone) return;
      initialAttachDone = true;
      attachToHost(opened, initialHost, false);
      if (lastSelection) options.sendSelection?.(opened, lastSelection);
    });
    opened.on("closed", () => {
      // Only clear the slot; no campaign, Host, job or session is touched.
      clearExitWatch();
      if (instance === opened) {
        instance = null;
        domReady = false;
        attachedHostId = null;
      }
    });
    options.load(opened);
    options.logger?.info("[director-live-console] window opened (read-only monitor)");
    return { created: true, focused: false, windowId: opened.id, attachedHostId: initialHost?.hostId ?? null };
  };

  return {
    open,
    current: () => instance,
    notifyHostReady,
    notifyHostExited,
    switchToFocusedHost,
    getHostStatus: () => status,
  };
}
