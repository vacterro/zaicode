import { useEffect, useRef } from "react";
import type { IZCodeAgentService, IZCodeTaskService } from "@zcode/services";
import { logger } from "../logger.js";
import { workspaceRuntimeHasLiveWork } from "../lib/workspaceRuntimeRelease.js";
import { getWorkspaceInitState, useZCodeSessionStore } from "../store/zcodeSessionStore.js";
import { isLocalWorkspaceConnectionOpen } from "../v4/workspaceConnectionRegistry.js";
import { useZaicodeSessionBriefs, type ZaicodeSessionBrief } from "./zaicodeContinue.js";
import { useZaicodeLiveRuns, zaicodeLiveRunFolderKey } from "./zaicodeLiveRuns.js";

/**
 * SRC-610:R011 (performance audit H5): the primary agent lane had no idle
 * expiry. A workspace's `app-server` was released only when the operator left
 * that workspace with nothing running; a workspace left mid-turn, or woken by
 * background automation, kept its process (145-269 MB each, 8 of 11 idle in
 * the measured sample) for the rest of the app session.
 *
 * The renderer is where "is anything still alive here" is known, so it owns
 * the expiry. A runtime the Host reports available is released through the
 * same path as leaving a workspace once, for a whole keep-warm window, it is:
 *   - not the active workspace,
 *   - not held by any conversation connection (open pane or its keep-warm),
 *   - free of live work: no running, waiting or interrupted-by-question turn,
 *     no open chat reporting a run, no draft or background job in the session
 *     store, no queue that is still draining.
 * The next message to that workspace cold-starts it, as after leaving it.
 */
export const ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS = 10 * 60_000;
export const ZAICODE_IDLE_RUNTIME_CHECK_MS = 60_000;

export interface ZaicodeRuntimeTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** One comparable key per workspace: identity when there is one, else the folder. */
export function zaicodeRuntimeKey(target: ZaicodeRuntimeTarget): string {
  const identity = target.workspaceIdentity?.trim();
  return identity ? `id:${identity}` : `path:${zaicodeLiveRunFolderKey(target.workspacePath)}`;
}

/** Live work in the summaries the sidebar already publishes. */
export function zaicodeBriefsKeepRuntime(
  briefs: readonly ZaicodeSessionBrief[],
  target: ZaicodeRuntimeTarget,
): boolean {
  const key = zaicodeRuntimeKey(target);
  return briefs.some(
    (brief) =>
      zaicodeRuntimeKey(brief) === key &&
      (brief.running ||
        brief.waiting ||
        (brief.queue !== undefined &&
          brief.queue.itemCount > 0 &&
          brief.queue.autoDrain &&
          !brief.queue.pauseReason &&
          !brief.queue.pauseReasonCode)),
  );
}

export interface ZaicodeIdleRuntimeDecisionInput {
  now: number;
  keepWarmMs: number;
  /** Runtimes the Host reports available, by runtime key. */
  runtimes: ReadonlyMap<string, ZaicodeRuntimeTarget>;
  /** Mutable: when each runtime was first seen idle; cleared while it is busy. */
  idleSince: Map<string, number>;
  /** Runtimes whose release is already under way. */
  releasing: ReadonlySet<string>;
  keepAlive(target: ZaicodeRuntimeTarget): boolean;
}

/** Pure decision: which runtimes have been idle for the whole keep-warm window. */
export function pickZaicodeIdleRuntimeReleases(
  input: ZaicodeIdleRuntimeDecisionInput,
): Array<{ key: string; target: ZaicodeRuntimeTarget }> {
  const due: Array<{ key: string; target: ZaicodeRuntimeTarget }> = [];
  for (const key of [...input.idleSince.keys()]) {
    if (!input.runtimes.has(key)) input.idleSince.delete(key);
  }
  for (const [key, target] of input.runtimes) {
    if (input.releasing.has(key)) continue;
    if (input.keepAlive(target)) {
      input.idleSince.delete(key);
      continue;
    }
    const since = input.idleSince.get(key);
    if (since === undefined) {
      input.idleSince.set(key, input.now);
      continue;
    }
    if (input.now - since >= input.keepWarmMs) due.push({ key, target });
  }
  return due;
}

type RuntimeLifecycleSource = Pick<IZCodeAgentService, "onAgentRuntimeLifecycle">;
type RuntimeReleaseService = Pick<IZCodeTaskService, "releaseWorkspacePreparation">;

