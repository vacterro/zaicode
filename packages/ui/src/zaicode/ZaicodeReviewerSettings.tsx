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

function modeLabel(mode: ZaicodeReviewerMode): string {
  return MODE_LABEL[mode];
}

function modeBehavior(mode: ZaicodeReviewerMode): string {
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
        label="Apply REV settings to"
        value={scope}
        options={[
          { value: "global", label: "Global" },
          { value: "project", label: "Current project" },
        ]}
        disabled={disabled || !key}
        onChange={(value) => setScope(value as "global" | "project")}
      />
      <p className="text-foreground-subtle">
        {editingProject
          ? `Editing ${projectName || key}: writes a project override.`
          : key
            ? `Editing the global default. Project ${projectName || key} currently resolves to ${modeLabel(effective.mode)}.`
            : "No project selected: this edits the global default."}
      </p>
      <p data-zaicode-reviewer-effective={effective.mode} className="text-foreground-subtle">
        Effective: {modeLabel(effective.mode)} ·{" "}
        {effective.source === "project"
          ? "Project override"
          : effective.source === "global"
            ? "Global default"
            : "Legacy autoAudits"}
      </p>
      <ZaicodePrefSegment
        label="Independent Reviewer"
        value={effective.mode}
        options={[
          { value: "off", label: "OFF" },
          { value: "advisory", label: "ADVISORY" },
          { value: "auto", label: "AUTO" },
        ]}
        disabled={disabled}
        onChange={(mode) => save(mode as ZaicodeReviewerMode, editingProject)}
      />
      <ul className="list-disc pl-4 text-[11px] leading-tight text-foreground-subtle">
        <li><strong>OFF:</strong> {modeBehavior("off")}</li>
        <li><strong>ADVISORY:</strong> {modeBehavior("advisory")}</li>
        <li><strong>AUTO:</strong> {modeBehavior("auto")}</li>
      </ul>
      <p className="text-ui-xs text-foreground-subtlest">
        REV is separate from AUTO and DIR. Turning it OFF never stops continuation, the Director or
        the executor; mandatory SAIPEN verification still applies.
      </p>
      {key ? (
        <button
          type="button"
          className="min-h-6 border border-border px-1 text-left text-foreground hover:bg-hover"
          disabled={disabled || !overrides?.reviewerMode}
          onClick={() => save(null, true)}
        >
          Use the global default for this project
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
  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const policy = reviewerPolicyOf(auto, key);
  const on = policy.mode !== "off";
  const next = zaicodeReviewerToggleMode(policy);
  const source = policy.source === "project" ? "Project" : policy.source === "global" ? "Global" : "Legacy";
  return (
    <ZaicodeRightClickSettings
      key={key}
      title="REV settings (independent Reviewer)"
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
        aria-label={`Reviewer ${on ? modeLabel(policy.mode) : "OFF"} · ${source}`}
        disabled={!audits || auto.policySaving}
        title={`Independent Reviewer ${modeLabel(policy.mode)}: ${source}${key ? ` · ${projectName || key}` : " default"}.\n${modeBehavior(policy.mode)}\nClick: turn ${on ? "OFF" : modeLabel(next)}. Right-click: choose OFF / ADVISORY / AUTO and its scope.`}
        onClick={() => {
          if (audits) void auto.setReviewerMode(audits, next, key || undefined);
        }}
        data-zaicode-reviewer-mode={policy.mode}
        data-zaicode-reviewer-scope={policy.source}
        data-zaicode-reviewer-next={next}
      >
        <span className="truncate max-w-full text-center leading-tight">
          Rev {on ? modeLabel(policy.mode) : "OFF"}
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
