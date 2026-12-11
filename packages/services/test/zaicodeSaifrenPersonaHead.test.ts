import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isZaicodeSaifrenPoolReference,
  withSaifrenPersonaHead,
  zaicodeAuditAutopilotNewCampaign,
  ZAICODE_FREE_POOL,
  ZAICODE_OWN_POOL,
  ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import {
  composeDirectorPrompt,
  DEFAULT_DIRECTOR_POLICY,
  DIRECTOR_SAFETY_CONTRACT,
} from "../src/zaicode/zaicodeDirectorPolicy.js";
import {
  buildDirectorSupervisorySystemPrompt,
  DIRECTOR_SUPERVISORY_SYSTEM_PROMPT,
} from "../src/zaicode/zaicodeDirectorSupervisor.js";
import { runDirectorModelChatNonBlocking } from "../src/zaicode/zaicodeDirectorChat.js";
import { buildDirectorAuditGenerationInput } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";

const BASE = {
  acceptanceCriteria: ["criterion A"],
  currentVerifiedState: "head 123",
  evidencePackages: ["evidence 1"],
  composedAt: "2026-11-21T00:00:00.000Z",
};

test("pool reference parsing gates strictly on ZAICODE_FREE_POOL", () => {
  assert.equal(ZAICODE_FREE_POOL, "SAIFREN");
  assert.equal(ZAICODE_OWN_POOL, "SAIOPP");
  assert.equal(isZaicodeSaifrenPoolReference("SAIFREN"), true);
  assert.equal(isZaicodeSaifrenPoolReference("sairoute/SAIFREN"), true);
  assert.equal(isZaicodeSaifrenPoolReference("sairoute/SAIFREN$high"), true);
  assert.equal(isZaicodeSaifrenPoolReference("sairoute/SAIOPP"), false);
  assert.equal(isZaicodeSaifrenPoolReference("SAIOPP"), false);
  assert.equal(isZaicodeSaifrenPoolReference("openai/gpt-5"), false);
  assert.equal(isZaicodeSaifrenPoolReference("SAIFREN-x"), false);
  assert.equal(isZaicodeSaifrenPoolReference(""), false);
  assert.equal(isZaicodeSaifrenPoolReference(null), false);
  assert.equal(isZaicodeSaifrenPoolReference(undefined), false);
});

test("persona head is a concise feminine SAIFREN identity, never upstream", () => {
  const words = ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD.split(/\s+/).filter(Boolean);
  assert.ok(words.length >= 110 && words.length <= 190, `word count ${words.length}`);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /You are SAIFREN/);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /she/);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /not ZCode/);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /Never introduce yourself by those names/);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /never claims work is done without evidence/);
  assert.match(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD, /SAIPEN discipline/);
});

test("withSaifrenPersonaHead: SAIFREN prepends, others byte-identical, idempotent", () => {
  const prompt = "BASE PROMPT";
  assert.equal(
    withSaifrenPersonaHead(prompt, ZAICODE_FREE_POOL),
    `${ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD}\n\n${prompt}`,
  );
  assert.equal(
    withSaifrenPersonaHead(prompt, "sairoute/SAIFREN"),
    `${ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD}\n\n${prompt}`,
  );
  assert.equal(withSaifrenPersonaHead(prompt, ZAICODE_OWN_POOL), prompt);
  assert.equal(withSaifrenPersonaHead(prompt, "sairoute/SAIOPP"), prompt);
  assert.equal(withSaifrenPersonaHead(prompt, null), prompt);
  assert.equal(withSaifrenPersonaHead(prompt, undefined), prompt);
  const once = withSaifrenPersonaHead(prompt, ZAICODE_FREE_POOL);
  assert.equal(withSaifrenPersonaHead(once, ZAICODE_FREE_POOL), once);
});

test("composeDirectorPrompt: SAIFREN head first, safety contract intact byte-identical after", () => {
  const plain = composeDirectorPrompt({ ...BASE, policy: DEFAULT_DIRECTOR_POLICY });
  const saifren = composeDirectorPrompt({
    ...BASE,
    policy: DEFAULT_DIRECTOR_POLICY,
    modelReference: `sairoute/${ZAICODE_FREE_POOL}`,
  });
  assert.ok(saifren.text.startsWith(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD));
  assert.equal(
    saifren.text,
    `${ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD}\n\n${plain.text}`,
  );
  const afterHead = saifren.text.slice(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD.length + 2);
  assert.ok(afterHead.startsWith(DIRECTOR_SAFETY_CONTRACT));
  assert.match(afterHead, /not authorization/);
  assert.notEqual(saifren.binding.fingerprint, plain.binding.fingerprint);
  assert.equal(saifren.binding.version, plain.binding.version);
});

test("composeDirectorPrompt: SAIOPP/none/missing keep byte-identical text and fingerprint", () => {
  const plain = composeDirectorPrompt({ ...BASE, policy: DEFAULT_DIRECTOR_POLICY });
  for (const modelReference of [undefined, null, "", ZAICODE_OWN_POOL, `sairoute/${ZAICODE_OWN_POOL}`, "openai/gpt-5"]) {
    const composed = composeDirectorPrompt({
      ...BASE,
      policy: DEFAULT_DIRECTOR_POLICY,
      modelReference,
    });
    assert.equal(composed.text, plain.text, `modelReference=${String(modelReference)}`);
    assert.equal(composed.binding.fingerprint, plain.binding.fingerprint);
  }
});

