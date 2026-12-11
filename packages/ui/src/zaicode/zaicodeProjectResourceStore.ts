import { useEffect } from "react";
import { create } from "zustand";
import {
  aggregateZaicodeProjectResources,
  ZaicodeProjectResourceHistory,
  type IPlatformService,
  type ResourceUsageSnapshot,
  type ZaicodeProjectResourceRow,
  type ZaicodeProjectRuntimeState,
} from "@zcode/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

type Usage = ReturnType<typeof aggregateZaicodeProjectResources>;
interface ResourceState {
  snapshot: ResourceUsageSnapshot | null;
  usage: Usage | null;
  byProject: ReadonlyMap<string, ZaicodeProjectResourceRow>;
  unavailable: boolean;
}

const EMPTY: ResourceState = { snapshot: null, usage: null, byProject: new Map(), unavailable: false };
export const useZaicodeProjectResources = create<ResourceState>(() => EMPTY);
export const projectResourceHistory = new ZaicodeProjectResourceHistory();

let activity: ReadonlyMap<string, ZaicodeProjectRuntimeState> = new Map();
export function setProjectResourceHistoryActivity(next: ReadonlyMap<string, ZaicodeProjectRuntimeState>): void {
  activity = next;
}

const consumers = new Map<symbol, number>();
let controller: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let platform: IPlatformService | null = null;
let requesting = false;

function interval(): number {
  return Math.min(...consumers.values());
}

function schedule(): void {
  clearTimeout(timer);
  if (controller && !requesting) timer = setTimeout(() => void read(), interval());
}

async function read(): Promise<void> {
  const active = controller;
  if (!active || !platform?.getResourceUsageSnapshot) return;
  requesting = true;
  try {
    const snapshot = await platform.getResourceUsageSnapshot();
    if (active.signal.aborted) return;
    const usage = aggregateZaicodeProjectResources(snapshot.processes);
    projectResourceHistory.record(snapshot.sampledAt, usage.projects, activity);
    useZaicodeProjectResources.setState({
      snapshot,
      usage,
      byProject: new Map(usage.projects.map((row) => [row.workspaceKey, row])),
      unavailable: false,
    });
  } catch {
    if (!active.signal.aborted) useZaicodeProjectResources.setState({ unavailable: true });
  } finally {
    if (!active.signal.aborted) {
      requesting = false;
      schedule();
    }
  }
}

function updateVisibility(): void {
  if (!consumers.size || document.visibilityState !== "visible") {
    if (!controller) return;
    controller.abort();
    controller = undefined;
    requesting = false;
    clearTimeout(timer);
    platform?.setResourceUsageSamplingActive?.(false);
    return;
  }
  if (controller) return;
  controller = new AbortController();
  platform?.setResourceUsageSamplingActive?.(true);
  void read();
}

export function useZaicodeProjectResourceConsumer(enabled: boolean, refreshMs: number): void {
  const currentPlatform = useOptionalPlatform();
  useEffect(() => {
    if (!enabled) return;
    if (!currentPlatform?.getResourceUsageSnapshot || !currentPlatform.setResourceUsageSamplingActive) {
      useZaicodeProjectResources.setState({ unavailable: true });
      return;
    }
    const id = Symbol();
    const first = consumers.size === 0;
    const previousInterval = interval();
    consumers.set(id, refreshMs);
    if (first) {
      platform = currentPlatform;
      document.addEventListener("visibilitychange", updateVisibility);
      updateVisibility();
    } else if (interval() < previousInterval) {
      schedule();
    }
    return () => {
      consumers.delete(id);
      if (consumers.size) {
        schedule();
        return;
      }
      updateVisibility();
      document.removeEventListener("visibilitychange", updateVisibility);
      platform = null;
      useZaicodeProjectResources.setState(EMPTY);
    };
  }, [currentPlatform, enabled, refreshMs]);
}
