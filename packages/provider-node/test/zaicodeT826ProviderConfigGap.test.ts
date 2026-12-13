// Run from packages/provider-node: node --import tsx --test test/zaicodeT826ProviderConfigGap.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodePersonalProviderConfigRepository } from "../src/personal-provider-config-repository.js";

// T-826: on 2026-12-13 the provider file was renamed away for a few seconds, twice, while agents were
// running. Each gap emptied the registry, the turns that started inside it failed with provider_not_found
// and their queues stopped with "the response failed".

function provider(providerId: string) {
  return {
    providerId,
    providerName: providerId,
    config: {
      group: "standard-personal",
      access: { type: "api-key" },
      api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1/v1" },
      personalModelIds: [],
      modelOrder: [],
    },
  };
}

const DOCUMENT = {
  schemaVersion: 1,
  config: {
    providerOrder: ["openai-3", "openai"],
    providerConfigRules: { providerRules: [provider("openai-3"), provider("openai")] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
  },
};

function fixture(options: { missingFileGraceMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-t826-"));
  const filePath = join(dir, "provider_config.json");
  writeFileSync(filePath, JSON.stringify(DOCUMENT));
  const recoveries: unknown[] = [];
  const repository = new NodePersonalProviderConfigRepository({
    filePath,
    pollingIntervalMs: false,
    onRecovery: (event) => recoveries.push(event.error),
    ...options,
  });
  return {
    filePath,
    aside: join(dir, "provider_config1.json"),
    repository,
    recoveries,
    dispose: () => {
      repository.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a file that is renamed away and put back never empties the provider list", async () => {
  const f = fixture();
  try {
    const before = await f.repository.read();
    assert.deepEqual([...before.providerOrder!], ["openai-3", "openai"]);
    renameSync(f.filePath, f.aside);
    const during = await f.repository.read();
    assert.equal(during.revision, before.revision, "the gap is not a change");
    renameSync(f.aside, f.filePath);
    assert.equal((await f.repository.read()).revision, before.revision);
  } finally {
    f.dispose();
  }
});

test("a file that stays away is believed once the grace is over", async () => {
  const f = fixture({ missingFileGraceMs: 25 });
  try {
    await f.repository.read();
    renameSync(f.filePath, f.aside);
    await f.repository.read();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual([...((await f.repository.read()).providerOrder ?? [])], []);
  } finally {
    f.dispose();
  }
});

test("a save made inside the gap keeps every provider that was there", async () => {
  const f = fixture();
  try {
    await f.repository.read();
    renameSync(f.filePath, f.aside);
    await f.repository.update((current) => ({ ...current, providerOrder: ["openai", "openai-3"] }));
    const written = JSON.parse(readFileSync(f.filePath, "utf8"));
    assert.deepEqual(written.config.providerOrder, ["openai", "openai-3"]);
    assert.deepEqual(
      written.config.providerConfigRules.providerRules
        .map((rule: { providerId: string }) => rule.providerId)
        .sort(),
      ["openai", "openai-3"],
    );
  } finally {
    f.dispose();
  }
});

test("a half-written file keeps the running process on its last good document and is reported", async () => {
  const f = fixture();
  try {
    const before = await f.repository.read();
    writeFileSync(f.filePath, JSON.stringify(DOCUMENT).slice(0, 60));
    const during = await f.repository.read();
    assert.equal(during.revision, before.revision);
    assert.equal(f.recoveries.length, 1);
  } finally {
    f.dispose();
  }
});

test("a process that starts without a file, or on a broken one, still starts empty", async () => {
  const missing = fixture();
  const broken = fixture();
  try {
    rmSync(missing.filePath);
    assert.deepEqual([...((await missing.repository.read()).providerOrder ?? [])], []);
    writeFileSync(broken.filePath, "{");
    assert.deepEqual([...((await broken.repository.read()).providerOrder ?? [])], []);
    assert.equal(broken.recoveries.length, 1);
  } finally {
    missing.dispose();
    broken.dispose();
  }
});
