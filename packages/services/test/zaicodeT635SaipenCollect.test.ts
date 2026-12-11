import assert from "node:assert/strict";
import test from "node:test";
import {
  collectSaipenProducer,
  mapSaipenCollectAnswer,
  saipenCollectArgv,
} from "../src/zaicode/zaicodeSaipenCollect.js";

// T-635: the collect outcome must be machine-readable. The launcher's own
// `--json` answer carries SUB_COLLECT / ALREADY_COLLECTED / PACKAGE_INCOMPLETE,
// so the renderer records a terminal class instead of re-sending forever.

const WS = "C:\\work\\proj";

function deps(answer: string | Error) {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  return {
    calls,
    value: {
      exists: (path: string) => path === WS || path === `${WS}\\.saipen`,
      resolveHome: async () => "C:\\saipen-home",
      resolveLauncher: () => "C:\\saipen-home\\bin\\saipen.cmd",
      runLauncher: async (_launcher: string, args: string[], cwd: string) => {
        calls.push({ args, cwd });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

test("T635: the admitted grammar is exact and never guessed", () => {
  assert.deepEqual(saipenCollectArgv("saiwiki"), ["collect", "saiwiki", "--json"]);
  assert.deepEqual(saipenCollectArgv("saihunt"), ["sub", "collect", "saihunt", "--json"]);
  assert.equal(saipenCollectArgv("sairandom"), null);
});

test("T635: every launcher answer maps into the closed outcome vocabulary", () => {
  assert.equal(mapSaipenCollectAnswer(true, "SUB_COLLECT", undefined), "INTEGRATED");
  assert.equal(mapSaipenCollectAnswer(true, "ALREADY_COLLECTED", undefined), "ALREADY_CONSUMED");
  assert.equal(
    mapSaipenCollectAnswer(false, "PACKAGE_INCOMPLETE", "collect refused; stale READY package(s): saiwiki/W-046"),
    "STALE",
  );
  assert.equal(mapSaipenCollectAnswer(false, "PACKAGE_INCOMPLETE", "expected exactly one current READY package; found 0"), "NOT_READY");
  assert.equal(mapSaipenCollectAnswer(false, "TICKET_NOT_FOUND", undefined), "ROLE_NOT_RUN");
  assert.equal(mapSaipenCollectAnswer(false, "CORRUPT_JOURNAL", undefined), "AUTHORITY_BLOCKED");
  assert.equal(mapSaipenCollectAnswer(false, "MALFORMED_PACKAGE", undefined), "RETRYABLE_FAILURE");
  assert.equal(mapSaipenCollectAnswer(false, "NEW_CODE", undefined), "UNKNOWN_OUTCOME");
});

test("T635: an integrated package returns its terminal class and the raw code", async () => {
  const { calls, value } = deps(JSON.stringify({ ok: true, code: "SUB_COLLECT", data: {} }));
  const result = await collectSaipenProducer({ workspacePath: WS, producer: "saiwiki" }, value);
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "INTEGRATED");
  assert.equal(result.code, "SUB_COLLECT");
  assert.deepEqual(calls[0]!.args, ["collect", "saiwiki", "--json"]);
  assert.equal(calls[0]!.cwd, WS);
});

test("T635: a stale package is classified, not retried blindly", async () => {
  const { value } = deps(
    JSON.stringify({ ok: false, code: "PACKAGE_INCOMPLETE", detail: "collect refused; stale READY package(s)" }),
  );
  const result = await collectSaipenProducer({ workspacePath: WS, producer: "saitranslate" }, value);
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "STALE");
});

test("T635: unknown producers and non-SAIPEN workspaces never reach the launcher", async () => {
  const { calls, value } = deps("{}");
  const unknown = await collectSaipenProducer({ workspacePath: WS, producer: "nobody" }, value);
  assert.equal(unknown.code, "UNKNOWN_PRODUCER");
  const notProject = await collectSaipenProducer(
    { workspacePath: WS, producer: "saiwiki" },
    { ...value, exists: (path: string) => path === WS },
  );
  assert.equal(notProject.code, "NOT_SAIPEN_PROJECT");
  assert.equal(calls.length, 0);
});
