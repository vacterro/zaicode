import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setDataBaseDir } from "../src/paths.js";
import { createZCodeAgentConnectionScope } from "../src/zcode-agent/zcodeAgentConnectionScope.js";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";

test("clock calibration leaves a cold workspace cold while command recovery can start it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zcode-clock-probe-"));
  setDataBaseDir(root);
  const service = createZCodeAgentService();
  const scope = createZCodeAgentConnectionScope(service, {
    connectionId: "test-clock-probe",
    clientMode: "desktop-continuous",
    role: "trusted-host-relay",
  });
  t.after(async () => {
    await scope.dispose();
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await rm(root, { force: true, recursive: true });
  });

  const startupError = new Error("would start the workspace runtime");
  const startup = t.mock.method(ZCodeAgentProcessManager.prototype, "getClient", async () => {
    throw startupError;
  });

  const probe = { sessionId: null, commandId: "ttft-clock-probe" };
  assert.deepEqual(await scope.service.queryConversationCommandsV4({
    workspacePath: root,
    clock: true,
    commands: [probe],
  }), { results: [{ key: probe, result: "unknown" }] });
  assert.equal(startup.mock.callCount(), 0);

  await assert.rejects(scope.service.queryConversationCommandsV4({
    workspacePath: root,
    commands: [{ sessionId: "session-a", commandId: "recover-command" }],
  }), startupError);
  assert.equal(startup.mock.callCount(), 1);
});