test("supervisory prompt builder: SAIFREN head + base byte-identical after; others unchanged", () => {
  assert.equal(buildDirectorSupervisorySystemPrompt(undefined), DIRECTOR_SUPERVISORY_SYSTEM_PROMPT);
  assert.equal(buildDirectorSupervisorySystemPrompt(null), DIRECTOR_SUPERVISORY_SYSTEM_PROMPT);
  assert.equal(buildDirectorSupervisorySystemPrompt(`sairoute/${ZAICODE_OWN_POOL}`), DIRECTOR_SUPERVISORY_SYSTEM_PROMPT);
  assert.equal(
    buildDirectorSupervisorySystemPrompt(`sairoute/${ZAICODE_FREE_POOL}`),
    `${ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD}\n\n${DIRECTOR_SUPERVISORY_SYSTEM_PROMPT}`,
  );
});

function directorConfig(modelId: string): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId,
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      {
        workspaceKey: "ws-a",
        workspacePath: "/repo/a",
        projectName: "a",
        watching: true,
        acceptanceCriteria: "All focused regression tests pass",
      },
    ],
    budgets: {
      auditDepth: "quick",
      maxConcurrency: 1,
      maxIterations: null,
      maxModelCalls: 50,
      unlimitedModelCalls: false,
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

test("Director chat on SAIFREN sends persona head first; on SAIOPP prompt unchanged", async (t) => {
  for (const [pool, expectHead] of [
    [ZAICODE_FREE_POOL, true],
    [ZAICODE_OWN_POOL, false],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "zaicode-saifren-chat-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: `ap-chat-${pool.toLowerCase()}`,
      operatorActionId: `op-chat-${pool.toLowerCase()}`,
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig(`sairoute/${pool}`),
      projects: [{ workspaceKey: "ws-a", workspacePath: "/repo/a", projectName: "a" }],
      now: "2026-12-11T00:00:00.000Z",
    });
    store.save(campaign);
    let seenSystem: string | null = null;
    const deps = {
      generateDirectorText: async (params: { messages: Array<{ role: string; content: string }> }) => {
        seenSystem = params.messages.find((m) => m.role === "system")?.content ?? null;
        return { text: "Operator answer.", modelIdentity: `sairoute/${pool}` };
      },
    } as unknown as ZaicodeAuditAutopilotDeps;
    const result = await runDirectorModelChatNonBlocking(
      deps,
      store,
      {
        autopilotId: campaign.autopilotId,
        operationId: `chat-${pool.toLowerCase()}`,
        workspaceKey: "ws-a",
        prompt: "Who are you?",
      },
      () => "2026-12-11T00:01:00.000Z",
      (c, at) => {
        c.updatedAt = at;
        store.save(c);
      },
    );
    assert.equal(result.ok, true, result.error ?? "");
    assert.ok(seenSystem, "system prompt captured");
    if (expectHead) {
      assert.ok(seenSystem!.startsWith(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD));
      assert.equal(
        seenSystem!.slice(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD.length + 2).startsWith(DIRECTOR_SAFETY_CONTRACT),
        true,
      );
    } else {
      assert.ok(!seenSystem!.startsWith(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD));
      assert.ok(seenSystem!.startsWith(DIRECTOR_SAFETY_CONTRACT));
    }
  }
});

test("audit generation input: SAIFREN director prompt carries head, fingerprint differs", () => {
  const project = {
    workspaceKey: "ws-a",
    workspacePath: "/repo/a",
    projectName: "a",
    state: "RUNNING",
    iteration: 1,
    consecutiveClean: 0,
    sourceIdentity: "src-1",
    findings: [],
    campaignId: null,
  } as never;
  const saifrenCampaign = {
    autopilotId: "ap-audit-saifren",
    directorConfig: directorConfig(`sairoute/${ZAICODE_FREE_POOL}`),
  } as never;
  const saioppCampaign = {
    autopilotId: "ap-audit-saifren",
    directorConfig: directorConfig(`sairoute/${ZAICODE_OWN_POOL}`),
  } as never;
  const saifrenInput = buildDirectorAuditGenerationInput(
    saifrenCampaign,
    project,
    "src-1",
    "2026-12-11T00:00:00.000Z",
  );
  const saioppInput = buildDirectorAuditGenerationInput(
    saioppCampaign,
    project,
    "src-1",
    "2026-12-11T00:00:00.000Z",
  );
  assert.ok(saifrenInput?.directorPrompt?.text.startsWith(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD));
  assert.equal(
    saifrenInput!.directorPrompt!.text.slice(ZAICODE_SAIFREN_SYSTEM_PROMPT_HEAD.length + 2),
    saioppInput!.directorPrompt!.text,
  );
  assert.notEqual(
    saifrenInput!.directorPrompt!.binding.fingerprint,
    saioppInput!.directorPrompt!.binding.fingerprint,
  );
});
