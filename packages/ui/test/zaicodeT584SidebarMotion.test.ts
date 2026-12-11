import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_HIGHLIGHT_DEFAULTS,
  ZAICODE_HIGHLIGHT_TARGETS,
  ZAICODE_WORKING_ICON_DEFAULTS,
  normalizeZaicodeLights,
  zaicodeHighlightAttrs,
} from "../src/zaicode/zaicodeHighlights.js";
import {
  ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY,
  migrateImplicitKeepMoving,
} from "../src/zaicode/zaicodeLightsMigration.js";

// T-584 / SRC-424: "Sidebar дёргается каждую секунду". The structural causes were
// retired by T-546/T-547/T-577 and are present in the running build. What still moved
// inside the operator's calm interface (`noMotion: true`) was the motion opt-out:
// every highlight rule and the working icon shipped `keepMoving: true`, and
// `zaicodeMotionCss` lets `[data-zh-keep]`/`[data-zw-keep]` override
// `html.zaicode-no-motion`. With the stored projectWorking rule (strobe 0.2 s +
// flicker 1.1 s over box/fill/bar) the whole project row strobed about once a second.
//
// Fix: the calm interface wins by default, "keep moving" is an explicit opt-in, and a
// one-time marker retires the old implicit default in stored preferences.

const source = (path: string): string =>
  readFileSync(join(import.meta.dirname, "..", "src", path), "utf8").replace(/\r\n/g, "\n");

function memoryStorage(initial: Record<string, string> = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    storage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => void entries.set(key, value),
      removeItem: (key: string) => void entries.delete(key),
    },
  };
}

test("the calm interface wins by default: no rule or working icon keeps moving", () => {
  for (const [target, rule] of Object.entries(ZAICODE_HIGHLIGHT_DEFAULTS)) {
    assert.equal(rule.keepMoving, false, `${target} must not override the calm interface`);
  }
  assert.equal(ZAICODE_WORKING_ICON_DEFAULTS.keepMoving, false);

  const attrs = zaicodeHighlightAttrs("projectWorking", {
    ...ZAICODE_HIGHLIGHT_DEFAULTS.projectWorking,
    enabled: true,
    effects: ["strobe", "flicker"],
    shapes: ["underline", "box", "fill", "bar"],
  });
  assert.ok(attrs);
  assert.equal(attrs["data-zh-keep"], undefined, "the calm CSS kills the animation");
  assert.match(String((attrs.style as Record<string, unknown>)["--zh-anim"]), /zh-strobe/);
});

test("an explicit keep-moving choice still overrides the calm interface", () => {
  const attrs = zaicodeHighlightAttrs("projectWorking", {
    ...ZAICODE_HIGHLIGHT_DEFAULTS.projectWorking,
    enabled: true,
    effects: ["strobe"],
    shapes: ["box"],
    keepMoving: true,
  });
  assert.equal(attrs?.["data-zh-keep"], "", "the documented opt-in is preserved");
});

test("a stored legacy configuration is migrated once, then explicit choices persist", () => {
  const legacy = {
    highlights: Object.fromEntries(
      Object.entries(ZAICODE_HIGHLIGHT_DEFAULTS).map(([target, rule]) => [
        target,
        { ...rule, enabled: true, keepMoving: true },
      ]),
    ),
    working: { ...ZAICODE_WORKING_ICON_DEFAULTS, keepMoving: true },
  };
  const memory = memoryStorage({
    "zaicode-lights-v1": JSON.stringify(legacy),
  });
  const hadLocalStorage = "localStorage" in globalThis;
  const previous = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = memory.storage;
  try {
    const migrated = migrateImplicitKeepMoving(normalizeZaicodeLights(legacy), ZAICODE_HIGHLIGHT_TARGETS);
    for (const rule of Object.values(migrated.highlights)) {
      assert.equal(rule.keepMoving, false);
    }
    assert.equal(migrated.working.keepMoving, false);
    assert.equal(memory.entries.get(ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY), "1");
    const persisted = JSON.parse(memory.entries.get("zaicode-lights-v1") ?? "{}");
    assert.equal(persisted.working.keepMoving, false, "the retired default is rewritten once");

    // After the marker, a deliberate opt-in survives the next load untouched.
    const explicit = normalizeZaicodeLights({
      ...legacy,
      working: { ...legacy.working, keepMoving: true },
    });
    const second = migrateImplicitKeepMoving(explicit, ZAICODE_HIGHLIGHT_TARGETS);
    assert.equal(second.working.keepMoving, true);
    assert.equal(second.highlights.sessionWorking.keepMoving, true);
  } finally {
    if (hadLocalStorage) (globalThis as { localStorage?: unknown }).localStorage = previous;
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("the migrated preference is what the sidebar's motion CSS and rows consume", () => {
  const css = source("zaicode/zaicodeMotionCss.ts");
  // The feature stays: an explicit opt-in still survives the calm interface.
  assert.match(css, /html\.zaicode-no-motion \[data-zh-keep\]\[data-zh\]/);
  assert.match(css, /html\.zaicode-no-motion \[data-zaicode-working-icon\]\[data-zw-keep\]/);
  // The store owns the migration; no component re-implements it.
  const store = source("zaicode/zaicodeHighlights.ts");
  assert.match(store, /import \{ migrateImplicitKeepMoving \} from "\.\/zaicodeLightsMigration\.js"/);
  assert.match(store, /migrateImplicitKeepMoving\(/);
  const migration = source("zaicode/zaicodeLightsMigration.ts");
  assert.match(migration, /ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY/);
});
