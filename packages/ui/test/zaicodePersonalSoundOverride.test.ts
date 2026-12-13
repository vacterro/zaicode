import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_SOUND_PRECEDENCE,
  decideZaicodeSoundSource,
  zaicodeLegacySoundId,
  zaicodeLegacySoundPath,
  zaicodeSameSoundId,
  zaicodeSoundPathKey,
  zaicodeSoundSourceLabel,
} from "../src/zaicode/zaicodeSoundResolution.js";
import {
  listZaicodeSoundCatalog,
  setZaicodeExtraSoundEntries,
  setZaicodePersonalSoundEntries,
  zaicodeSoundDisplayName,
  zaicodeSoundEntry,
  type ZaicodeSoundEntry,
} from "../src/zaicode/zaicodeSoundCatalog.js";
import { countZaicodeMineSounds, zaicodeSoundInTabs } from "../src/zaicode/zaicodeSoundTabs.js";

// T-416: replacing the 1311-file game library with a redistributable fallback pack silently changed what
// every stored `fastprompter:<path>` id played. The operator's own copy of that path sat in
// `customization\sounds` and was never consulted. These tests pin the policy that fixes it: the personal
// file wins for a legacy id, the packaged one answers when it is gone, an explicit choice is never
// overridden, and the stored id is never rewritten.

const context = (personal: string[], bundled: string[]) => ({
  personalPaths: new Set(personal.map(zaicodeSoundPathKey)),
  bundledPaths: new Set(bundled.map(zaicodeSoundPathKey)),
});

test("the policy is one ordered list, personal before bundled fallback", () => {
  assert.deepEqual([...ZAICODE_SOUND_PRECEDENCE], [
    "explicit-custom",
    "explicit-customization",
    "personal-override",
    "bundled-fallback",
    "default",
  ]);
  assert.equal(zaicodeSoundSourceLabel("personal-override"), "Personal");
  assert.equal(zaicodeSoundSourceLabel("bundled-fallback"), "Bundled");
  assert.equal(zaicodeSoundSourceLabel("explicit-custom"), null, "an imported file needs no layer label");
});

test("a legacy id plays the operator's own file while the folder holds the same path", () => {
  const both = context(["NEWDAY.wav", "Horn of the Abyss/quest.wav"], ["newday.wav", "Horn of the Abyss/quest.wav"]);
  assert.equal(decideZaicodeSoundSource("fastprompter:NEWDAY.wav", both), "personal-override");
  assert.equal(decideZaicodeSoundSource("fastprompter:Horn of the Abyss/quest.wav", both), "personal-override");
});

test("without the personal file the packaged fallback answers, and the id still names the same sound", () => {
  const bundledOnly = context([], ["newday.wav"]);
  assert.equal(decideZaicodeSoundSource("fastprompter:NEWDAY.wav", bundledOnly), "bundled-fallback");
  // Deleting the personal copy must not rewrite the stored id: the same string answers both branches.
  const withPersonal = context(["NEWDAY.wav"], ["newday.wav"]);
  assert.equal(decideZaicodeSoundSource("fastprompter:NEWDAY.wav", withPersonal), "personal-override");
  assert.equal(zaicodeLegacySoundPath("fastprompter:NEWDAY.wav"), "NEWDAY.wav");
  assert.equal(zaicodeLegacySoundId("NEWDAY.wav"), "fastprompter:NEWDAY.wav");
});

test("an explicit custom or customization choice is never overridden by a same-named file", () => {
  const both = context(["sidebar.project.wav"], ["sidebar.project.wav"]);
  assert.equal(decideZaicodeSoundSource("custom:sidebar.project", both), "explicit-custom");
  assert.equal(decideZaicodeSoundSource("customization:sidebar.project.wav", both), "explicit-customization");
  assert.equal(decideZaicodeSoundSource("customization:Horse/sidebar.project.wav", both), "explicit-customization");
});

test("case is not a difference: a file stored as NEWDAY.wav is answered by newday.wav", () => {
  assert.equal(zaicodeSoundPathKey("NEWDAY.wav"), zaicodeSoundPathKey("newday.wav"));
  assert.equal(zaicodeSameSoundId("fastprompter:NEWDAY.wav", "fastprompter:newday.wav"), true);
  assert.equal(zaicodeSameSoundId("customization:Horse/A.wav", "customization:horse/a.WAV"), true);
  assert.equal(zaicodeSameSoundId("fastprompter:a.wav", "customization:a.wav"), false, "different layers, different ids");
  assert.equal(zaicodeSameSoundId("fastprompter:a.wav", "fastprompter:b.wav"), false);
  const bundledLower = context([], ["newday.wav"]);
  assert.equal(decideZaicodeSoundSource("fastprompter:NEWDAY.Wav", bundledLower), "bundled-fallback");
});

test("a sound nobody has is missing, not swapped for something similar", () => {
  const empty = context([], []);
  assert.equal(decideZaicodeSoundSource("fastprompter:QUEST.wav", empty), "missing");
  assert.equal(decideZaicodeSoundSource("fastprompter:", empty), "missing");
  assert.equal(decideZaicodeSoundSource("", empty), "missing");
  assert.equal(decideZaicodeSoundSource("default", empty), "default");
});

