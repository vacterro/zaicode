import { useEffect } from "react";
import { create } from "zustand";
import type {
  ZaicodeDiagnosticsExportResult,
  ZaicodeDoctorReport,
  ZaicodeUpdateComponent,
  ZaicodeUpdateComponentId,
  ZaicodeUpdatesState,
} from "@zcode/shared";
import { playZaicodeSound } from "./zaicodeSoundBus.js";

/**
 * T-134 / T-837: Renderer store for ZAICODE updates (both managed signed OTA
 * suites and developer checkouts), Repair ZAICODE (Doctor), and sanitized
 * diagnostics export.
 */

interface UpdatesBridge {
  getZaicodeUpdates?(): Promise<ZaicodeUpdatesState>;
  checkZaicodeUpdates?(): Promise<ZaicodeUpdatesState>;
  applyZaicodeUpdates?(components: ZaicodeUpdateComponentId[]): Promise<ZaicodeUpdatesState>;
  setZaicodeUpdateAuto?(component: ZaicodeUpdateComponentId, enabled: boolean): Promise<ZaicodeUpdatesState>;
  rollbackZaicodeUpdate?(): Promise<ZaicodeUpdatesState>;
  runZaicodeDoctor?(options: { repair: boolean }): Promise<ZaicodeDoctorReport>;
  exportZaicodeDiagnostics?(): Promise<ZaicodeDiagnosticsExportResult>;
  onZaicodeUpdatesChanged?(callback: (state: ZaicodeUpdatesState) => void): () => void;
}

function bridge(): UpdatesBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const value = (window as unknown as { zcode?: UpdatesBridge }).zcode;
  return value?.getZaicodeUpdates ? value : undefined;
}

export function zaicodeUpdatesAvailable(): boolean {
  return Boolean(bridge());
}

interface ZaicodeUpdatesStore {
  state: ZaicodeUpdatesState | null;
  error: string | null;
  doctorBusy: boolean;
  doctorReport: ZaicodeDoctorReport | null;
  diagBusy: boolean;
  diagResult: ZaicodeDiagnosticsExportResult | null;
  set: (state: ZaicodeUpdatesState) => void;
}

export const useZaicodeUpdates = create<ZaicodeUpdatesStore>((set) => ({
  state: null,
  error: null,
  doctorBusy: false,
  doctorReport: null,
  diagBusy: false,
  diagResult: null,
  set: (state) => set({ state, error: null }),
}));

/** Which sound a new state deserves against the previous one (pure; null = none). */
export function zaicodeUpdateCue(
  previous: readonly ZaicodeUpdateComponent[],
  next: readonly ZaicodeUpdateComponent[],
): "update.failed" | "update.applied" | "update.available" | null {
  const before = new Map(previous.map((entry) => [entry.id, entry]));
  const changed = next.filter((entry) => {
    const old = before.get(entry.id);
    return !old || old.status !== entry.status || old.remote !== entry.remote;
  });
  if (changed.some((entry) => entry.status === "failed")) return "update.failed";
  if (changed.some((entry) => entry.status === "updated")) return "update.applied";
  if (changed.some((entry) => entry.status === "available")) return "update.available";
  return null;
}

function accept(next: ZaicodeUpdatesState): void {
  const previous = useZaicodeUpdates.getState().state;
  if (previous && !next.busy) {
    const cue = zaicodeUpdateCue(previous.components, next.components);
    if (cue) playZaicodeSound(cue);
  }
  useZaicodeUpdates.getState().set(next);
}

async function run(call: (value: UpdatesBridge) => Promise<ZaicodeUpdatesState> | undefined): Promise<void> {
  const value = bridge();
  if (!value) return;
  try {
    const next = await call(value);
    if (next) accept(next);
  } catch (error) {
    useZaicodeUpdates.setState({ error: error instanceof Error ? error.message : String(error) });
  }
}

export const checkZaicodeUpdates = () => run((value) => value.checkZaicodeUpdates?.());
export const applyZaicodeUpdates = (components: ZaicodeUpdateComponentId[]) => run((value) => value.applyZaicodeUpdates?.(components));
export const setZaicodeUpdateAuto = (component: ZaicodeUpdateComponentId, enabled: boolean) =>
  run((value) => value.setZaicodeUpdateAuto?.(component, enabled));
export const rollbackZaicodeUpdate = () => run((value) => value.rollbackZaicodeUpdate?.());

export async function runZaicodeDoctor(repair: boolean): Promise<void> {
  const value = bridge();
  if (!value?.runZaicodeDoctor) return;
  useZaicodeUpdates.setState({ doctorBusy: true });
  try {
    const report = await value.runZaicodeDoctor({ repair });
    useZaicodeUpdates.setState({ doctorBusy: false, doctorReport: report });
  } catch (error) {
    useZaicodeUpdates.setState({
      doctorBusy: false,
      doctorReport: {
        ok: false,
        repaired: false,
        installRoot: null,
        summary: error instanceof Error ? error.message : String(error),
        checks: [],
        logPath: null,
        rawOutput: null,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

export async function exportZaicodeDiagnostics(): Promise<void> {
  const value = bridge();
  if (!value?.exportZaicodeDiagnostics) return;
  useZaicodeUpdates.setState({ diagBusy: true });
  try {
    const result = await value.exportZaicodeDiagnostics();
    useZaicodeUpdates.setState({ diagBusy: false, diagResult: result });
  } catch (error) {
    useZaicodeUpdates.setState({
      diagBusy: false,
      diagResult: { ok: false, path: null, schema: null, error: error instanceof Error ? error.message : String(error) },
    });
  }
}

let subscribed = false;

/** Mount once (ZAICODE runtime): the first state, then every change the main process reports. */
export function useZaicodeUpdatesBridge(): void {
  useEffect(() => {
    const value = bridge();
    if (!value || subscribed) return;
    subscribed = true;
    void run((current) => current.getZaicodeUpdates?.());
    const stop = value.onZaicodeUpdatesChanged?.((state) => accept(state));
    return () => {
      stop?.();
      subscribed = false;
    };
  }, []);
}
