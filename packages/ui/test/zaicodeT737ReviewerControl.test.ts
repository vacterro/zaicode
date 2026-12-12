import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  normalizeZaicodeAutoProjects,
  normalizeZaicodeReviewerMode,
  resolveZaicodeReviewerPolicy,
  zaicodeReviewerToggleMode,
} from "@zcode/shared";

const ui = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");
const service = (path: string) => readFileSync(join(import.meta.dirname, "../../services/src", path), "utf8");

test("T-737: an old settings file keeps its AUTO audit behaviour (legacy rung)", () => {
  assert.equal(
    resolveZaicodeReviewerPolicy({ autoAudits: true, autoProjects: {} }, "any").mode,
    "auto",
  );
  assert.equal(
    resolveZaicodeReviewerPolicy({ autoAudits: false, autoProjects: {} }, "any").mode,
    "off",
  );
  assert.equal(
    resolveZaicodeReviewerPolicy({ autoAudits: true, autoProjects: {} }, "any").source,
    "legacy",
  );
});

test("T-737: project override wins over global, and peers keep their own answer", () => {
  const settings = {
    reviewerMode: "advisory" as const,
    reviewerLastEnabledMode: "advisory" as const,
    autoAudits: true,
    autoProjects: {
      "project-A": { reviewerMode: "off" as const },
      "project-B": { reviewerMode: "auto" as const, reviewerLastEnabledMode: "auto" as const },
    },
  };
  assert.equal(resolveZaicodeReviewerPolicy(settings, "project-A").mode, "off");
  assert.equal(resolveZaicodeReviewerPolicy(settings, "project-A").source, "project");
  assert.equal(resolveZaicodeReviewerPolicy(settings, "project-B").mode, "auto");
  assert.equal(resolveZaicodeReviewerPolicy(settings, "project-C").mode, "advisory");
  assert.equal(resolveZaicodeReviewerPolicy(settings, "project-C").source, "global");
});

test("T-737: the compact control toggles OFF and restores the last enabled mode", () => {
  assert.equal(
    zaicodeReviewerToggleMode({ mode: "advisory", lastEnabledMode: "advisory" }),
    "off",
  );
  assert.equal(zaicodeReviewerToggleMode({ mode: "auto", lastEnabledMode: "auto" }), "off");
  assert.equal(zaicodeReviewerToggleMode({ mode: "off", lastEnabledMode: "advisory" }), "advisory");
  assert.equal(zaicodeReviewerToggleMode({ mode: "off", lastEnabledMode: "auto" }), "auto");
  // Turning OFF from AUTO and back must not silently downgrade to ADVISORY.
  assert.equal(
    resolveZaicodeReviewerPolicy(
      {
        reviewerMode: "off",
        reviewerLastEnabledMode: "auto",
        autoAudits: true,
        autoProjects: {},
      },
      "p",
    ).lastEnabledMode,
    "auto",
  );
});

test("T-737: normalization drops invalid modes and keeps valid overrides", () => {
  assert.equal(normalizeZaicodeReviewerMode("off"), "off");
  assert.equal(normalizeZaicodeReviewerMode("advisory"), "advisory");
  assert.equal(normalizeZaicodeReviewerMode("auto"), "auto");
  assert.equal(normalizeZaicodeReviewerMode("ON"), undefined);
  assert.equal(normalizeZaicodeReviewerMode(true), undefined);

  assert.deepEqual(
    normalizeZaicodeAutoProjects({
      "project-A": {
        reviewerMode: "advisory",
        reviewerLastEnabledMode: "advisory",
        smartMode: true,
        foreign: 1,
      },
    }),
    {
      "project-A": {
        reviewerMode: "advisory",
        reviewerLastEnabledMode: "advisory",
        smartMode: true,
      },
    },
  );
});

