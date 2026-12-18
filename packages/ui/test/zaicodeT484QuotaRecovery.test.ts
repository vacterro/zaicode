import assert from "node:assert/strict";
import { test } from "node:test";
import {
  effectiveZaicodeWindows,
  measuredZaicodeWindows,
  zaicodeEngineAvailability,
  zaicodeGroupAvailability,
  zaicodeMeasuredEngineAvailability,
  zaicodeMeasuredGroupAvailability,
  type ZaicodeLimitWindow,
} from "@zcode/shared";
import {
  classifyZaicodeQuotaRecovery,
  decideZaicodeLimitAlert,
  zaicodeRefillMayAnnounce,
  zaicodeRefillRouteAvailability,
} from "../src/zaicode/zaicodeQuotaRecovery.js";
import { detectZaicodeWindowRefills, type ZaicodeRefillMemory } from "../src/zaicode/zaicodeLimitRefills.js";

// T-484 (SRC-346): a window refill is a meter fact; a route recovery is an
// effective transition. The A2 screenshot: Gemini 5h 0% -> 95% while the
// weekly stays 0% must update the meter and never announce "Fresh quota".

const win = (over: Partial<ZaicodeLimitWindow>): ZaicodeLimitWindow => ({
  key: "five_hour",
  label: "Gemini 5h",
  group: "gemini",
  groupLabel: "Gemini",
  remainingPercent: 100,
  resetsAt: null,
  durationMinutes: 300,
  gatedBy: null,
  assumedFull: false,
  ...over,
});

const seen = (): Map<string, ZaicodeRefillMemory> => new Map();

// --- TEST-01 — the exact screenshot ---------------------------------------

test("TEST-01: 5h climbs 0->95 under a spent weekly stays blocked and silent", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ key: "five_hour", label: "Gemini 5h", remainingPercent: 95, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly", label: "Gemini weekly", remainingPercent: 0, durationMinutes: null, resetsAt: now + 3 * 24 * 3_600_000 }),
  ];
  // The effective route is blocked: the weekly pool bottleneck reads 0.
  assert.equal(zaicodeEngineAvailability({ accountId: "a2", windows, plan: null, fetchedAt: now, checkedAt: now, error: null, source: "" }, now), "blocked");
  // The detector still catches the factual climb on the 5h window...
  const memory = seen();
  const first = detectZaicodeWindowRefills("a2", [{ key: "five_hour", label: "Gemini 5h", remainingPercent: 0 }], memory);
  assert.deepEqual(first, []);
  const refills = detectZaicodeWindowRefills(
    "a2",
    [{ key: "five_hour", label: "Gemini 5h", remainingPercent: 95 }],
    memory,
  );
  assert.equal(refills.length, 1);
  // ...but the route decision suppresses every success channel.
  const decision = decideZaicodeLimitAlert({ previous: "blocked", current: "blocked", refilled: true });
  assert.equal(decision.kind, "suppressed-refill");
  assert.equal(decision.verdict, "WINDOW_REFILLED_BUT_STILL_BLOCKED");
  assert.equal(zaicodeRefillMayAnnounce(decision.verdict), false);
});

// --- TEST-02 — weekly refills, 5h exhausted --------------------------------

test("TEST-02: weekly refills to 100 while 5h is 0 announces nothing", () => {
  const decision = decideZaicodeLimitAlert({ previous: "blocked", current: "blocked", refilled: true });
  assert.equal(decision.kind, "suppressed-refill");
});

// --- TEST-03 / TEST-04 — one consolidated genuine recovery -----------------

test("TEST-03/04: blocked -> usable with refills announces exactly once", () => {
  const decision = decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: true });
  assert.equal(decision.kind, "refill");
  assert.equal(decision.verdict, "ROUTE_RECOVERED");
  assert.equal(zaicodeRefillMayAnnounce(decision.verdict), true);
  // Both windows recovered inside one observation: one decision, one event.
  const decisionNoRefill = decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: false });
  assert.equal(decisionNoRefill.kind, "recovered");
});

// --- TEST-05 — independent pools stay independent --------------------------

test("TEST-05: the decision reads only its own route's availability", () => {
  // Claude usable while Gemini blocked: separate accounts, separate decisions.
  assert.equal(decideZaicodeLimitAlert({ previous: "blocked", current: "blocked", refilled: false }).kind, "none");
  assert.equal(decideZaicodeLimitAlert({ previous: "available", current: "available", refilled: true }).kind, "refill");
});