export interface ZaicodeIdleRuntimeReaperOptions {
  agentService: RuntimeLifecycleSource;
  taskService: RuntimeReleaseService;
  activeWorkspacePath(): string | null;
  now?(): number;
  every?(run: () => void, ms: number): () => void;
  keepWarmMs?: number;
}

function defaultEvery(run: () => void, ms: number): () => void {
  const interval = setInterval(run, ms);
  return () => clearInterval(interval);
}

/** Starts the expiry; returns its disposer. */
export function startZaicodeIdleRuntimeReaper(options: ZaicodeIdleRuntimeReaperOptions): () => void {
  const { agentService, taskService } = options;
  if (!agentService.onAgentRuntimeLifecycle) return () => undefined;
  const now = options.now ?? Date.now;
  const keepWarmMs = options.keepWarmMs ?? ZAICODE_IDLE_RUNTIME_KEEP_WARM_MS;
  const runtimes = new Map<string, ZaicodeRuntimeTarget>();
  const idleSince = new Map<string, number>();
  const releasing = new Set<string>();

  const lifecycle = agentService.onAgentRuntimeLifecycle((event) => {
    const target: ZaicodeRuntimeTarget = {
      workspacePath: event.workspacePath,
      ...(event.workspaceIdentity?.trim() ? { workspaceIdentity: event.workspaceIdentity.trim() } : {}),
    };
    const key = zaicodeRuntimeKey(target);
    if (event.state === "available") {
      runtimes.set(key, target);
      idleSince.delete(key);
    } else {
      runtimes.delete(key);
      idleSince.delete(key);
      releasing.delete(key);
    }
  });

  const keepAlive = (target: ZaicodeRuntimeTarget): boolean => {
    const active = options.activeWorkspacePath();
    if (active && zaicodeLiveRunFolderKey(active) === zaicodeLiveRunFolderKey(target.workspacePath)) return true;
    if (isLocalWorkspaceConnectionOpen(target.workspacePath, target.workspaceIdentity)) return true;
    if (zaicodeBriefsKeepRuntime(useZaicodeSessionBriefs.getState().sessions, target)) return true;
    const folder = zaicodeLiveRunFolderKey(target.workspacePath);
    if (Object.values(useZaicodeLiveRuns.getState().runs).some((run) => run.folder === folder)) return true;
    const workspaceState = useZCodeSessionStore
      .getState()
      .getWorkspaceState(target.workspacePath, target.workspaceIdentity);
    return workspaceRuntimeHasLiveWork(workspaceState);
  };

  const check = () => {
    const due = pickZaicodeIdleRuntimeReleases({
      now: now(),
      keepWarmMs,
      runtimes,
      idleSince,
      releasing,
      keepAlive,
    });
    for (const { key, target } of due) {
      releasing.add(key);
      idleSince.delete(key);
      // Same order as leaving a workspace: the next visit prepares it again.
      const store = useZCodeSessionStore.getState();
      if (getWorkspaceInitState(store.getWorkspaceState(target.workspacePath, target.workspaceIdentity)).status !== "idle") {
        store.setWorkspaceInitAttempts(target.workspacePath, 0, target.workspaceIdentity);
        store.setWorkspaceInitState(target.workspacePath, "idle", null, target.workspaceIdentity);
      }
      logger.info("[zaicode] idle agent runtime released", {
        workspaceKey: target.workspaceIdentity ?? target.workspacePath,
        keepWarmMs,
      });
      void taskService
        .releaseWorkspacePreparation({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        })
        .catch((error: unknown) => {
          // Still available: try again after another full window, never in a loop.
          releasing.delete(key);
          logger.warn("[zaicode] idle agent runtime release failed", {
            workspaceKey: target.workspaceIdentity ?? target.workspacePath,
            error,
          });
        });
    }
  };

  const stop = (options.every ?? defaultEvery)(check, ZAICODE_IDLE_RUNTIME_CHECK_MS);
  return () => {
    stop();
    lifecycle.dispose();
  };
}

export function useZaicodeIdleRuntimeReaper(
  agentService: RuntimeLifecycleSource | null | undefined,
  taskService: RuntimeReleaseService | null | undefined,
  activeWorkspacePath: string | null,
): void {
  const activeRef = useRef(activeWorkspacePath);
  activeRef.current = activeWorkspacePath;

  useEffect(() => {
    if (!agentService || !taskService) return;
    return startZaicodeIdleRuntimeReaper({
      agentService,
      taskService,
      activeWorkspacePath: () => activeRef.current,
    });
  }, [agentService, taskService]);
}