test("the full bundled sound pack ships and keeps personal overrides winning over bundled files", () => {
  // T-835 / SRC-635: the full operator sound pack (1311 files) ships in fastprompter-sounds.
  // Personal copies in customization\sounds still win for legacy ids, and an absent id still
  // reports missing rather than substituting another cue.
  const root = join(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(join(root, "src", "zaicode", "zaicodeSoundManifest.json"), "utf8")) as Record<string, number>;
  const bundledPaths = new Set(Object.keys(manifest).map(zaicodeSoundPathKey));
  assert.ok(Object.keys(manifest).length >= 1311, "the full 1311-sound pack ships without exclusions");

  const configured = ["computalk1.wav", "QUEST.wav", "NEWDAY.wav", "panel_open.wav", "problip/blip01.wav"];
  const personal = new Set(configured.map(zaicodeSoundPathKey));
  for (const path of configured) {
    const id = zaicodeLegacySoundId(path);
    assert.equal(decideZaicodeSoundSource(id, { personalPaths: personal, bundledPaths }), "personal-override", id);
  }
  const noFolder = { personalPaths: new Set<string>(), bundledPaths };
  assert.equal(decideZaicodeSoundSource("fastprompter:NEWDAY.wav", noFolder), "bundled-fallback");
  assert.equal(decideZaicodeSoundSource("fastprompter:QUEST.wav", noFolder), "bundled-fallback");
  assert.equal(decideZaicodeSoundSource("fastprompter:__missing_sound_probe__.wav", noFolder), "missing");
});

// ---------------------------------------------------------------- the picker's view

const entry = (id: string, name: string, folder = "", seconds = 1, kind: ZaicodeSoundEntry["kind"] = "alert"): ZaicodeSoundEntry => ({
  id,
  name,
  folder,
  seconds,
  kind,
});

test("the library lists one row per file: a personal copy of a packaged path is that row, not a second one", () => {
  // NEWDAY.wav is in the packaged pack; Quest/QUEST.wav (subdirectory) is not.
  setZaicodePersonalSoundEntries([
    entry("customization:NEWDAY.wav", "NEWDAY", "", 2, "jingle"),
    entry("customization:Quest/QUEST.wav", "QUEST", "Quest", 3, "jingle"),
  ]);
  setZaicodeExtraSoundEntries([
    entry("customization:NEWDAY.wav", "NEWDAY", "", 2, "jingle"),
    entry("customization:Quest/QUEST.wav", "QUEST", "Quest", 3, "jingle"),
  ]);
  const rows = listZaicodeSoundCatalog();
  const newday = rows.filter((row) => row.id.toLowerCase() === "fastprompter:newday.wav" || row.id.toLowerCase() === "customization:newday.wav");
  assert.equal(newday.length, 1, "one NEWDAY.wav row, not a bundled one plus a personal one");
  assert.equal(newday[0]!.id, "fastprompter:NEWDAY.wav", "the stored legacy id is the row's id");
  assert.equal(newday[0]!.source, "personal");
  assert.equal(newday[0]!.seconds, 2, "the personal file's own length");

  // A personal file the pack does not have keeps its own `customization:` id and is listed once by the caller.
  assert.equal(listZaicodeSoundCatalog().some((row) => row.id === "customization:Quest/QUEST.wav"), false);
  assert.equal(zaicodeSoundEntry("customization:Quest/QUEST.wav")?.name, "QUEST");
});

test("a stored legacy id reads its personal row in any casing, so a row never says missing while it plays", () => {
  setZaicodePersonalSoundEntries([entry("customization:newday.wav", "newday", "", 2, "jingle")]);
  setZaicodeExtraSoundEntries([entry("customization:newday.wav", "newday", "", 2, "jingle")]);
  const stored = "fastprompter:NEWDAY.wav";
  const resolved = zaicodeSoundEntry(stored);
  assert.equal(resolved?.name, "newday");
  assert.equal(resolved?.source, "personal");
  assert.equal(zaicodeSoundDisplayName(stored), "newday", "the label is the sound, not `(missing)` and not the raw id");
});

test("a bundled-only id reads the packaged row; an id nobody has reads as the plain name", () => {
  setZaicodePersonalSoundEntries([]);
  setZaicodeExtraSoundEntries([]);
  assert.equal(zaicodeSoundEntry("fastprompter:panel_open.wav")?.source, "bundled");
  assert.equal(zaicodeSoundEntry("fastprompter:PANEL_OPEN.WAV")?.id, "fastprompter:panel_open.wav", "case-insensitive");
  assert.equal(zaicodeSoundEntry("fastprompter:QUEST.wav")?.source, "bundled");
  assert.equal(zaicodeSoundEntry("fastprompter:__missing_sound_probe__.wav"), undefined);
  assert.equal(zaicodeSoundDisplayName("fastprompter:__missing_sound_probe__.wav"), "__missing_sound_probe__.wav");
});

test("the Mine tab holds the operator's files -- including a personal row under a legacy id -- once each", () => {
  const personalRow = { ...entry("fastprompter:newday.wav", "newday"), source: "personal" as const };
  const bundledRow = { ...entry("fastprompter:panel_open.wav", "panel_open"), source: "bundled" as const };
  const ownRow = { ...entry("customization:Quest/QUEST.wav", "QUEST"), source: "personal" as const };
  assert.equal(zaicodeSoundInTabs(personalRow, ["mine"], new Set()), true);
  assert.equal(zaicodeSoundInTabs(ownRow, ["mine"], new Set()), true);
  assert.equal(zaicodeSoundInTabs(bundledRow, ["mine"], new Set()), false);
  assert.equal(countZaicodeMineSounds([personalRow, bundledRow, ownRow]), 2, "the bundled row is not the operator's");
});