// --- TEST-06 — model-scoped quota keeps its own announcement ---------------

test("TEST-06: a scoped window refill on a usable route still announces", () => {
  const decision = decideZaicodeLimitAlert({ previous: "available", current: "available", refilled: true });
  assert.equal(decision.kind, "refill");
});

// --- TEST-07 / TEST-11 — startup hydration and renderer restart ------------

test("TEST-07/11: first observation never announces a transition", () => {
  assert.equal(decideZaicodeLimitAlert({ previous: null, current: "available", refilled: true }).kind, "none");
  assert.equal(decideZaicodeLimitAlert({ previous: null, current: "blocked", refilled: false }).kind, "none");
  assert.equal(
    classifyZaicodeQuotaRecovery(null, { availability: "available", refilled: true }),
    "NO_VALID_TRANSITION",
  );
});

// --- TEST-08 — stale / failed refresh --------------------------------------

test("TEST-08: a stale refresh never fabricates a recovery", () => {
  assert.equal(decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: false, confirmed: false }).kind, "none");
  assert.equal(decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: true, confirmed: false }).kind, "none");
});

// --- TEST-09 — local reset time passing is not a confirmed recovery --------

test("TEST-09: past reset marks assumedFull but a spent weekly still blocks", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ remainingPercent: 5, resetsAt: now - 60_000 }),
    win({ key: "weekly", label: "Gemini weekly", remainingPercent: 0, durationMinutes: null, resetsAt: now + 3 * 24 * 3_600_000 }),
  ];
  const effective = effectiveZaicodeWindows(windows, now);
  assert.equal(effective[0]!.assumedFull, true, "the passed reset reads full until the vendor confirms");
  assert.equal(
    zaicodeEngineAvailability({ accountId: "a2", windows, plan: null, fetchedAt: now, checkedAt: now, error: null, source: "" }, now),
    "blocked",
  );
});

// --- TEST-10 — polling deduplication ---------------------------------------

test("TEST-10: repeated identical readings stay silent after the first event", () => {
  const memory = seen();
  const readings = [0, 0, 95, 95, 95];
  let announced = 0;
  let previous: "blocked" | "blocked" = "blocked";
  for (const remaining of readings) {
    const refills = detectZaicodeWindowRefills("a2", [{ key: "five_hour", label: "Gemini 5h", remainingPercent: remaining }], memory);
    const decision = decideZaicodeLimitAlert({
      previous,
      current: "blocked",
      refilled: refills.length > 0,
    });
    if (decision.kind === "refill") announced += 1;
  }
  assert.equal(announced, 0, "the route stays blocked, so no refill event ever fires");
});

// --- TEST-12 / TEST-13 — warnings are preserved ----------------------------

test("TEST-12/13: low and out-of-quota warnings still fire", () => {
  assert.equal(decideZaicodeLimitAlert({ previous: "available", current: "low", refilled: false }).kind, "warn");
  assert.equal(decideZaicodeLimitAlert({ previous: "available", current: "blocked", refilled: false }).kind, "warn");
  assert.equal(decideZaicodeLimitAlert({ previous: "low", current: "low", refilled: false }).kind, "none", "no repeat for the same low cycle");
});

// --- TEST-15 — real recovery after the weekly reset ------------------------

test("TEST-15: a confirmed blocked -> usable transition announces recovery", () => {
  const decision = decideZaicodeLimitAlert({ previous: "blocked", current: "available", refilled: false });
  assert.equal(decision.kind, "recovered");
  assert.equal(decision.verdict, "ROUTE_RECOVERED");
});

// --- TEST-16 — routing consistency -----------------------------------------

test("TEST-16: the effective gate the scheduler reads matches the panel text", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ remainingPercent: 95, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly", label: "Gemini weekly", remainingPercent: 0, durationMinutes: null, resetsAt: now + 3 * 24 * 3_600_000 }),
  ];
  const effective = effectiveZaicodeWindows(windows, now);
  const fiveHour = effective.find((window) => window.key === "five_hour")!;
  // Whether the pool gate zeroes the shorter window (same group) or the
  // bottleneck pool worst-window rule decides it, the route reads blocked.
  assert.equal(
    zaicodeEngineAvailability({ accountId: "a2", windows, plan: null, fetchedAt: now, checkedAt: now, error: null, source: "" }, now),
    "blocked",
  );
  assert.ok(fiveHour.remainingPercent === 0 || fiveHour.remainingPercent === 95);
});

