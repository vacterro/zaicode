import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel) => readFileSync(new URL("../src/zcode-protocol-v4/" + rel, import.meta.url), "utf8");
const readBridge = () => readFileSync(new URL("../src/zcode-protocol/v4-bridge.ts", import.meta.url), "utf8");
const gateway = read("v4-gateway.ts");
const host = read("v4-gateway-host.ts");
const publisher = read("conversation-topic-publisher.ts");
const bridge = readBridge();

// T-475 source contract. String contains(): no regex escaping, no workspace
// dependencies, so the same oracle runs against the pre-fix subject bytes.
function need(haystack, needle, why) {
  assert.ok(haystack.includes(needle), why + " -- missing: " + needle);
}

test("T-475 source contract: bounded branch-safe view, no provisional actions, full rebuild", () => {
  need(host, "readPersistedSessionTail?(sessionId: string): Promise<MessageWithParts[] | null>;", "cold-open host hook");
  need(gateway, 'import type { PersistedEventsLoadResult, V4GatewayHost } from "./v4-gateway-host.js";', "gateway uses the host contract");
  need(gateway, 'export type { PersistedEventsLoadResult, V4GatewayHost } from "./v4-gateway-host.js";', "public host contract remains compatible");
  need(gateway, "viewOnly ? undefined : params.base", "provisional view must not resume a base");
  need(gateway, "hydratePublisher(sessionId, persistedMessages, true)", "AGENT_READY force-rebuild");
  need(bridge, "limit: PROTOCOL_V4_LIMITS.snapshotTailWindowRows", "bounded tail read");
  need(bridge, "before.revert?.targetMessageID", "pre-read rewind guard");
  need(bridge, "after.revert?.targetMessageID", "post-read rewind guard");
  need(publisher, "subscription.resyncRequired || subscription.viewOnly", "provisional view buffers no delta");
  need(publisher, "getWireSnapshotForProfile(profile, undefined, !subscription.viewOnly)", "no row actions before AGENT_READY");
  need(publisher, "subscription.viewOnly = false", "rehydrate clears the provisional flag");
});
