import assert from "node:assert/strict";
import test from "node:test";
import { zcodePluginsListParamsSchema } from "../src/zcode-protocol/index.js";

test("T-836: plugin list protocol accepts user and workspace configScope and rejects scrubbed tokens", () => {
  const workspace = { workspacePath: "C:\\work\\demo", workspaceKey: "local:C:\\work\\demo" };
  assert.equal(zcodePluginsListParamsSchema.safeParse({ workspace, configScope: "user" }).success, true);
  assert.equal(zcodePluginsListParamsSchema.safeParse({ workspace, configScope: "workspace" }).success, true);
  assert.equal(zcodePluginsListParamsSchema.safeParse({ workspace }).success, true);
  const bad = zcodePluginsListParamsSchema.safeParse({ workspace, configScope: "xxxx" });
  assert.equal(bad.success, false);
});