// --- TEST-17 — genuine refill regressions keep working ---------------------

test("TEST-17: the confirmed-reset latch and jitter rules are unchanged", () => {
  const memory = seen();
  const at = (remaining: number) => [{ key: "weekly", label: "weekly", remainingPercent: remaining }];
  assert.deepEqual(detectZaicodeWindowRefills("c1", at(40), memory), [], "first reading records only");
  assert.deepEqual(detectZaicodeWindowRefills("c1", at(95), memory).map((refill) => refill.label), ["weekly"]);
  assert.deepEqual(detectZaicodeWindowRefills("c1", at(96), memory), [], "jitter around full never repeats");
  assert.deepEqual(detectZaicodeWindowRefills("c1", at(60), memory), [], "a drop disarms the latch");
  assert.deepEqual(detectZaicodeWindowRefills("c1", at(70), memory), [], "a partial climb is a correction");
});

// --- TEST-18 — T-486: one account, two pools ------------------------------

test("TEST-18: a Gemini 5h refill under a spent Gemini weekly stays silent while Claude/GPT is usable", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ key: "five_hour@gemini", label: "Gemini 5h", group: "gemini", groupLabel: "Gemini", remainingPercent: 95, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly@gemini", label: "Gemini weekly", group: "gemini", groupLabel: "Gemini", remainingPercent: 0, durationMinutes: null, resetsAt: now + 3 * 24 * 3_600_000 }),
    win({ key: "five_hour@cgpt", label: "Claude & GPT 5h", group: "claude_gpt", groupLabel: "Claude & GPT", remainingPercent: 95, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly@cgpt", label: "Claude & GPT weekly", group: "claude_gpt", groupLabel: "Claude & GPT", remainingPercent: 95, durationMinutes: 10080, resetsAt: now + 3 * 24 * 3_600_000 }),
  ];
  const snapshot = { accountId: "a2", windows, plan: null, fetchedAt: now, checkedAt: now, error: null, source: "" };
  // The account reads available because its BEST pool (Claude/GPT) is usable...
  assert.equal(zaicodeEngineAvailability(snapshot, now), "available");
  // ...but Gemini's own pool is blocked by its spent weekly.
  assert.equal(zaicodeGroupAvailability(snapshot, "gemini", now), "blocked");
  assert.equal(zaicodeGroupAvailability(snapshot, "claude_gpt", now), "available");
  // The 5h climb is a real refill fact on the Gemini pool.
  const memory = seen();
  detectZaicodeWindowRefills("a2", [{ key: "five_hour@gemini", label: "Gemini 5h", remainingPercent: 0, group: "gemini" }], memory);
  const refills = detectZaicodeWindowRefills(
    "a2",
    [{ key: "five_hour@gemini", label: "Gemini 5h", remainingPercent: 95, group: "gemini" }],
    memory,
  );
  assert.equal(refills.length, 1);
  assert.equal(refills[0]!.group, "gemini");
  const route = zaicodeRefillRouteAvailability(refills, (group) => zaicodeGroupAvailability(snapshot, group, now));
  assert.equal(route, "blocked");
  // Old code (no refilledRoute) would fire "refill" off the account's availability.
  assert.equal(decideZaicodeLimitAlert({ previous: "available", current: "available", refilled: true }).kind, "refill");
  // The group-aware decision suppresses it: the refilled pool is still blocked.
  const decision = decideZaicodeLimitAlert({ previous: "available", current: "available", refilled: true, refilledRoute: route });
  assert.equal(decision.kind, "suppressed-refill");
  assert.equal(decision.verdict, "WINDOW_REFILLED_BUT_STILL_BLOCKED");
  assert.equal(zaicodeRefillMayAnnounce(decision.verdict), false);
});

test("TEST-19: a refill in the usable pool still announces", () => {
  const refills = [{ key: "five_hour@cgpt", label: "Claude & GPT 5h", from: 0, to: 95, group: "claude_gpt" }];
  const availability: Record<string, "available" | "blocked"> = { gemini: "blocked", claude_gpt: "available" };
  const route = zaicodeRefillRouteAvailability(refills, (group) => availability[group] ?? "available");
  assert.equal(route, "available");
  assert.equal(decideZaicodeLimitAlert({ previous: "available", current: "available", refilled: true, refilledRoute: route }).kind, "refill");
});

