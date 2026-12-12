import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { zaicodeClockDate, zaicodeClockZoneId } from "../src/zaicode/zaicodeClockFormats.js";

const SRC = join(import.meta.dirname, "..", "src", "zaicode");
const OPTIONS = [
  { weekday: "short", day: "numeric", month: "short" },
  { weekday: "short" },
  { day: "numeric", month: "short", year: "numeric" },
  { weekday: "long", day: "numeric", month: "long", year: "numeric" },
  { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false },
  { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: true },
] as const satisfies readonly Intl.DateTimeFormatOptions[];

/** Counts formatter constructions while `run` works. */
function built(run: () => void): number {
  const real = Intl.DateTimeFormat;
  let count = 0;
  Intl.DateTimeFormat = new Proxy(real, {
    construct: (target, args) => ((count += 1), Reflect.construct(target, args)),
    apply: (target, self, args) => ((count += 1), Reflect.apply(target, self, args)),
  });
  try {
    run();
  } finally {
    Intl.DateTimeFormat = real;
  }
  return count;
}

describe("T-820 the clocks do not build a formatter per tick", () => {
  it("C1 the text is the one a new formatter gives, summer and winter", () => {
    for (const date of [new Date("2026-01-15T22:30:00Z"), new Date("2026-07-15T22:30:00Z"), new Date("2026-12-31T23:59:59Z")]) {
      for (const options of OPTIONS) assert.equal(zaicodeClockDate(date, options), new Intl.DateTimeFormat("en-GB", options).format(date));
    }
  });

  it("C2 an hour of seconds builds each formatter once and reads the zone once a minute", () => {
    const start = new Date("2026-05-04T08:00:00Z").getTime();
    const formatters = built(() => {
      for (let second = 0; second < 3600; second += 1) {
        for (const options of OPTIONS) zaicodeClockDate(new Date(start + second * 1000), options);
      }
    });
    assert.ok(formatters <= OPTIONS.length, `${formatters} formatters`);
    const zones = built(() => {
      for (let second = 0; second < 3600; second += 1) zaicodeClockZoneId(new Date(start + second * 1000));
    });
    assert.ok(zones <= 61, `${zones} zone reads`);
  });

  it("C3 another UTC offset builds it again", () => {
    const at = (offset: number) => Object.assign(new Date("2026-05-04T08:00:00Z"), { getTimezoneOffset: () => offset });
    zaicodeClockDate(at(-120), OPTIONS[0]);
    assert.equal(built(() => zaicodeClockDate(at(-120), OPTIONS[0])), 0);
    assert.equal(built(() => zaicodeClockDate(at(-180), OPTIONS[0])), 1);
  });

  it("C4 an unknown zone still throws, as the home clock expects", () => {
    assert.throws(() => zaicodeClockDate(new Date(), { timeZone: "Nowhere/City" }), RangeError);
  });

  it("C5 neither clock builds a formatter itself", () => {
    for (const file of ["ZaicodeTopbarClock.tsx", join("home", "ZaicodeAnalogClock.tsx")]) {
      assert.doesNotMatch(readFileSync(join(SRC, file), "utf8"), /toLocale(?:Date|Time)?String|Intl\.DateTimeFormat/, file);
    }
  });
});
