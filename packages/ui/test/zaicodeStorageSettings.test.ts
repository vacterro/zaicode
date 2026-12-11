import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  createSettingsPageConfig,
  searchSettingsSections,
} from "../src/settings/settingsPageConfig.js";
import {
  isSettingsSectionId,
  resolveSettingsSection,
} from "../src/lib/settingsNavigation.js";

test("zaicodeStorage section is configured in dataAndStats group", () => {
  const { settingsSectionGroups, settingsSections } = createSettingsPageConfig({
    isDesktop: true,
  });

  const section = settingsSections.find((s) => s.id === "zaicodeStorage");
  assert.ok(section, "zaicodeStorage section exists in settingsSections");
  assert.equal(section.groupId, "dataAndStats");
  assert.equal(section.titleId, "settings.zaicodeStorage.title");

  const dataGroup = settingsSectionGroups.find((g) => g.id === "dataAndStats");
  assert.ok(dataGroup, "dataAndStats group exists");
  assert.ok(
    dataGroup.sections.some((s) => s.id === "zaicodeStorage"),
    "zaicodeStorage is in dataAndStats sections",
  );
});

test("zaicodeStorage keywords enable search by all relevant terms", () => {
  const entries = createSettingsPageConfig({ isDesktop: true }).settingsSections.map(
    (section) => ({
      id: section.id,
      title: String(section.id),
      keywords: section.keywords ?? [],
    }),
  );

  for (const term of ["storage", "database", "cleanup", "retention", "sqlite", "vacuum", "disk", "sessions"]) {
    const hits = searchSettingsSections(entries, term).map((e) => e.id);
    assert.ok(hits.includes("zaicodeStorage"), `query '${term}' finds zaicodeStorage`);
  }
});

test("settingsNavigation validates and resolves zaicodeStorage", () => {
  assert.equal(isSettingsSectionId("zaicodeStorage"), true);
  assert.equal(resolveSettingsSection("zaicodeStorage"), "zaicodeStorage");
});

test("ZaicodeStorageSettingsSection component connects to services and renders actions", () => {
  const source = readFileSync(
    join(import.meta.dirname, "../src/settings/ZaicodeStorageSettingsSection.tsx"),
    "utf8",
  );

  assert.ok(source.includes("useBaseWorkspaceServices"), "uses useBaseWorkspaceServices");
  assert.ok(source.includes("getStorageStatus"), "calls getStorageStatus");
  assert.ok(source.includes("updateStorageConfig"), "calls updateStorageConfig");
  assert.ok(source.includes("cleanStorageNow"), "calls cleanStorageNow");
  assert.ok(source.includes("optimizeStorage"), "calls optimizeStorage");
  assert.ok(source.includes("formatBytes"), "has formatBytes helper");
  assert.ok(source.includes("autoCleanupEnabled"), "manages autoCleanupEnabled");
  assert.ok(source.includes("retentionMinutes"), "manages retentionMinutes");
  assert.ok(!source.includes(", select,"), "must not rely on unsupported ICU select messages");
  assert.ok(source.includes('min="0"'), "custom retention accepts Never=0");
});

test("all four primary locales define complete zaicodeStorage translations", async () => {
  const locales = ["en-US", "et-EE", "ru-RU", "zh-CN"];
  const requiredKeys = [
    "settings.zaicodeStorage.title",
    "settings.zaicodeStorage.subtitle",
    "settings.zaicodeStorage.refresh",
    "settings.zaicodeStorage.autoEnabledToast",
    "settings.zaicodeStorage.autoDisabledToast",
    "settings.zaicodeStorage.retentionUpdatedToast",
    "settings.zaicodeStorage.invalidCustomTime",
    "settings.zaicodeStorage.unknown",
    "settings.zaicodeStorage.cleanupDisabledNotice",
    "settings.zaicodeStorage.cleanupSkippedNotice",
    "settings.zaicodeStorage.cleanupFailedNotice",
    "settings.zaicodeStorage.cleanupCompletedNotice",
    "settings.zaicodeStorage.cursorNotSaved",
    "settings.zaicodeStorage.optimizeBusyNotice",
    "settings.zaicodeStorage.optimizeDeferredNotice",
    "settings.zaicodeStorage.optimizeUnchangedNotice",
    "settings.zaicodeStorage.optimizeCompletedNotice",
    "settings.zaicodeStorage.unavailable",
    "settings.zaicodeStorage.cardDbSize",
    "settings.zaicodeStorage.cardReclaimable",
    "settings.zaicodeStorage.cardSessions",
    "settings.zaicodeStorage.cardEligibility",
    "settings.zaicodeStorage.autoCleanupTitle",
    "settings.zaicodeStorage.autoCleanupHint",
    "settings.zaicodeStorage.enabled",
    "settings.zaicodeStorage.disabled",
    "settings.zaicodeStorage.retentionWindow",
    "settings.zaicodeStorage.customBtn",
    "settings.zaicodeStorage.customMinutesPrompt",
    "settings.zaicodeStorage.apply",
    "settings.zaicodeStorage.safetyTitle",
    "settings.zaicodeStorage.safetyDesc",
    "settings.zaicodeStorage.maintenanceTitle",
    "settings.zaicodeStorage.maintenanceHint",
    "settings.zaicodeStorage.cleaning",
    "settings.zaicodeStorage.cleanNow",
    "settings.zaicodeStorage.optimizing",
    "settings.zaicodeStorage.optimizeDatabase",
  ];

  for (const locale of locales) {
    const mod = await import(`../src/i18n/locales/${locale}.ts`);
    const dict = mod.default ?? mod;
    for (const key of requiredKeys) {
      assert.ok(
        key in dict,
        `locale ${locale} must define '${key}'`,
      );
      assert.ok(
        typeof dict[key] === "string" && dict[key].length > 0,
        `locale ${locale} value for '${key}' must not be empty`,
      );
      assert.doesNotMatch(
        dict[key],
        /,\s*select\s*,/,
        `locale ${locale} '${key}' must not use unsupported ICU select`,
      );
    }
    assert.ok(
      dict["settings.zaicodeStorage.cleanupCompletedNotice"].includes("{duration}"),
      `locale ${locale} completed cleanup must include duration`,
    );
  }
});
