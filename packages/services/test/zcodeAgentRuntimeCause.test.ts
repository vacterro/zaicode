import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ZCodeAgentRuntimeLifecycleEvent } from "../src/zcode-agent/zcodeAgent.js";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";
import { setDataBaseDir } from "../src/paths.js";

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// T52: a turn in flight on a runtime that dies gets no terminal, so the lifecycle event that
// reports the death must say why: the queue treats a close as a worker crash and the app's own
// shutdown as no crash at all.
test("T52: a killed agent runtime is reported unavailable as a protocol close, a shutdown as a dispose", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-runtime-cause-"));
  setDataBaseDir(dir);
  const workspacePath = join(dir, "project");
  mkdirSync(workspacePath);
  const pidFile = join(dir, "worker.pid");
  writeFileSync(
    join(dir, "worker.cjs"),
    `require("node:fs").writeFileSync(process.argv[2], String(process.pid));
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {});
`,
  );
  const agent = new ZCodeAgentProcessManager({
    commandResolver: () => ({ command: process.execPath, args: [join(dir, "worker.cjs"), pidFile] }),
  });
  const events: ZCodeAgentRuntimeLifecycleEvent[] = [];
  const subscription = agent.onRuntimeLifecycle((event) => events.push(event));
  t.after(async () => {
    subscription.dispose();
    await agent.disposeAllAndWait();
    setDataBaseDir(null);
    rmSync(dir, { recursive: true, force: true });
  });
  const turn = () => agent.getClient({ workspacePath }).catch((error: unknown) => error);

  const first = turn();
  await until(() => existsSync(pidFile) && events.some((event) => event.state === "available"), 20_000, "runtime 1");
  process.kill(Number(readFileSync(pidFile, "utf8")));
  await until(() => events.some((event) => event.state === "unavailable"), 20_000, "runtime 1 death");
  await first;
  const death = events.find((event) => event.state === "unavailable")!;
  assert.equal(death.cause, "protocol-close");
  assert.equal(death.workspaceKey, workspacePath);

  rmSync(pidFile);
  void turn();
  await until(() => events.filter((event) => event.state === "available").length === 2, 20_000, "runtime 2");
  await agent.disposeAllAndWait();
  const shutdown = events.filter((event) => event.state === "unavailable");
  assert.equal(shutdown.length, 2);
  assert.equal(shutdown[1]!.cause, "manager-dispose");
});
