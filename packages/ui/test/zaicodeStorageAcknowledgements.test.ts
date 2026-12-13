import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { mock, test, type TestContext } from "node:test";
import { act, createElement } from "react";
import createReconciler from "react-reconciler";
import { Emitter } from "@zcode/rpc";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import { SqliteSessionStore } from "../../../apps/zcode-cli/packages/adapters/src/storage/session-store/sqlite-session-store.js";
import { ZCodeProtocolAgentServer } from "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.js";
import { createZCodeAgentService } from "../../services/src/zcode-agent/zcodeAgentService.js";
import { ZCodeAgentProcessManager } from "../../services/src/zcode-agent/zcodeAgentProcessManager.js";
import { ZCodeProtocolClient } from "../../services/src/zcode-agent/zcodeProtocolClient.js";
import { getDataBaseDir, setDataBaseDir } from "../../services/src/paths.js";

// Runnable directly, or by the existing test/*.test.ts suite without global mock flags.
if (!process.execArgv.includes("--experimental-test-module-mocks")) {
  test("storage acknowledgements through production server, client, service and React UI", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      "--import", "tsx", "--experimental-test-module-mocks", "--test", "--test-reporter=tap", import.meta.filename,
    ], { windowsHide: true, cwd: join(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const count = result.stdout.match(/# tests (\d+)/);
    assert.ok(count && Number(count[1]) >= 34, "Inner production controls must actually execute");
  });
} else {
  await registerProductionTests();
}

type HostNode = {
  type: string;
  props: Record<string, any>;
  children: HostNode[];
  text?: string;
};

// An in-memory React host: real hooks/effects/event closures, no browser or user input.
// This verifies rendered acknowledgement state, not CSS layout or desktop acceptance.
function createHost() {
  const context = {};
  let priority = 0;
  const append = (parent: HostNode, child: HostNode) => {
    parent.children = parent.children.filter((existing) => existing !== child);
    parent.children.push(child);
  };
  const remove = (parent: HostNode, child: HostNode) => {
    parent.children = parent.children.filter((existing) => existing !== child);
  };
  const insert = (parent: HostNode, child: HostNode, before: HostNode) => {
    remove(parent, child);
    parent.children.splice(parent.children.indexOf(before), 0, child);
  };
  const renderer = createReconciler({
    supportsMutation: true, supportsPersistence: false, supportsHydration: false,
    isPrimaryRenderer: true, supportsMicrotasks: true, scheduleMicrotask: queueMicrotask,
    getRootHostContext: () => context, getChildHostContext: () => context,
    getPublicInstance: (node: HostNode) => node,
    prepareForCommit: () => null, resetAfterCommit() {},
    createInstance: (type: string, props: HostNode["props"]) => ({ type, props, children: [] }),
    createTextInstance: (text: string) => ({ type: "#text", text, props: {}, children: [] }),
    shouldSetTextContent: () => false, finalizeInitialChildren: () => false,
    appendInitialChild: append, appendChild: append, appendChildToContainer: append,
    removeChild: remove, removeChildFromContainer: remove,
    insertBefore: insert, insertInContainerBefore: insert,
    clearContainer: (node: HostNode) => { node.children = []; },
    commitUpdate: (node: HostNode, _type: string, _old: unknown, props: HostNode["props"]) => {
      node.props = props;
    },
    commitTextUpdate: (node: HostNode, _old: string, text: string) => { node.text = text; },
    resetTextContent: (node: HostNode) => { node.children = []; },
    detachDeletedInstance() {}, scheduleTimeout: setTimeout, cancelTimeout: clearTimeout,
    noTimeout: -1, setCurrentUpdatePriority: (value: number) => { priority = value; },
    getCurrentUpdatePriority: () => priority, resolveUpdatePriority: () => priority || 32,
    maySuspendCommit: () => false, maySuspendCommitOnUpdate: () => false,
    maySuspendCommitInSyncRender: () => false, preloadInstance: () => true,
    startSuspendingCommit() {}, suspendInstance() {}, waitForCommitToBeReady: () => null,
    shouldAttemptEagerTransition: () => false, trackSchedulerEvent() {},
    resolveEventType: () => null, resolveEventTimeStamp: () => -1,
  });
  const tree: HostNode = { type: "root", props: {}, children: [] };
  const fail = (error: Error) => { throw error; };
  const root = renderer.createContainer(tree, 1, null, false, null, "", fail, fail, fail, () => {});
  return {
    tree,
    async render(element: ReturnType<typeof createElement> | null) {
      await act(async () => { renderer.updateContainer(element, root, null, () => {}); });
    },
  };
}

function nodes(root: HostNode): HostNode[] {
  return [root, ...root.children.flatMap(nodes)];
}
function text(root: HostNode): string {
  return root.text ?? root.children.map(text).join("");
}

async function registerProductionTests() {
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: { documentElement: { lang: "", dir: "" } },
  });
  let services: ReturnType<typeof createZCodeAgentService>;
  let toasts: string[] = [];
  mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url).href, {
    namedExports: { useBaseWorkspaceServices: () => ({ zcodeAgentService: services }) },
  });
  mock.module(new URL("../src/components/ui/toast.tsx", import.meta.url).href, {
    namedExports: { toast: (message: string) => { toasts.push(message); } },
  });
  mock.module(new URL("../src/components/ui/button.tsx", import.meta.url).href, {
    namedExports: { Button: (props: Record<string, unknown>) => createElement("button", props) },
  });
  mock.module(new URL("../src/components/ui/switch.tsx", import.meta.url).href, {
    namedExports: { Switch: (props: Record<string, unknown>) => createElement("input", props) },
  });
  const { ZaicodeStorageSettingsSection } = await import("../src/settings/ZaicodeStorageSettingsSection.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");

  const cleanup = {
    status: "completed" as const, deletedSessions: 2, remainingEligible: 0,
    remainingEligibleKnown: true, cursorPersisted: true,
    preservedActive: 3, durationMs: 4,
  };
  const optimize = { beforeBytes: 4096, afterBytes: 1024, reclaimedBytes: 3072, vacuumed: true, walBusy: 0 };

  async function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "zcode-t511-ui-"));
    const previousBase = getDataBaseDir();
    setDataBaseDir(root);
    toasts = [];
    const store = new SqliteSessionStore({ dbPath: join(root, "fixture.sqlite") });
    await store.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: false });
    const server = new ZCodeProtocolAgentServer({
      cwd: root, sessionStore: store,
      createZCodeApp: () => { throw new Error("Fixture must not start model/session work"); },
    });
    await setImmediate(); // Let the disabled startup pass settle before injecting acknowledgements.
    const messages = new Emitter<ZCodeProtocolMessage>();
    const closes = new Emitter<{ reason?: string }>();
    let rawResponse: unknown;
    let useRawResponse = false;
    const client = new ZCodeProtocolClient({
      kind: "memory", onMessage: messages.event, onClose: closes.event,
      async send(message) {
        assert.ok("id" in message && "method" in message);
        const response = useRawResponse
          ? { id: message.id, result: rawResponse }
          : await server.handleMessage(message);
        assert.ok(response);
        messages.fire(response);
      },
      dispose() {},
    });
    const carrier = mock.method(ZCodeAgentProcessManager.prototype, "getClient", async () => client);
    services = createZCodeAgentService({
      commandResolver: async () => { throw new Error("Fixture must not spawn a real CLI"); },
    });
    const service = services;
    const host = createHost();
    t.after(async () => {
      await host.render(null);
      await service.disposeAllAndWait();
      carrier.mock.restore();
      client.dispose();
      messages.dispose();
      closes.dispose();
      await server.shutdown();
      server.disposeProjections();
      store.close();
      setDataBaseDir(previousBase);
      rmSync(root, { recursive: true, force: true });
    });
    return {
      store, service, server, tree: host.tree,
      raw(value: unknown) { useRawResponse = true; rawResponse = value; },
      async mount() {
        await host.render(createElement(ZCodeIntlProvider, { initialLocale: "en-US" },
          createElement(ZaicodeStorageSettingsSection)));
      },
      async click(label: string) {
        const button = nodes(host.tree).find((node) => node.type === "button" && text(node) === label);
        assert.ok(button, `Missing button: ${label}`);
        assert.notEqual(button.props.disabled, true, `${label} is enabled`);
        await act(async () => { button.props.onClick(); });
      },
      notice() {
        const message = toasts.at(-1);
        assert.ok(message, "Action must emit a notice");
        assert.doesNotMatch(message, /\{[^{}]*,\s*select\s*,/, "Notice must not expose unresolved ICU select syntax");
        const banner = nodes(host.tree).find((node) => node.type === "div" &&
          node.children.some((child) => child.type === "span" && text(child) === message));
        assert.ok(banner, "Persistent banner matches toast");
        return { message, banner };
      },
    };
  }

  for (const status of ["disabled", "skipped_active_work", "failed"] as const) {
    test(`cleanup ${status} stays truthful through store/server/client/service/React`, async (t) => {
      const f = await fixture(t);
      const result = { ...cleanup, status, deletedSessions: 0, error: "fixture diagnostic" };
      t.mock.method(f.store, "runCleanupPass", async () => result);
      assert.deepEqual(await f.service.cleanStorageNow(), result);
      await f.mount();
      await f.click("Clean Now");
      const notice = f.notice();
      assert.doesNotMatch(notice.message, /Cleaned|freed|pass completed/i);
      assert.match(notice.message, status === "failed" ? /fixture diagnostic/ : /disabled|skipped/i);
      assert.doesNotMatch(notice.banner.props.className, /text-emerald|text-success/);
      assert.equal(notice.banner.props.role, status === "failed" ? "alert" : "status");
    });
  }

  test("Never retains an aged real row and never announces successful deletion", async (t) => {
    const f = await fixture(t);
    const old = Date.now() - 86_400_000;
    await f.store.createSession({
      id: "sess_t511_ui_never" as never, projectID: "project_t511_ui" as never,
      slug: "never", title: "Never fixture", directory: tmpdir(), version: "1",
      time: { created: old, updated: old },
    });
    await f.store.setStorageRetentionConfig({ retentionMinutes: 30 });
    await f.mount();
    await f.click("Custom…");
    const input = nodes(f.tree).find((node) => node.type === "input" && node.props.type === "number");
    assert.ok(input, "Custom retention input must exist");
    assert.equal(input.props.min, "0", "Never=0 must satisfy the input minimum");
    await act(async () => { input.props.onChange({ target: { value: "0" } }); });
    await f.click("Apply");
    assert.equal((await f.service.getStorageStatus()).config.retentionMinutes, 0);
    await f.click("Clean Now");
    assert.match(f.notice().message, /disabled|Never/i);
    assert.doesNotMatch(f.notice().message, /Cleaned|freed|pass completed/i);
    assert.ok(await f.store.getSession("sess_t511_ui_never" as never));
  });

  test("manual cleanup policy remains disabled through actual maintenance owners", async (t) => {
    const f = await fixture(t);
    await f.store.setStorageRetentionConfig({ retentionMinutes: 30, allowManualCleanup: false });
    const result = await f.service.cleanStorageNow();
    assert.equal(result.status, "disabled");
    assert.equal(result.deletedSessions, 0);
  });

  for (const known of [undefined, false, true]) {
    test(`completed cleanup remainingEligibleKnown=${known} never infers physical shrink`, async (t) => {
      const f = await fixture(t);
      t.mock.method(f.store, "runCleanupPass", async () => ({ ...cleanup, remainingEligibleKnown: known }));
      await f.mount();
      await f.click("Clean Now");
      const notice = f.notice();
      assert.match(notice.message, /2/);
      assert.match(notice.message, /4ms/, "Successful cleanup notice must include measured duration");
      assert.match(notice.message, known === true ? /remaining eligible: 0/i : /remaining eligible: unknown/i);
      assert.match(notice.message, /physical.*unknown/i);
      assert.doesNotMatch(notice.message, /0 B freed/i);
      assert.equal(notice.banner.props.role, "status");
    });
  }

  test("cleanup cursor persistence failure remains visible after successful status refresh", async (t) => {
    const f = await fixture(t);
    t.mock.method(f.store, "runCleanupPass", async () => ({ ...cleanup, cursorPersisted: false }));
    await f.mount();
    await f.click("Clean Now");
    assert.match(f.notice().message, /cursor.*not.*saved|cursor.*not.*persist/i);
    assert.equal((await f.service.cleanStorageNow()).cursorPersisted, false);
  });

  for (const measurement of [0, 1024]) {
    test(`cleanup preserves measured physical bytes ${measurement}`, async (t) => {
      const f = await fixture(t);
      t.mock.method(f.store, "runCleanupPass", async () => ({ ...cleanup, reclaimedBytes: measurement }));
      await f.mount();
      await f.click("Clean Now");
      assert.match(f.notice().message, measurement ? /1\.0 KB/ : /0 B/);
    });
  }

  for (const result of [
    { ...optimize, vacuumed: false, walBusy: 1 },
    { ...optimize, vacuumed: false, walBusy: 0 },
    { ...optimize, vacuumed: true, walBusy: 1 },
  ]) {
    test(`optimize vacuumed=${result.vacuumed} walBusy=${result.walBusy} never claims shrink`, async (t) => {
      const f = await fixture(t);
      t.mock.method(f.store, "optimizeDatabase", async () => result);
      assert.deepEqual(await f.service.optimizeStorage(), result);
      await f.mount();
      await f.click("Optimize Database");
      const notice = f.notice();
      assert.doesNotMatch(notice.message, /Database optimized|disk space freed/i);
      assert.match(notice.message, result.walBusy ? /busy/i : /VACUUM.*not/i);
      assert.equal(notice.banner.props.role, "status");
      assert.doesNotMatch(notice.banner.props.className, /text-emerald|text-success/);
    });
  }

  test("confirmed VACUUM reports measured physical shrink only", async (t) => {
    const f = await fixture(t);
    t.mock.method(f.store, "optimizeDatabase", async () => optimize);
    await f.mount();
    await f.click("Optimize Database");
    assert.match(f.notice().message, /Database optimized/);
    assert.match(f.notice().message, /3\.0 KB/);
  });

  test("confirmed VACUUM without reclaimed bytes does not promise shrink", async (t) => {
    const f = await fixture(t);
    t.mock.method(f.store, "optimizeDatabase", async () => ({
      ...optimize, afterBytes: optimize.beforeBytes, reclaimedBytes: 0,
    }));
    await f.mount();
    await f.click("Optimize Database");
    assert.match(f.notice().message, /no physical.*reclaimed|no disk.*reclaimed/i);
  });

  for (const method of ["runCleanupPass", "optimizeDatabase"] as const) {
    test(`${method} exception stays an error after a successful status refresh`, async (t) => {
      const f = await fixture(t);
      t.mock.method(f.store, method, async () => { throw new Error("fixture maintenance failure"); });
      await f.mount();
      await f.click(method === "runCleanupPass" ? "Clean Now" : "Optimize Database");
      assert.match(f.notice().message, /fixture maintenance failure/);
      assert.equal(f.notice().banner.props.role, "alert");
      await f.click("Refresh");
      assert.equal(f.notice().banner.props.role, "alert");
    });
  }

  for (const value of [null, { ...cleanup, status: "future" }, { ...cleanup, status: undefined },
    { ...cleanup, deletedSessions: -1 }, { ...cleanup, reclaimedBytes: Number.NaN },
    { ...cleanup, remainingEligibleKnown: "yes" }]) {
    test(`malformed cleanup result rejected by production command and service: ${JSON.stringify(value)}`, async (t) => {
      const f = await fixture(t);
      // 只在畸形结果验证中替换协调器输出；null 直接进 runCleanupPass 会被捕获成合法 failed 结果。
      const coordinator = (f.server as unknown as {
        storageCoordinator?: {
          triggerScan: (options?: { forceAllEligible?: boolean }) => Promise<unknown>;
        };
      }).storageCoordinator;
      assert.ok(coordinator, "Production storage coordinator must exist");
      const scan = t.mock.method(coordinator, "triggerScan", async () => value);
      const response = await f.server.handleMessage({ id: 100, method: zcodeProtocolMethods.storageCleanNow, params: {} });
      assert.equal(scan.mock.callCount(), 1, "Malformed result must reach the production command boundary");
      assert.ok(response && "error" in response, "Server must not acknowledge malformed cleanup");
      f.raw(value);
      await assert.rejects(f.service.cleanStorageNow(), /./, "Service must validate an older/different host");
    });
  }

  for (const value of [
    { beforeBytes: 4096, afterBytes: 1024, reclaimedBytes: 3072 },
    { ...optimize, status: "failed", error: "host failed" },
    { ...optimize, walBusy: -1 }, { ...optimize, vacuumed: "yes" },
    { ...optimize, reclaimedBytes: Number.POSITIVE_INFINITY },
    { ...optimize, reclaimedBytes: 8192 },
  ]) {
    test(`incompatible optimize host cannot claim shrink: ${JSON.stringify(value)}`, async (t) => {
      const f = await fixture(t);
      t.mock.method(f.store, "optimizeDatabase", async () => value as never);
      const response = await f.server.handleMessage({ id: 101, method: zcodeProtocolMethods.storageOptimize, params: {} });
      assert.ok(response && "error" in response, "Server must not acknowledge malformed optimization");
      f.raw(value);
      await assert.rejects(f.service.optimizeStorage(), /./, "Service must reject incompatible host shape");
    });
  }

  for (const known of [undefined, false, true]) {
    test(`eligibility count known=${known} projects knowledge, DB/WAL/SHM together`, async (t) => {
      const f = await fixture(t);
      const stats = await f.store.getDatabaseStorageStats();
      t.mock.method(f.store, "getDatabaseStorageStats", async () => ({ ...stats, eligibleSessions: 9, eligibleSessionsKnown: known }));
      await f.mount();
      const candidates = nodes(f.tree).find((node) => node.type === "div" &&
        node.children.some((child) => text(child) === "Cleanup Candidates"));
      assert.ok(candidates);
      assert.match(text(candidates), known === true ? /9/ : /unknown/i);
      assert.match(text(f.tree), /WAL:/);
      assert.match(text(f.tree), /SHM:/);
    });
  }

  test("storage config request validation rejects unsafe values before mutation", async (t) => {
    const f = await fixture(t);
    const setter = t.mock.method(f.store, "setStorageRetentionConfig");
    for (const invalid of [{ retentionMinutes: 1.5 }, { retentionMinutes: -1 },
      { autoCleanupEnabled: "false" }, { allowManualCleanup: "yes" }, { unexpected: true }]) {
      const response = await f.server.handleMessage({
        id: 102, method: zcodeProtocolMethods.storageUpdateConfig, params: invalid,
      });
      assert.ok(response && "error" in response, "Malformed config must be refused");
    }
    assert.equal(setter.mock.callCount(), 0);
  });
}
