import assert from "node:assert/strict";
import test from "node:test";
import {
  inputProvenanceSenderLabel,
  ZAICODE_AUTOMATED_SUPERVISOR_LABEL,
  ZAICODE_AUTOMATED_SUPERVISOR_PRODUCER_ID,
} from "@zcode/shared/zcode-protocol-v4";

test("only the ai-director producer renders the supervisor label", () => {
  assert.equal(
    inputProvenanceSenderLabel({ origin: "agent_runtime", source: "background_automation", producerId: ZAICODE_AUTOMATED_SUPERVISOR_PRODUCER_ID }),
    ZAICODE_AUTOMATED_SUPERVISOR_LABEL,
  );
});

test("a human-authored row never gets the supervisor label, even with the producer id", () => {
  assert.equal(
    inputProvenanceSenderLabel({ origin: "real_user", humanAuthored: true, producerId: ZAICODE_AUTOMATED_SUPERVISOR_PRODUCER_ID }),
    undefined,
  );
});

test("another producer and missing provenance stay unchanged", () => {
  assert.equal(inputProvenanceSenderLabel({ producerId: "some-other-bot" }), undefined);
  assert.equal(inputProvenanceSenderLabel(undefined), undefined);
});