test("T-737: REV is a separate control, not a hidden AUTO toggle", () => {
  const reviewer = ui("zaicode/ZaicodeReviewerSettings.tsx");
  assert.ok(reviewer.includes("ZaicodeReviewerSettingsPanel") || reviewer.includes("ZaicodeReviewerSettingsPanel"));
  assert.ok(reviewer.includes("ADVISORY"), "the three modes are exposed");
  assert.ok(reviewer.includes("OFF") && reviewer.includes("AUTO"));
  assert.ok(reviewer.includes("data-zaicode-reviewer-mode"), "the control carries its state");
  assert.ok(reviewer.includes("data-zaicode-reviewer-scope"), "the control names the policy scope");
  assert.ok(reviewer.includes("setReviewerMode"), "writes go through the Reviewer action");
  assert.ok(!reviewer.includes("setSmartMode"), "REV never toggles AUTO");

  // Calm pass: AUTO and REV sit side by side inside the one status-button
  // panel (extracted component), not as two always-visible sidebar buttons.
  const strip = ui("zaicode/ZaicodeAutomationStatusButton.tsx");
  assert.ok(strip.includes("ZaicodeProjectAutomationControls"), "AUTO and REV sit side by side");
  assert.ok(!strip.includes("ZaicodeSidebarAutoButton"), "the old single AUTO button is wrapped");

  const store = ui("zaicode/zaicodeAuditStore.ts");
  assert.ok(store.includes("setReviewerMode"), "the renderer mirrors the Reviewer action");
  assert.ok(store.includes("reviewerMode: state.reviewerMode"), "refresh keeps the mirrored mode");
});

test("T-737: the Host admits no automatic review when REV is OFF and no repair in ADVISORY", () => {
  const audits = service("zaicode/zaicodeAuditService.ts");
  assert.ok(audits.includes("resolveZaicodeReviewerPolicy"), "the admission boundary reads the policy");
  assert.match(audits, /reviewerAdmits/, "smartSweep has an explicit Reviewer gate");
  assert.match(
    audits,
    /reviewer\.mode !== "auto"[\s\S]{0,400}return "stop"/,
    "ADVISORY/OFF stop the automatic corrective gate",
  );
  assert.match(
    audits,
    /smartRunId && resolveZaicodeReviewerPolicy\(this\.readSmartSettings\(\), input\.workspaceKey\)\.mode === "auto"/,
    "automatic campaigns are wired to repair only in AUTO",
  );
});

test("T-737: the settings panel renders all three modes and the effective source", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ZaicodeReviewerSettingsPanel, ZaicodeSidebarReviewerButton } = await import(
    "../src/zaicode/ZaicodeReviewerSettings.js"
  );
  const { useZaicodeAuditStore } = await import("../src/zaicode/zaicodeAuditStore.js");
  const before = useZaicodeAuditStore.getState();
  try {
    useZaicodeAuditStore.setState({ reviewerMode: null, reviewerLastEnabledMode: null, autoAudits: true });
    const panel = renderToStaticMarkup(
      createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeReviewerSettingsPanel, {
        audits: null,
        workspaceKey: "remote/project",
        projectName: "Project",
      })),
    );
    assert.match(panel, /Apply REV settings to/);
    assert.match(panel, /Current project<\/button>/);
    assert.match(panel, /Global<\/button>/);
    assert.match(panel, /Independent Reviewer/);
    assert.match(panel, /OFF<\/button>/);
    assert.match(panel, /ADVISORY<\/button>/);
    assert.match(panel, /AUTO<\/button>/);
    assert.match(panel, /data-zaicode-reviewer-effective="auto"/);
    assert.match(panel, /Legacy autoAudits/);

    const button = renderToStaticMarkup(
      createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeSidebarReviewerButton, {
        audits: null,
        className: "test-button",
        workspaceKey: "",
        projectName: "",
      })),
    );
    assert.match(button, /data-zaicode-reviewer-mode="auto"/);
    assert.match(button, /data-zaicode-reviewer-next="off"/);
    assert.match(button, /Rev AUTO/);
    assert.match(button, /aria-pressed="true"/);
  } finally {
    useZaicodeAuditStore.setState({
      reviewerMode: before.reviewerMode,
      reviewerLastEnabledMode: before.reviewerLastEnabledMode,
      autoAudits: before.autoAudits,
    });
  }
});

test("T-737: same-named projects are independent because the policy is keyed by identity", () => {
  const settings = {
    autoAudits: true,
    autoProjects: {
      "C:\one\project": { reviewerMode: "off" as const },
      "D:\two\project": { reviewerMode: "auto" as const },
    },
  };
  assert.equal(resolveZaicodeReviewerPolicy(settings, "C:\one\project").mode, "off");
  assert.equal(resolveZaicodeReviewerPolicy(settings, "D:\two\project").mode, "auto");
  assert.equal(
    resolveZaicodeReviewerPolicy(settings, "E:\three\project").mode,
    "auto",
    "a third same-named path keeps the legacy default",
  );
});