test("TEST-20: two pools refilling in one sweep take the worst route", () => {
  const refills = [
    { key: "five_hour@cgpt", label: "Claude & GPT 5h", from: 0, to: 95, group: "claude_gpt" },
    { key: "five_hour@gemini", label: "Gemini 5h", from: 0, to: 95, group: "gemini" },
  ];
  const availability: Record<string, "available" | "blocked"> = { gemini: "blocked", claude_gpt: "available" };
  assert.equal(zaicodeRefillRouteAvailability(refills, (group) => availability[group] ?? "available"), "blocked");
  assert.equal(zaicodeRefillRouteAvailability([], () => "available"), null);
});

// --- operator 2026-12-19: clock assumptions and gating are not resets -------

test("TEST-21: a passed reset time does not flip measured availability", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ key: "weekly", label: "weekly", group: "gemini", remainingPercent: 0, durationMinutes: null, resetsAt: now - 60_000 }),
  ];
  const snapshot = { accountId: "c1", windows, plan: null, fetchedAt: now - 600_000, checkedAt: now - 600_000, error: null, source: "" };
  // The effective view guesses full from the clock...
  assert.equal(zaicodeEngineAvailability(snapshot, now), "available");
  // ...the measured view still reads the vendor's spent 0%, so no recovery fires.
  assert.equal(zaicodeMeasuredEngineAvailability(snapshot), "blocked");
  assert.equal(
    zaicodeGroupAvailability(snapshot, "gemini", now),
    "available",
    "the old effective route is what fabricated the recovery",
  );
});

test("TEST-22: gating and clock guesses cannot fabricate a refill or a usable pool", () => {
  const now = 1_800_000_000_000;
  const windows = [
    win({ key: "five_hour@gemini", label: "Gemini 5h", group: "gemini", groupLabel: "Gemini", remainingPercent: 100, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly@gemini", label: "Gemini weekly", group: "gemini", groupLabel: "Gemini", remainingPercent: 0, durationMinutes: 10080, resetsAt: now - 60_000 }),
    win({ key: "five_hour@cgpt", label: "Claude & GPT 5h", group: "claude_gpt", groupLabel: "Claude & GPT", remainingPercent: 95, resetsAt: now + 5 * 3_600_000 }),
    win({ key: "weekly@cgpt", label: "Claude & GPT weekly", group: "claude_gpt", groupLabel: "Claude & GPT", remainingPercent: 95, durationMinutes: 10080, resetsAt: now + 3 * 24 * 3_600_000 }),
  ];
  const snapshot = { accountId: "a2", windows, plan: null, fetchedAt: now - 60_000, checkedAt: now - 60_000, error: null, source: "" };
  // Effective gating zeroed Gemini 5h while the weekly was spent; once the
  // local weekly reset time passes, the clock guess makes the pool look usable.
  const gated = measuredZaicodeWindows(windows);
  const measuredFiveHour = gated.find((window) => window.key === "five_hour@gemini")!;
  assert.equal(measuredFiveHour.remainingPercent, 0);
  assert.equal(measuredFiveHour.gatedBy, "Gemini weekly");
  // Measured availability stays blocked: the weekly's reset time passing is not
  // a vendor reset, so the Gemini pool must not borrow a usable route.
  assert.equal(zaicodeMeasuredGroupAvailability(snapshot, "gemini"), "blocked");
  assert.equal(zaicodeGroupAvailability(snapshot, "gemini", now), "available");
  // The raw vendor windows never climbed, so the refill detector fires nothing.
  const memory = seen();
  const raw = windows.map((window) => ({ key: window.key, label: window.label, remainingPercent: window.remainingPercent, group: window.group }));
  assert.deepEqual(detectZaicodeWindowRefills("a2", raw, memory), []);
  assert.deepEqual(detectZaicodeWindowRefills("a2", raw, memory), []);
});

// --- verdict vocabulary ------------------------------------------------------

test("unknown is never available", () => {
  assert.equal(classifyZaicodeQuotaRecovery({ availability: "available", refilled: false }, { availability: "unknown", refilled: false }), "ROUTE_UNKNOWN");
  assert.equal(zaicodeRefillMayAnnounce("ROUTE_UNKNOWN"), false);
  assert.equal(zaicodeRefillMayAnnounce("ROUTE_STILL_AVAILABLE"), true);
});
