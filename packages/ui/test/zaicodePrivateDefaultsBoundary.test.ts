/**
 * Pins the publication boundary of the shipped defaults document.
 *
 * The defect this suite exists for: `zaicodeSettingsDefaults.json` is tracked
 * and packaged, and the pre-repair writer filled it with the developer's
 * profile name, avatar, 19 absolute workspace paths and 5 Windows account
 * paths. Those values rode inside a published installer. A gate that only runs
 * inside the build pipeline is easy to bypass with a direct `electron-builder`
 * invocation, so the contract is also asserted here, on the real file.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import bundledDefaults from "../src/zaicode/zaicodeSettingsDefaults.json" with { type: "json" };
import {
  captureZaicodeSettingsSnapshot,
  hasPrivateZaicodeSettings,
  hydrateZaicodePrivateSettings,
  readZaicodeSetting,
} from "../src/zaicode/zaicodeSettingsSnapshot.js";

const repoRoot = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DEFAULTS_PATH = join(repoRoot, "packages/ui/src/zaicode/zaicodeSettingsDefaults.json");
const MANIFEST_PATH = join(repoRoot, "scripts/audio/fallback-sounds.manifest");

const ABSOLUTE_PATH = /(?:[A-Za-z]:\\\\[A-Za-z0-9_ .\\-]{2,})|(?:\/home\/[A-Za-z0-9_.-]+)|(?:\/Users\/[A-Za-z0-9_.-]+)/;
const WINDOWS_ACCOUNT = /[A-Za-z]:\\\\Users\\\\/i;
const MACHINE_ID = /\b[0-9a-f]{32,64}\b/;

test("shipped defaults contain no absolute path, account path or machine id", () => {
  const raw = readFileSync(DEFAULTS_PATH, "utf8");
  assert.equal(ABSOLUTE_PATH.test(raw), false, "an absolute path in shipped defaults leaks a machine");
  assert.equal(WINDOWS_ACCOUNT.test(raw), false, "a Windows account path in shipped defaults leaks a user");
  assert.equal(MACHINE_ID.test(raw), false, "a machine identifier in shipped defaults leaks a host");
});

test("shipped profiles are neutral: no real name, no avatar bytes", () => {
  const profiles = JSON.parse(bundledDefaults.settings["zaicode-profiles"] ?? "{}") as {
    profiles?: Array<{ name?: string; avatar?: string }>;
  };
  assert.ok((profiles.profiles ?? []).length > 0, "the product still ships a default profile");
  for (const profile of profiles.profiles ?? []) {
    assert.equal(profile.avatar, undefined, "a shipped avatar is operator data");
    assert.ok(
      profile.name === "Profile" || profile.name === "Default",
      `shipped profile name must be neutral, got ${String(profile.name)}`,
    );
  }
});

test("shipped defaults carry no operator presets or account inventory", () => {
  const settings = bundledDefaults.settings as Record<string, string>;
  for (const family of [
    "zaicode-presets-v1",
    "zaicode-lights-presets-v1",
    "zaicode-avatar-uploads",
    "zaicode-meter-prefs-v1",
  ]) {
    if (!(family in settings)) continue;
    const payload = settings[family];
    assert.equal(/accountOrder|meterHidden/.test(payload), false, `${family} ships account identity`);
    assert.equal(payload.includes("data:image/"), false, `${family} ships image bytes`);
  }
});

test("every sound a shipped default names actually ships and is allowlisted", () => {
  const allowed = new Set(
    readFileSync(MANIFEST_PATH, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replaceAll("\\", "/").toLowerCase()),
  );
  const shipped = new Set<string>();
  const walk = (payload: string): void => {
    for (const match of payload.matchAll(/fastprompter:([A-Za-z0-9_./-]+\.(?:wav|mp3|ogg|flac))/gi)) {
      shipped.add(match[1].replaceAll("\\", "/").toLowerCase());
    }
  };
  for (const value of Object.values(bundledDefaults.settings)) {
    if (typeof value === "string") walk(value);
  }
  const unresolved = [...shipped].filter((name) => !allowed.has(name));
  assert.deepEqual(unresolved, [], "a shipped default names a sound that no longer exists");
});

test("a private document fills gaps but never overrides an existing local choice", async () => {
  const privateDoc = {
    version: 1,
    settings: {
      "zaicode-palette": "private-palette",
      "zaicode-bevel-rows": "1",
    },
    cueAudio: {},
  };
  const store = new Map<string, string>([["zaicode-palette", "operator-palette"]]);
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { __ZAICODE_PRIVATE_SETTINGS__: privateDoc },
  });
  try {
    const result = hydrateZaicodePrivateSettings();
    assert.equal(hasPrivateZaicodeSettings(), true);
    assert.equal(result.seeded, 1, "only the missing key is seeded");
    assert.equal(readZaicodeSetting("zaicode-palette"), "operator-palette", "local choice wins");
    assert.equal(readZaicodeSetting("zaicode-bevel-rows"), "1", "private value fills a gap");
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("Save All never writes the operator's snapshot into tracked source", async () => {
  // captureZaicodeSettingsSnapshot is an export only; the write path is the IPC
  // handler, which now targets userData. This pins that capture itself mutates
  // nothing on disk: the file is byte-identical before and after.
  const before = readFileSync(DEFAULTS_PATH, "utf8");
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => {
        throw new Error("export must not write operator storage");
      },
    },
  });
  try {
    await captureZaicodeSettingsSnapshot();
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
  assert.equal(readFileSync(DEFAULTS_PATH, "utf8"), before);
});
