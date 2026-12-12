import { useState } from "react";
import type { IZaicodeAuditService } from "@zcode/services";
import {
  resolveZaicodeReviewerPolicy,
  zaicodeReviewerToggleMode,
  type ZaicodeAutoProjects,
  type ZaicodeReviewerMode,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { ZaicodePrefSegment, ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { ZaicodeSidebarAutoButton } from "./ZaicodeAutoSettings.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * T-737: the independent Reviewer control. Three modes per stable project
 * identity, stored beside the existing AUTO policy but never changing it:
 *
 * - OFF: no automatic review campaign and no automatic corrective handoff.
 * - ADVISORY: read-only review + reports, no automatic repair.
 * - AUTO: the existing authorized review + corrected-handoff workflow.
 *
 * The compact sidebar control is an ON/OFF switch over the last enabled mode;
 * the right-click panel selects the mode, and its scope, explicitly.
 */
export function reviewerPolicyOf(
  state: {
    reviewerMode: ZaicodeReviewerMode | null;
    reviewerLastEnabledMode: "advisory" | "auto" | null;
    autoAudits: boolean;
    autoProjects: ZaicodeAutoProjects;
  },
  workspaceKey: string,
) {
  return resolveZaicodeReviewerPolicy(
    {
      reviewerMode: state.reviewerMode,
      reviewerLastEnabledMode: state.reviewerLastEnabledMode,
      autoAudits: state.autoAudits,
      autoProjects: state.autoProjects,
    },
    workspaceKey,
  );
}

const MODE_LABEL: Record<ZaicodeReviewerMode, string> = {
  off: "OFF",
  advisory: "ADVISORY",
  auto: "AUTO",
};

const MODE_LABEL_IDS: Record<ZaicodeReviewerMode, string> = {
  off: "zaicode.reviewer.mode.off.label",
  advisory: "zaicode.reviewer.mode.advisory.label",
  auto: "zaicode.reviewer.mode.auto.label",
};

const MODE_BEHAVIOR_IDS: Record<ZaicodeReviewerMode, string> = {
  off: "zaicode.reviewer.mode.off.behavior",
  advisory: "zaicode.reviewer.mode.advisory.behavior",
  auto: "zaicode.reviewer.mode.auto.behavior",
};

function modeLabel(mode: ZaicodeReviewerMode, fmt?: (id: string, values?: Record<string, string | number>) => string): string {
  return fmt ? fmt(MODE_LABEL_IDS[mode]) : MODE_LABEL[mode];
}

function modeBehavior(mode: ZaicodeReviewerMode, fmt?: (id: string, values?: Record<string, string | number>) => string): string {
  if (fmt) return fmt(MODE_BEHAVIOR_IDS[mode]);
  if (mode === "off") return "No automatic independent review, no automatic correction.";
  if (mode === "advisory") return "Read-only review and findings; no automatic repair.";
  return "Authorized review; validated findings may be handed to the executor.";
}

export function ZaicodeReviewerSettingsPanel({
  audits,
  workspaceKey = "",
  projectName = "",
}: {
  audits: IZaicodeAuditService | null;
  workspaceKey?: string;
  projectName?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const effective = reviewerPolicyOf(auto, key);
  const overrides = key ? auto.autoProjects[key] : undefined;
  const [scope, setScope] = useState<"global" | "project">(
    key && overrides?.reviewerMode !== undefined ? "project" : "global",
  );
  const editingProject = scope === "project" && Boolean(key);
  const disabled = !audits || auto.policySaving;
  const save = (mode: ZaicodeReviewerMode | null, projectScoped: boolean) => {
    if (!audits || disabled) return;
    void auto.setReviewerMode(audits, mode, projectScoped ? key : undefined);
  };
  return (
    <div className="flex flex-col gap-2" data-zaicode-reviewer-settings>
      <ZaicodePrefSegment
        label={fmt("zaicode.reviewer.applyToLabel")}
        value={scope}
        options={[
          { value: "global", label: fmt("zaicode.reviewer.scopeGlobal") },
          { value: "project", label: fmt("zaicode.reviewer.scopeProject") },
        ]}
        disabled={disabled || !key}
        onChange={(value) => setScope(value as "global" | "project")}
      />
      <p className="text-foreground-subtle">
        {editingProject
          ? fmt("zaicode.reviewer.editingProject", { name: projectName || key })
          : key
            ? fmt("zaicode.reviewer.editingGlobalNamed", { name: projectName || key, mode: modeLabel(effective.mode, fmt) })
            : fmt("zaicode.reviewer.editingGlobal")}
      </p>
      <p data-zaicode-reviewer-effective={effective.mode} className="text-foreground-subtle">
        {fmt("zaicode.reviewer.effectiveLine", {
          mode: modeLabel(effective.mode, fmt),
          source: fmt(effective.source === "project" ? "zaicode.reviewer.sourceProject" : effective.source === "global" ? "zaicode.reviewer.sourceGlobal" : "zaicode.reviewer.sourceLegacy"),
        })}
      </p>
      <ZaicodePrefSegment
        label={fmt("zaicode.reviewer.segmentLabel")}
        value={effective.mode}
        options={[
          { value: "off", label: fmt(MODE_LABEL_IDS.off) },
          { value: "advisory", label: fmt(MODE_LABEL_IDS.advisory) },
          { value: "auto", label: fmt(MODE_LABEL_IDS.auto) },
        ]}
        disabled={disabled}
        onChange={(mode) => save(mode as ZaicodeReviewerMode, editingProject)}
      />
      <ul className="list-disc pl-4 text-[11px] leading-tight text-foreground-subtle">
        <li><strong>{fmt(MODE_LABEL_IDS.off)}:</strong> {modeBehavior("off", fmt)}</li>
        <li><strong>{fmt(MODE_LABEL_IDS.advisory)}:</strong> {modeBehavior("advisory", fmt)}</li>
        <li><strong>{fmt(MODE_LABEL_IDS.auto)}:</strong> {modeBehavior("auto", fmt)}</li>
      </ul>
      <p className="text-ui-xs text-foreground-subtlest">
        {fmt("zaicode.reviewer.separateNote")}
      </p>
      {key ? (
        <button
          type="button"
          className="min-h-6 border border-border px-1 text-left text-foreground hover:bg-hover"
          disabled={disabled || !overrides?.reviewerMode}
          onClick={() => save(null, true)}
        >
          {fmt("zaicode.reviewer.useGlobalForProject")}
        </button>
      ) : null}
      {auto.error ? <p role="alert" className="text-error">{auto.error}</p> : null}
    </div>
  );
}

export function ZaicodeSidebarReviewerButton({
  audits,
  className,
  workspaceKey = "",
  projectName = "",
}: {
  audits: IZaicodeAuditService | null;
  className: string;
  workspaceKey?: string;
  projectName?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const policy = reviewerPolicyOf(auto, key);
  const on = policy.mode !== "off";
  const next = zaicodeReviewerToggleMode(policy);
  const sourceId = policy.source === "project" ? "zaicode.reviewer.sourceProjectShort" : policy.source === "global" ? "zaicode.reviewer.sourceGlobalShort" : "zaicode.reviewer.sourceLegacyShort";
  const source = fmt(sourceId);
  return (
    <ZaicodeRightClickSettings
      key={key}
      title={fmt("zaicode.reviewer.settingsTitle")}
      preferenceKey="sessionActions"
      panel={<ZaicodeReviewerSettingsPanel audits={audits} workspaceKey={key} projectName={projectName} />}
      className="min-w-0"
    >
      <button
        type="button"
        className={cn(
          className,
          "w-full flex-col justify-center gap-0.5 px-1 py-1 min-w-0 overflow-hidden leading-tight",
          on
            ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
            : "border-border text-foreground-subtle",
        )}
        aria-pressed={on}
        aria-label={fmt("zaicode.reviewer.buttonAria", { mode: on ? modeLabel(policy.mode, fmt) : fmt(MODE_LABEL_IDS.off), source })}
        disabled={!audits || auto.policySaving}
        title={fmt("zaicode.reviewer.buttonTitle", {
          mode: modeLabel(policy.mode, fmt),
          source,
          project: key ? fmt("zaicode.reviewer.buttonTitleProject", { project: projectName || key }) : fmt("zaicode.reviewer.buttonTitleDefault"),
          behavior: modeBehavior(policy.mode, fmt),
          next: on ? fmt(MODE_LABEL_IDS.off) : modeLabel(next, fmt),
        })}
        onClick={() => {
          if (audits) void auto.setReviewerMode(audits, next, key || undefined);
        }}
        data-zaicode-reviewer-mode={policy.mode}
        data-zaicode-reviewer-scope={policy.source}
        data-zaicode-reviewer-next={next}
      >
        <span className="truncate max-w-full text-center leading-tight">
          {fmt("zaicode.reviewer.buttonWord", { mode: on ? modeLabel(policy.mode, fmt) : fmt(MODE_LABEL_IDS.off) })}
        </span>
        <span className="truncate max-w-full text-center text-ui-xs font-normal leading-tight opacity-80">
          {source}
        </span>
      </button>
    </ZaicodeRightClickSettings>
  );
}

/**
 * The two independent automation switches for the current project. AUTO keeps
 * its own semantics; REV sits beside it, never inside it.
 */
export function ZaicodeProjectAutomationControls({
  audits,
  className,
  workspaceKey = "",
  projectName = "",
}: {
  audits: IZaicodeAuditService | null;
  className: string;
  workspaceKey?: string;
  projectName?: string;
}) {
  return (
    <div className="flex min-w-0 gap-1" data-zaicode-automation-controls>
      <ZaicodeSidebarAutoButton audits={audits} className={className} workspaceKey={workspaceKey} projectName={projectName} />
      <ZaicodeSidebarReviewerButton audits={audits} className={className} workspaceKey={workspaceKey} projectName={projectName} />
    </div>
  );
}
