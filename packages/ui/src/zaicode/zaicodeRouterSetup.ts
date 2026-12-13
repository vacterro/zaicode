import { create } from "zustand";
import { zaicodeActiveText } from "../i18n/activeText.js";

/**
 * Renderer half of the zero-setup router (SRC-035, T-46): what the main
 * process reports about the router ZAICODE uses (shared / isolated), the last
 * bootstrap or Autotroubleshoot run, the free-model scan and free keys.
 */

export type ZaicodeRouterMode = "auto" | "shared" | "isolated";

export interface ZaicodeRouterHostInfo {
  requestedMode: ZaicodeRouterMode;
  mode: "shared" | "isolated";
  url: string;
  dataDir: string;
  packageDir: string | null;
  managed: boolean;
  running: boolean;
  pid: number | null;
  restarts: number;
  lastError: string | null;
  startedAt: number | null;
  logFile: string | null;
  supervisor?: {
    status: string;
    route: "preferred" | "fallback";
    failure: string | null;
    attempts: number;
    pendingRecovery: boolean;
  };
  effectiveUrl?: string;
}

export interface ZaicodeRouterSetupStep {
  id: string;
  label: string;
  status: "ok" | "fixed" | "failed" | "skipped";
  detail: string;
}

export interface ZaicodeRouterBootstrapResult {
  ok: boolean;
  host: ZaicodeRouterHostInfo;
  apiKey: string | null;
  steps: ZaicodeRouterSetupStep[];
  firstToken: { ok: boolean; detail: string; servedBy: string | null } | null;
}

export interface ZaicodeFreeScanResult {
  added: { id: string; provider: string }[];
  removed: string[];
  checked: number;
  errors: string[];
  lastScanAt: number;
  providers?: ZaicodeProviderModelCheck[];
}

export interface ZaicodeProviderModelCheck {
  provider: string;
  prefix: string;
  name: string;
  status: "reachable" | "catalogue-only" | "unavailable" | "needs-connection";
  models: number;
  free: number;
  ms: number | null;
  detail: string;
}

export interface ZaicodeModelCheckResult {
  providers: ZaicodeProviderModelCheck[];
  checked: number;
  errors: string[];
  checkedAt: number;
  tokensGenerated: 0;
}

interface ZaicodeRouterSetupBridge {
  getZaicodeSubscriptionProxy?(): Promise<{ url: string; token: string } | null>;
  getZaicodeRouterHost?(): Promise<ZaicodeRouterHostInfo>;
  setZaicodeRouterMode?(mode: ZaicodeRouterMode): Promise<ZaicodeRouterHostInfo>;
  bootstrapZaicodeRouter?(options: { needKey: boolean }): Promise<ZaicodeRouterBootstrapResult>;
  troubleshootZaicodeRouter?(): Promise<ZaicodeRouterBootstrapResult>;
  scanZaicodeFreeModels?(): Promise<ZaicodeFreeScanResult>;
  checkZaicodeRouterModels?(): Promise<ZaicodeModelCheckResult>;
  getZaicodeFreeScanInfo?(): Promise<{ lastScanAt: number | null }>;
  addZaicodeFreeKey?(input: {
    providerId: string;
    apiKey: string;
  }): Promise<{ ok: boolean; message: string; added: number }>;
}

export function getZaicodeRouterSetupBridge(): ZaicodeRouterSetupBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { zcode?: ZaicodeRouterSetupBridge }).zcode;
  return bridge?.bootstrapZaicodeRouter ? bridge : null;
}

interface ZaicodeRouterSetupState {
  host: ZaicodeRouterHostInfo | null;
  /** Last bootstrap / Autotroubleshoot result, newest first in `steps`. */
  last: ZaicodeRouterBootstrapResult | null;
  lastKind: "setup" | "troubleshoot" | null;
  busy: "setup" | "troubleshoot" | "scan" | "check" | "mode" | "key" | null;
  scan: ZaicodeFreeScanResult | null;
  check: ZaicodeModelCheckResult | null;
  lastScanAt: number | null;
  /** App-side step (the SAIRoute provider in the model list), set by the auto setup. */
  appStep: ZaicodeRouterSetupStep | null;
}

export const useZaicodeRouterSetup = create<ZaicodeRouterSetupState>(() => ({
  host: null,
  last: null,
  lastKind: null,
  busy: null,
  scan: null,
  check: null,
  lastScanAt: null,
  appStep: null,
}));

export async function refreshZaicodeRouterHost(): Promise<ZaicodeRouterHostInfo | null> {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge?.getZaicodeRouterHost) return null;
  const host = await bridge.getZaicodeRouterHost();
  const scan = await bridge.getZaicodeFreeScanInfo?.().catch(() => null);
  useZaicodeRouterSetup.setState({ host, ...(scan ? { lastScanAt: scan.lastScanAt } : {}) });
  return host;
}

