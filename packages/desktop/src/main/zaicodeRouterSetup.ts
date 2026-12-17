import {
  ZAICODE_KEYLESS_API_KEY,
  findZaicodeFreeProvider,
  planZaicodeFreeProviders,
  type ZaicodeFreeProvider,
} from "@zcode/shared";
import {
  readZaicodeRouterState,
  type ZaicodeRouterCaller,
} from "./zaicodeRouterState.js";
export {
  readZaicodeRouterState,
  type ZaicodeRouterCaller,
  type ZaicodeRouterState,
} from "./zaicodeRouterState.js";
export {
  scanZaicodeFreeModels,
  checkZaicodeRouterModels,
  type ZaicodeFreeScanMemory,
  type ZaicodeJsonFetcher,
} from "./zaicodeRouterMaintainer.js";

export interface ZaicodeSetupStep {
  id: string;
  label: string;
  status: "ok" | "fixed" | "failed" | "skipped";
  detail: string;
}

async function createNode(
  call: ZaicodeRouterCaller,
  provider: ZaicodeFreeProvider,
): Promise<string> {
  const created = await call({
    method: "POST",
    path: "/api/provider-nodes",
    body: {
      type: "openai-compatible",
      name: provider.name,
      prefix: provider.prefix,
      baseUrl: provider.baseUrl,
      apiType: "chat",
    },
  });
  const id = (created.data as { node?: { id?: string } } | null)?.node?.id;
  if (!created.ok || !id)
    throw new Error(`${provider.name}: ${created.message || "9router returned no node"}`);
  return id;
}

async function createConnection(
  call: ZaicodeRouterCaller,
  nodeId: string,
  name: string,
  apiKey: string,
): Promise<string> {
  const created = await call({
    method: "POST",
    path: "/api/providers",
    body: { provider: nodeId, apiKey, name },
  });
  const id = (created.data as { connection?: { id?: string } } | null)?.connection?.id;
  if (!created.ok || !id)
    throw new Error(`${name}: ${created.message || "9router returned no connection"}`);
  return id;
}

// T51：只配置供应商连接，组合及其顺序完全由用户管理。
export async function ensureZaicodeFreeProviders(call: ZaicodeRouterCaller): Promise<ZaicodeSetupStep[]> {
  const steps: ZaicodeSetupStep[] = [];
  const state = await readZaicodeRouterState(call);
  const plan = planZaicodeFreeProviders(state);
  const createdNodes = new Map<string, string>();
  for (const step of plan) {
    if (step.kind === "create-node") {
      createdNodes.set(step.provider.id, await createNode(call, step.provider));
      steps.push({
        id: `node:${step.provider.id}`,
        label: step.provider.name,
        status: "fixed",
        detail: "added to 9router (no key needed)",
      });
    } else if (step.kind === "create-connection") {
      const nodeId = step.nodeId ?? createdNodes.get(step.provider.id);
      if (!nodeId) continue;
      await createConnection(call, nodeId, step.provider.name, ZAICODE_KEYLESS_API_KEY);
      if (step.nodeId)
        steps.push({
          id: `conn:${step.provider.id}`,
          label: step.provider.name,
          status: "fixed",
          detail: "connection restored",
        });
    }
  }
  return steps;
}

export { ensureZaicodeRouterKey, findZaicodeRouterKey, proposeZaicodeRouterKeyCleanup } from "./zaicodeRouterCredentials.js";
export type { ZaicodeRouterKeyEntry, ZaicodeRouterKeyCleanupCandidate } from "./zaicodeRouterCredentials.js";

