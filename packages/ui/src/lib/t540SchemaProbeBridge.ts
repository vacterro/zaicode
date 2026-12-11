// T-540 test-only producer bridge. Compiled into the renderer but registered
// ONLY when the dual-gated E2E store bridge is enabled. It exposes one live
// Host-delivered snapshot to the packaged harness so RED/GREEN schema recovery
// can be driven through the real barrier/decoder/strict-assembler path.
// Product code only registers it behind the dual gate; the window surface never exists otherwise.
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import type { ConversationTransport } from "@/v4/transport.js";
import type { SessionDataLayer, SessionLease } from "@/v4/sessionDataLayer.js";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";

export interface T540ProbeResult {
  readonly ok: boolean;
  readonly status: string;
  readonly terminalReason: string | null;
  readonly subscriptionId: string | null;
  readonly fingerprint: string | null;
  readonly generation: number | null;
  readonly schemaIssue: string | null;
}

interface RegisteredProbe {
  readonly layer: SessionDataLayer;
  readonly transport: ConversationTransport;
}

declare global {
  interface Window {
    __t540SchemaProbeE2E?: {
      sessions(): string[];
      observe(sessionId: string): T540ProbeResult;
      observeTransport(): Pick<T540ProbeResult, "fingerprint" | "generation"> & { subscribeCount: number | null };
      entryDiagnostics(): Array<{ sessionId: string; refCount: number; paneRefCount: number; status: string }>;
      pin(sessionId: string): boolean;
      unpin(): void;
      probe(sessionId: string, mode: "incompatible" | "compatible" | "restart"): T540ProbeResult;
      reconnect(sessionId: string): Promise<T540ProbeResult>;
    };
  }
}

const registered = new Set<RegisteredProbe>();
// E2E keep-warm is 1s; pin the probed session so the same store survives the
// RED -> reconnect -> restart -> GREEN sequence. Released on page teardown.
const pinned = new Map<string, SessionLease>();

/** Called by the V4 provider only on a dual-gated E2E renderer. */
export function registerT540Probe(layer: SessionDataLayer, transport: ConversationTransport): () => void {
  if (!shouldExposeE2EStoreBridge() || !transport.emitSchemaProbe) {
    return () => {};
  }
  const entry = { layer, transport };
  registered.add(entry);
  installWindowBridge();
  return () => {
    registered.delete(entry);
  };
}

function activeEntry(sessionId: string): RegisteredProbe | undefined {
  for (const entry of registered) {
    if (entry.layer.getWarmStore(sessionId)) return entry;
  }
  return undefined;
}

function snapshotOf(entry: RegisteredProbe, sessionId: string) {
  return entry.layer.getWarmSnapshot(sessionId);
}

function observe(entry: RegisteredProbe, sessionId: string): T540ProbeResult {
  const store = entry.layer.getWarmStore(sessionId);
  if (!store) {
    return {
      ok: false,
      status: "missing",
      terminalReason: null,
      subscriptionId: null,
      fingerprint: entry.transport.runtimeFingerprint ?? null,
      generation: entry.transport.runtimeGeneration ?? null,
      schemaIssue: null,
    };
  }
  const state = store.getState();
  const diagnostics = store.getSubscriptionDiagnostics();
  return {
    ok: state.status === "live",
    status: state.status,
    terminalReason: store.getRecoveryTerminalReason(),
    subscriptionId: state.subscriptionId,
    fingerprint: entry.transport.runtimeFingerprint ?? null,
    generation: entry.transport.runtimeGeneration ?? null,
    schemaIssue: diagnostics.firstFailure?.schemaIssue ?? null,
  };
}

function installWindowBridge(): void {
  if (window.__t540SchemaProbeE2E) return;
  window.__t540SchemaProbeE2E = {
    sessions() {
      const ids = new Set<string>();
      for (const entry of registered) {
        for (const sessionId of entry.layer.getWarmSessionIdsForE2E()) ids.add(sessionId);
      }
      return [...ids];
    },
    observe(sessionId) {
      const entry = activeEntry(sessionId);
      if (!entry) {
        return {
          ok: false,
          status: "missing",
          terminalReason: null,
          subscriptionId: null,
          fingerprint: null,
          generation: null,
          schemaIssue: null,
        };
      }
      return observe(entry, sessionId);
    },
    observeTransport() {
      const entry = [...registered][0];
      return {
        fingerprint: entry?.transport.runtimeFingerprint ?? null,
        generation: entry?.transport.runtimeGeneration ?? null,
        subscribeCount: entry?.transport.subscribeCountForE2E ?? null,
      };
    },
    entryDiagnostics() {
      return [...registered].flatMap((entry) => entry.layer.getWarmEntryDiagnosticsForE2E());
    },
    pin(sessionId) {
      if (pinned.has(sessionId)) return true;
      const entry = [...registered].find((candidate) => candidate.layer.getWarmStore(sessionId));
      if (!entry) return false;
      pinned.set(sessionId, entry.layer.acquire(sessionId));
      return true;
    },
    unpin() {
      for (const lease of pinned.values()) lease.release();
      pinned.clear();
    },
    probe(sessionId, mode) {
      const entry = activeEntry(sessionId);
      if (!entry) {
        return {
          ok: false,
          status: "missing",
          terminalReason: null,
          subscriptionId: null,
          fingerprint: null,
          generation: null,
          schemaIssue: null,
        };
      }
      const snapshot = snapshotOf(entry, sessionId);
      const state = entry.layer.getWarmStore(sessionId)?.getState();
      if (!snapshot || !state?.subscriptionId) {
        return observe(entry, sessionId);
      }
      entry.transport.emitSchemaProbe?.({
        topic: conversationTopic(sessionId),
        subscriptionId: state.subscriptionId,
        mode,
        snapshot,
      });
      return observe(entry, sessionId);
    },
    async reconnect(sessionId) {
      const entry = activeEntry(sessionId);
      if (!entry) throw new Error("T540_NO_LIVE_SESSION");
      const store = entry.layer.getWarmStore(sessionId);
      if (!store) throw new Error("T540_NO_LIVE_STORE");
      await store.connect({ forceSnapshot: true, userRequested: true });
      return observe(entry, sessionId);
    },
  };
}