/** Fresh host observations, rather than a persisted route intent, own the operator's status. */
export function zaicodeRouterSupervisorLabel(host: ZaicodeRouterHostInfo): string | null {
  const state = host.supervisor;
  if (!state) return null;
  if (state.route === "fallback" && state.failure === null && host.running)
    return `${state.status === "fallback-active" ? "Internal fallback active" : "Internal fallback unavailable"} · preferred router recovered, waiting for stable health and a continuation boundary`;
  if (state.route === "preferred" && state.failure === null && !host.running)
    return "Checking preferred router";
  return state.status === "fallback-active"
    ? "Preferred router unavailable · internal fallback active"
    : state.status === "recovering"
      ? `Preferred router recovering · attempt ${state.attempts}/10`
      : state.status === "restored"
        ? "Preferred router restored"
        : state.status === "unavailable"
          ? "Preferred router unavailable · internal fallback unavailable"
          : state.status === "preferred-unavailable"
            ? "Preferred router unavailable"
            : "Preferred router healthy";
}

export async function setZaicodeRouterModeFromUi(mode: ZaicodeRouterMode): Promise<void> {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge?.setZaicodeRouterMode) return;
  useZaicodeRouterSetup.setState({ busy: "mode" });
  try {
    useZaicodeRouterSetup.setState({ host: await bridge.setZaicodeRouterMode(mode) });
  } finally {
    useZaicodeRouterSetup.setState({ busy: null });
  }
}

export async function scanZaicodeFreeModelsFromUi(): Promise<ZaicodeFreeScanResult | null> {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge?.scanZaicodeFreeModels) return null;
  useZaicodeRouterSetup.setState({ busy: "scan" });
  try {
    const scan = await bridge.scanZaicodeFreeModels();
    useZaicodeRouterSetup.setState({ scan, lastScanAt: scan.lastScanAt });
    return scan;
  } finally {
    useZaicodeRouterSetup.setState({ busy: null });
  }
}

export async function checkZaicodeRouterModelsFromUi(): Promise<ZaicodeModelCheckResult | null> {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge?.checkZaicodeRouterModels) return null;
  useZaicodeRouterSetup.setState({ busy: "check" });
  try {
    const check = await bridge.checkZaicodeRouterModels();
    useZaicodeRouterSetup.setState({ check });
    return check;
  } finally {
    useZaicodeRouterSetup.setState({ busy: null });
  }
}

export async function addZaicodeFreeKeyFromUi(providerId: string, apiKey: string) {
  const bridge = getZaicodeRouterSetupBridge();
  if (!bridge?.addZaicodeFreeKey)
    return { ok: false, message: "Only in the desktop app.", added: 0 };
  useZaicodeRouterSetup.setState({ busy: "key" });
  try {
    return await bridge.addZaicodeFreeKey({ providerId, apiKey });
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error), added: 0 };
  } finally {
    useZaicodeRouterSetup.setState({ busy: null });
  }
}

/** "Today free model X added to SAIFREN" (one card for a batch). */
export function describeZaicodeFreeModelsAdded(
  added: readonly { id: string; provider: string }[],
): { title: string; body: string } | null {
  if (added.length === 0) return null;
  const first = added[0]!;
  const list = added
    .slice(0, 6)
    .map((entry) => `${entry.id} (${entry.provider})`)
    .join(", ");
  return {
    title:
      added.length === 1
        ? zaicodeActiveText("zaicode.freeModels.addedOne", { model: first.id })
        : zaicodeActiveText("zaicode.freeModels.addedMany", { count: added.length }),
    body:
      added.length > 6
        ? zaicodeActiveText("zaicode.freeModels.more", { list, count: added.length - 6 })
        : list,
  };
}

/**
 * SRC-038: a pool is many models behind one name, several with 1M-token windows;
 * 128k was an artificial ceiling. The router falls over to the next model when
 * one of them cannot take a request that long.
 */
export const ZAICODE_POOL_CONTEXT_WINDOW = 1_000_000;
export const ZAICODE_POOL_MAX_OUTPUT = 131_072;
/** The ceiling ZAICODE itself wrote before SRC-038; only that exact value is raised. */
const LEGACY_POOL_CONTEXT_WINDOW = 128_000;

/** Model settings of a SAIROUTE pool: 1M context, 131k output (SRC-038 "1kk/131k"). */
export function zaicodePoolModelConfig() {
  return {
    enabled: true,
    properties: { contextWindow: ZAICODE_POOL_CONTEXT_WINDOW },
    optionSpecs: { maxOutputTokens: { max: ZAICODE_POOL_MAX_OUTPUT } },
  };
}

/**
 * Whether a pool model still carries the 128k ceiling ZAICODE wrote earlier.
 * A value the operator typed (anything else) is theirs and stays.
 */
export function zaicodePoolNeedsRaise(personalConfig: unknown): boolean {
  const properties = (personalConfig as { properties?: { contextWindow?: unknown } } | null)
    ?.properties;
  return properties?.contextWindow === LEGACY_POOL_CONTEXT_WINDOW;
}