export async function addZaicodeFreeKeyProvider(
  call: ZaicodeRouterCaller,
  providerId: string,
  apiKey: string,
): Promise<{ ok: boolean; message: string; added: number }> {
  const provider = findZaicodeFreeProvider(providerId);
  if (!provider) return { ok: false, message: `Unknown provider: ${providerId}`, added: 0 };
  const key = apiKey.trim();
  if (!key) return { ok: false, message: "Paste the key first.", added: 0 };
  const state = await readZaicodeRouterState(call);
  const node = state.nodes.find((candidate) => candidate.prefix === provider.prefix);
  const nodeId = node?.id ?? (await createNode(call, provider));
  const connectionId = await createConnection(call, nodeId, `${provider.name} key`, key);
  const test = await call({ method: "POST", path: `/api/providers/${connectionId}/test` });
  const valid = (test.data as { valid?: boolean; error?: string } | null)?.valid;
  if (test.ok && valid === false) {
    await call({ method: "DELETE", path: `/api/providers/${connectionId}` });
    return {
      ok: false,
      message: `${provider.name} refused the key: ${(test.data as { error?: string }).error ?? "invalid"}`,
      added: 0,
    };
  }
  return { ok: true, message: `${provider.name}: key saved`, added: 0 };
}

/**
 * SRC-061: 9router's Token Saver, on by default where it cannot hurt the work.
 *
 * - RTK compresses tool output (git, grep, ls, logs) before the model reads it;
 *   9router itself ships it on from 0.5.91.
 * - Caveman "lite" asks for terse answers that keep grammar and full sentences
 *   and only drop filler; its own rules keep security warnings, irreversible
 *   actions, code and error strings exact.
 * - Ponytail ("lazy senior dev") is left alone: it changes WHAT gets built
 *   (minimal code, YAGNI), which is a product decision, not compression.
 * - Headroom needs a separate service; it stays as the operator set it.
 *
 * Applied once per ZAICODE_TOKEN_SAVER_VERSION: afterwards whatever the
 * operator sets in 9router's Token Saver page is theirs. Nothing is switched
 * off here, and a Caveman level the operator already chose is kept.
 */
export const ZAICODE_TOKEN_SAVER_VERSION = 1;

export function zaicodeTokenSaverPatch(
  current: Record<string, unknown> | null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (current?.rtkEnabled !== true) patch.rtkEnabled = true;
  if (current?.cavemanEnabled !== true) {
    patch.cavemanEnabled = true;
    patch.cavemanLevel = "lite";
  }
  return patch;
}

export async function applyZaicodeTokenSaverDefaults(
  call: ZaicodeRouterCaller,
  appliedVersion: number,
): Promise<{ step: ZaicodeSetupStep; appliedVersion: number }> {
  if (appliedVersion >= ZAICODE_TOKEN_SAVER_VERSION) {
    return {
      step: {
        id: "token-saver",
        label: "Token saver",
        status: "ok",
        detail: "set up before; your own choices in 9router are kept",
      },
      appliedVersion,
    };
  }
  const read = await call({ method: "GET", path: "/api/settings" });
  const current =
    read.ok && read.data && typeof read.data === "object"
      ? (read.data as Record<string, unknown>)
      : null;
  const patch = zaicodeTokenSaverPatch(current);
  if (Object.keys(patch).length === 0) {
    return {
      step: {
        id: "token-saver",
        label: "Token saver",
        status: "ok",
        detail: "RTK and Caveman already on",
      },
      appliedVersion: ZAICODE_TOKEN_SAVER_VERSION,
    };
  }
  const saved = await call({ method: "PATCH", path: "/api/settings", body: patch });
  if (!saved.ok) {
    return {
      // Optional: an older 9router without Token Saver must not fail the whole setup.
      step: {
        id: "token-saver",
        label: "Token saver",
        status: "skipped",
        detail: `this 9router did not take the settings (${saved.status}); set them in its Token Saver page`,
      },
      appliedVersion,
    };
  }
  const turned = [
    patch.rtkEnabled ? "RTK (tool output)" : null,
    patch.cavemanEnabled ? "Caveman lite (terse answers)" : null,
  ].filter(Boolean);
  return {
    step: {
      id: "token-saver",
      label: "Token saver",
      status: "fixed",
      detail: `switched on: ${turned.join(", ")}`,
    },
    appliedVersion: ZAICODE_TOKEN_SAVER_VERSION,
  };
}
