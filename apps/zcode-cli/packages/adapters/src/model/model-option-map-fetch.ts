import type {
  CompiledModelOptionMaps,
  JsonObject,
  ModelOptionValues,
} from "@zcode/model-option-map";
import {
  applyProviderRequestCompatibility,
  type ProviderRequestFacts,
} from "./provider-request-compatibility.js";

type ProviderFetch = typeof globalThis.fetch;

export interface RawRequestBodyCapture {
  body?: JsonObject;
}

export interface ProviderRequestCompatibilityLogger {
  warn(message: string, meta?: unknown): void;
}

export function createModelOptionMapFetch(input: {
  readonly capture?: RawRequestBodyCapture;
  readonly fetch: ProviderFetch;
  readonly maps: CompiledModelOptionMaps;
  readonly values: ModelOptionValues;
  /** T-589: the provider/transport that will actually receive this body. */
  readonly facts?: ProviderRequestFacts;
  readonly logger?: ProviderRequestCompatibilityLogger;
}): ProviderFetch {
  return async (request, init) => {
    const bodyText = await readRequestBody(request, init);
    if (bodyText === undefined) return input.fetch(request, init);
    const body = parseJsonObject(bodyText);
    const patched = input.maps.apply(body, input.values);
    // T-589: declarative maps can be overlaid by wildcard or future rules; the
    // strict provider gets the last word immediately before serialization.
    const compatible = input.facts
      ? applyProviderRequestCompatibility(patched, input.facts)
      : { body: patched, removed: [] as readonly string[] };
    if (compatible.removed.length > 0 && input.facts) {
      input.logger?.warn("Model request dropped parameters the provider does not document", {
        providerId: input.facts.providerId,
        providerKind: input.facts.providerKind,
        modelId: input.facts.modelId,
        parameters: compatible.removed,
      });
    }
    if (input.capture) input.capture.body = compatible.body;
    const patchedBody = JSON.stringify(compatible.body);
    if (request instanceof Request) {
      return input.fetch(new Request(request, { ...init, body: patchedBody }));
    }
    return input.fetch(request, { ...init, body: patchedBody });
  };
}

async function readRequestBody(
  request: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  // Option Map 是 reasoning/max-output 的唯一请求字段权威。若 SDK 改成非文本 Body 却静默
  // 跳过 Patch，请求仍会发出但丢失两个 Option；因此有 Body 时必须 fail-closed。
  if (init?.body !== undefined && init.body !== null) {
    throw new Error("Model option maps require a JSON text request body.");
  }
  if (request instanceof Request) return request.clone().text();
  return undefined;
}

function parseJsonObject(body: string): JsonObject {
  const parsed: unknown = JSON.parse(body);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Model option maps require a JSON object request body.");
  }
  return parsed as JsonObject;
}
