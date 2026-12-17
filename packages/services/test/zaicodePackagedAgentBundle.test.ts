import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveDefaultZCodeAgentCommand } from "../src/zcode-agent/zcodeAgentProcessManager.js";

/**
 * The operator's live install sits inside the checkout
 * (zcode/packages/desktop/dist/win-unpacked). A packaged app must run the agent
 * bundle it was built and gated with (resources/glm/zcode.cjs), never the
 * checkout's apps/zcode-cli dist that walking up from cwd also finds: that file
 * is whatever the last unrelated build left there (2026-12-17: RC 630ebcd8 ran a
 * 05:01 dev bundle without its own queue fix).
 */

type ProcessWithResources = NodeJS.Process & { resourcesPath?: string };

function touch(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "// test bundle\n");
}

function withPackagedLayout(
  options: { packagedBundle: boolean; resourcesPath: boolean },
  run: (paths: { root: string; workspaceDist: string; packagedBundle: string }) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "zaicode-packaged-agent-"));
  const workspaceDist = join(root, "apps", "zcode-cli", "packages", "cli", "dist", "zcode.cjs");
  const resources = join(root, "packages", "desktop", "dist", "win-unpacked", "resources");
  const packagedBundle = join(resources, "glm", "zcode.cjs");
  touch(workspaceDist);
  if (options.packagedBundle) touch(packagedBundle);
  else mkdirSync(resources, { recursive: true });

  const proc = process as ProcessWithResources;
  const previousCwd = process.cwd();
  const previousResources = proc.resourcesPath;
  const previousElectron = Object.getOwnPropertyDescriptor(process.versions, "electron");
  const previousCommand = process.env.ZCODE_AGENT_SERVER_COMMAND;
  delete process.env.ZCODE_AGENT_SERVER_COMMAND;
  Object.defineProperty(process.versions, "electron", {
    value: "41.0.0",
    configurable: true,
    enumerable: true,
  });
  if (options.resourcesPath) proc.resourcesPath = resources;
  else delete proc.resourcesPath;
  process.chdir(join(root, "packages", "desktop", "dist", "win-unpacked"));
  try {
    run({ root, workspaceDist, packagedBundle });
  } finally {
    process.chdir(previousCwd);
    if (previousResources === undefined) delete proc.resourcesPath;
    else proc.resourcesPath = previousResources;
    if (previousElectron) Object.defineProperty(process.versions, "electron", previousElectron);
    else delete (process.versions as Record<string, string | undefined>).electron;
    if (previousCommand !== undefined) process.env.ZCODE_AGENT_SERVER_COMMAND = previousCommand;
    rmSync(root, { recursive: true, force: true });
  }
}

test("a packaged app inside a checkout runs its own resources/glm bundle", () => {
  withPackagedLayout({ packagedBundle: true, resourcesPath: true }, ({ root, packagedBundle }) => {
    const command = resolveDefaultZCodeAgentCommand({ workspacePath: root });
    assert.ok(command);
    assert.equal(command.command, process.execPath);
    assert.equal(command.args?.[0], packagedBundle);
    assert.equal(command.storagePreparationEntry, packagedBundle);
    assert.equal(command.env?.ELECTRON_RUN_AS_NODE, "1");
  });
});

test("a dev Electron without a packaged glm bundle still runs the checkout dist", () => {
  withPackagedLayout({ packagedBundle: false, resourcesPath: true }, ({ root, workspaceDist }) => {
    const command = resolveDefaultZCodeAgentCommand({ workspacePath: root });
    assert.ok(command);
    assert.equal(command.args?.[0], workspaceDist);
  });
});

test("no resourcesPath (plain Node host) keeps the checkout dist", () => {
  withPackagedLayout({ packagedBundle: true, resourcesPath: false }, ({ root, workspaceDist }) => {
    const command = resolveDefaultZCodeAgentCommand({ workspacePath: root });
    assert.ok(command);
    assert.equal(command.args?.[0], workspaceDist);
  });
});
