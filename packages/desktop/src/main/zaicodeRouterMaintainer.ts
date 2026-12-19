import {
  discoverZaicodeRouterModels,
  type ZaicodeProviderModelCheck,
} from "./zaicodeRouterModelDiscovery.js";
import {
  list,
  readZaicodeRouterState,
  type ZaicodeRouterCaller,
} from "./zaicodeRouterState.js";

export interface ZaicodeFreeScanMemory {
  /** Previously discovered free model IDs, including legacy scanner records. */
  added: string[];
  lastScanAt: number | null;
  /** Consecutive successful provider listings in which an automatic model was absent. */
  missing?: Record<string, number>;
  /** Bounded direct-call evidence; failures lower a model without deleting it on a transient error. */
  health?: Record<
    string,
    {
      ok: number;
      failed: number;
      lastCheckedAt: number;
      lastMs: number | null;
      lastError: string | null;
    }
  >;
  /** Consecutive direct responses that explicitly say the model does not exist. */
  notFound?: Record<string, number>;
  /** A retired model is retried after this time, without re-adding it first. */
  retryAfter?: Record<string, number>;
  /** Provider-published context/tool capability, used only as a tie-breaker. */
  capability?: Record<string, number>;
  /** Scanner removal; unlike an operator removal, a future valid listing can restore it. */
  retired?: string[];
  /** Custom catalogue entries created by maintenance, distinct from user-owned entries. */
  catalogued?: string[];
}

export type ZaicodeJsonFetcher = (url: string) => Promise<unknown>;

export async function checkZaicodeRouterModels(
  call: ZaicodeRouterCaller,
  fetchJson: ZaicodeJsonFetcher,
  now: number,
) {
  const state = await readZaicodeRouterState(call);
  const discovery = await discoverZaicodeRouterModels(call, fetchJson, state);
  return {
    providers: discovery.providers,
    checked: discovery.providers.filter((provider) => provider.status === "reachable").length,
    errors: discovery.errors,
    checkedAt: now,
    tokensGenerated: 0 as const,
  };
}

/**
 * The free-model scan: every free provider wired into 9router lists its
 * models (keyless ones from their public list, keyed ones through 9router
 * with the operator's key). Report new free models without editing combos.
 */
export async function scanZaicodeFreeModels(
  call: ZaicodeRouterCaller,
  fetchJson: ZaicodeJsonFetcher,
  memory: ZaicodeFreeScanMemory,
  now: number,
): Promise<{
  added: { id: string; provider: string }[];
  choices: { id: string; provider: string }[];
  removed: string[];
  checked: number;
  providers: ZaicodeProviderModelCheck[];
  memory: ZaicodeFreeScanMemory;
  errors: string[];
}> {
  const state = await readZaicodeRouterState(call);
  const discovery = await discoverZaicodeRouterModels(call, fetchJson, state);
  const errors = [...discovery.errors];
  const found: { id: string; provider: string }[] = [];
  const choices: typeof found = [];
  const missing = { ...memory.missing };
  const retired = new Set(memory.retired ?? []);
  const catalogued = new Set(memory.catalogued ?? []);
  const confirmedAbsent = new Set<string>();
  const knownCatalogue = await call({ method: "GET", path: "/api/models" });
  const knownRows = list<{ routedModel?: string; fullModel?: string }>(
    knownCatalogue.data,
    "models",
  );
  const knownIds = new Set(
    knownRows
      .map((row) => row.routedModel ?? row.fullModel)
      .filter((id): id is string => typeof id === "string"),
  );
  for (const listing of discovery.listings) {
    const listed = new Set(listing.supportedIds.map((id) => `${listing.prefix}/${id}`));
    const free = new Set(listing.free.map((id) => `${listing.prefix}/${id}`));
    for (const id of free) {
      const entry = { id, provider: listing.provider };
      found.push(entry);
      if (listing.anonymous && listing.complete && /^[\w./:~-]+$/.test(id)) choices.push(entry);
    }
    // 成功的完整目录才能累计缺失；429、鉴权失败和静态回退不是模型死亡证据。
    const candidates = new Set([...catalogued, ...memory.added]);
    for (const model of [...candidates].filter((id) => id.startsWith(`${listing.prefix}/`))) {
      if (!listing.complete) continue;
      if (listed.has(model)) missing[model] = 0;
      else if (memory.lastScanAt !== now) {
        missing[model] = Math.min(3, (missing[model] ?? 0) + 1);
        if (missing[model] >= 2) confirmedAbsent.add(model);
      }
    }
    for (const row of listing.rows) {
      const id = `${listing.prefix}/${row.id}`;
      if (knownIds.has(id)) continue;
      const saved = await call({
        method: "POST",
        path: "/api/models/custom",
        body: {
          providerAlias: listing.prefix,
          id: row.id,
          type: "llm",
          name: typeof row.name === "string" ? row.name : row.id,
        },
      });
      if (saved.ok) {
        knownIds.add(id);
        catalogued.add(id);
      } else errors.push(`${id}: catalogue save failed (${saved.message || saved.status})`);
    }
  }
  // T51：发现记录属于扫描器，9router 组合属于用户，扫描不得改写组合。
  const seen = new Set(memory.added);
  const fresh = new Set(found.map(entry => entry.id).filter(id => !seen.has(id) || retired.has(id)));
  const removed: string[] = [];
  for (const id of confirmedAbsent) {
    retired.add(id);
    if (!catalogued.has(id)) continue;
    const split = id.indexOf("/");
    const deleted = await call({
      method: "DELETE",
      path: `/api/models/custom?providerAlias=${encodeURIComponent(id.slice(0, split))}&id=${encodeURIComponent(id.slice(split + 1))}&type=llm`,
    });
    if (deleted.ok) {
      catalogued.delete(id);
      removed.push(id);
    }
    else errors.push(`${id}: catalogue removal failed (${deleted.message || deleted.status})`);
  }
  for (const model of fresh) retired.delete(model);
  return {
    added: found.filter((entry) => fresh.has(entry.id) && !confirmedAbsent.has(entry.id)),
    choices,
    removed: [...new Set(removed)],
    checked: discovery.providers.filter((provider) => provider.status === "reachable").length,
    providers: discovery.providers,
    memory: {
      ...memory,
      added: [...new Set([...memory.added, ...fresh])],
      missing,
      retired: [...retired],
      catalogued: [...catalogued],
      lastScanAt: now,
    },
    errors,
  };
}
