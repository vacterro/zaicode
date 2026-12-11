import assert from "node:assert/strict";
import { test } from "node:test";
import { decideZaicodeLimitAlert } from "../src/zaicode/zaicodeQuotaRecovery.js";

/**
 * T-608: the operator's screenshot showed repeated "has quota again / Back to
 * work" toasts while the meter still read 0-1% left. The vendor rounds a spent
 * 0% route to a fractional value inside the `low` band (0..20%), so the old
 * `blocked -> low` transition announced a recovery that never happened.
 */
test("0% -> fractional low is a rounding wobble, not a quota recovery", () => {
  assert.equal(
    decideZaicodeLimitAlert({ previous: "blocked", current: "low", refilled: false }).kind,
    "none",
  );
});

test("an unknown route still never announces recovery", () => {
  assert.equal(
    decideZaicodeLimitAlert({ previous: "blocked", current: "unknown", refilled: false }).kind,
    "none",
  );
});

test("a genuine blocked -> available recovery still announces exactly once", () => {
  assert.equal(
    decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: false }).kind,
    "recovered",
  );
});

test("a confirmed refill still announces on a usable route", () => {
  assert.equal(
    decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: true }).kind,
    "refill",
  );
});
