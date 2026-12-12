import { useState } from "react";
import type { IZaicodeAuditService } from "@zcode/services";
import { resolveZaicodeAutoPolicy, type ZaicodeAutoPolicy } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** One persisted audit policy, exposed by both AUTO and the audit centre. */
export function ZaicodeAutoSettingsPanel({ audits, workspaceKey = "", projectName = "" }: {
  audits: IZaicodeAuditService | null;
  workspaceKey?: string;
  projectName?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const auto = useZaicodeAuditStore();
  const [scope, setScope] = useState<"global" | "project">("global");
  const [saving, setSaving] = useState(false);
  const key = workspaceKey.trim();
  const editingProject = scope === "project";
  const effective = resolveZaicodeAutoPolicy(auto, key);
  const values = editingProject ? effective : auto;
  const overrides = key ? auto.autoProjects[key] : undefined;
  const disabled = !audits || saving || auto.policySaving || (editingProject && !key);
  const save = async (action: () => Promise<void>) => {
    setSaving(true);
    try { await action(); } finally { setSaving(false); }
  };
  const update = (patch: Partial<ZaicodeAutoPolicy>) => {
    if (!audits || disabled) return;
    void save(async () => {
      if (editingProject) await auto.setProjectAutoSettings(audits, key, patch);
      else if (patch.smartMode !== undefined) await auto.setSmartMode(audits, patch.smartMode);
      else if (patch.autoAudits !== undefined) await auto.setAutoAudits(audits, patch.autoAudits);
      else if (patch.autoCollect !== undefined) await auto.setAutoCollect(audits, patch.autoCollect);
      else if (patch.maxCycles !== undefined) await auto.setMaxCycles(audits, patch.maxCycles);
    });
  };
  return (
    <div className="flex flex-col gap-2" data-zaicode-auto-settings>
      <ZaicodePrefSegment
        label={fmt("zaicode.autoSettings.applyTo")}
        value={scope}
        options={[{ value: "global", label: fmt("zaicode.autoSettings.globalWord") }, { value: "project", label: fmt("zaicode.autoSettings.currentProject") }]}
        disabled={saving || auto.policySaving}
        onChange={setScope}
      />
      <p data-zaicode-auto-edit-scope={scope} className="text-foreground-subtle">
        {editingProject
          ? key ? fmt("zaicode.autoSettings.editingProject", { project: projectName || key }) : fmt("zaicode.autoSettings.selectProjectHint")
          : fmt("zaicode.autoSettings.editingGlobal")}
      </p>
      {key ? <p data-zaicode-auto-effective className="text-foreground-subtlest">
        {fmt("zaicode.autoSettings.currentLine", { state: effective.smartMode ? fmt("zaicode.automationStatus.onWord") : fmt("zaicode.automationStatus.offWord"), source: overrides?.smartMode !== undefined ? fmt("zaicode.autoSettings.projectOverride") : fmt("zaicode.autoSettings.inheritedGlobal") })}
      </p> : null}
      <ZaicodePrefCheck
        label={fmt("zaicode.autoSettings.continueWork")}
        hint={editingProject ? fmt("zaicode.autoSettings.continueCurrentHint") : fmt("zaicode.autoSettings.continueDefaultHint")}
        checked={values.smartMode}
        disabled={disabled}
        onChange={(smartMode) => update({ smartMode })}
      />
      <ZaicodePrefCheck
        label={fmt("zaicode.autoSettings.runAudits")}
        hint={fmt("zaicode.autoSettings.runAuditsHint")}
        checked={values.autoAudits}
        disabled={disabled}
        onChange={(autoAudits) => update({ autoAudits })}
      />
      <label className="flex flex-wrap items-center gap-2 text-foreground-subtle">
        {fmt("zaicode.autoSettings.maxAudits")}
        <select
          aria-label={fmt("zaicode.autoSettings.maxAudits")}
          className="h-5 border border-border bg-background px-1 text-foreground"
          value={values.maxCycles}
          disabled={disabled || !values.autoAudits}
          onChange={(event) => {
            const count = Number(event.target.value);
            update({ maxCycles: count });
          }}
        >
          {Array.from({ length: 10 }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>
      <ZaicodePrefCheck
        label={fmt("zaicode.autoSettings.collectPackages")}
        hint={fmt("zaicode.autoSettings.collectHint")}
        checked={values.autoCollect}
        disabled={disabled}
        onChange={(autoCollect) => update({ autoCollect })}
      />
      {editingProject && key ? <button
        type="button"
        className="min-h-6 border border-border px-1 text-left text-foreground hover:bg-hover"
        disabled={disabled || !overrides}
        onClick={() => { if (audits) void save(() => auto.setProjectAutoSettings(audits, key, null)); }}
      >{fmt("zaicode.autoSettings.useGlobal")}</button> : null}
      <div className="mt-2 border-t border-border pt-1.5 text-ui-xs text-foreground-subtle">
        <p className="font-semibold text-foreground">{fmt("zaicode.autoSettings.systemsTitle")}</p>
        <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[11px] leading-tight">
          <li><strong>AUTO:</strong> {fmt("zaicode.autoSettings.systemSaipen")}</li>
          <li><strong>{fmt("zaicode.autoSettings.systemScheduler")}</strong> {fmt("zaicode.autoSettings.systemSchedulerHint")}</li>
          <li><strong>{fmt("zaicode.autoSettings.systemRetry")}</strong> {fmt("zaicode.autoSettings.systemRetryHint")}</li>
          <li><strong>{fmt("zaicode.autoSettings.systemGoal")}</strong> {fmt("zaicode.autoSettings.systemGoalHint")}</li>
          <li><strong>{fmt("zaicode.autoSettings.systemContinueAll")}</strong> {fmt("zaicode.autoSettings.systemContinueHint")}</li>
        </ul>
      </div>
      {auto.error ? <p role="alert" className="text-error">{auto.error}</p> : null}
    </div>
  );
}

export function ZaicodeSidebarAutoButton({ audits, className, workspaceKey = "", projectName = "" }: {
  audits: IZaicodeAuditService | null;
  className: string;
  workspaceKey?: string;
  projectName?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const policy = resolveZaicodeAutoPolicy(auto, key);
  const projectMode = key && auto.autoProjects[key]?.smartMode !== undefined;
  const source = projectMode ? fmt("zaicode.autoSettings.sourceProject") : fmt("zaicode.autoSettings.sourceGlobal");
  const behavior = policy.autoAudits
    ? fmt("zaicode.autoSettings.behaviorAudits", { count: policy.maxCycles })
    : fmt("zaicode.autoSettings.behaviorNoAudits");
  return (
    <ZaicodeRightClickSettings key={key} title={fmt("zaicode.autoSettings.title")} preferenceKey="sessionActions" panel={<ZaicodeAutoSettingsPanel audits={audits} workspaceKey={key} projectName={projectName} />} className="min-w-0">
      <button
        type="button"
        className={cn(className, "w-full flex-col justify-center gap-0.5 py-1 px-1 min-w-0 overflow-hidden leading-tight", policy.smartMode
          ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
          : "border-border text-foreground-subtle")}
        aria-pressed={policy.smartMode}
        aria-label={fmt("zaicode.autoSettings.summaryLine", { state: policy.smartMode ? fmt("zaicode.automationStatus.onWord") : fmt("zaicode.automationStatus.offWord"), source })}
        disabled={!audits || auto.policySaving}
        title={fmt("zaicode.autoSettings.summaryDetail", { state: policy.smartMode ? fmt("zaicode.automationStatus.onWord") : fmt("zaicode.automationStatus.offWord"), source, suffix: key ? ` · ${projectName || key}` : fmt("zaicode.autoSettings.defaultSuffix"), behavior })}
        onClick={() => {
          if (!audits) return;
          if (projectMode) void auto.setProjectAutoSettings(audits, key, { smartMode: !policy.smartMode });
          else void auto.setSmartMode(audits, !policy.smartMode);
        }}
        data-zaicode-auto-scope={source.toLowerCase()}
        data-zaicode-auto-audits={policy.autoAudits ? "on" : "off"}
      >
        <span className="truncate max-w-full text-center leading-tight">{fmt("zaicode.autoSettings.buttonLabel", { state: policy.smartMode ? "ON" : "OFF" })}</span>
        <span className="truncate max-w-full text-center text-ui-xs font-normal leading-tight opacity-80">{source}</span>
      </button>
    </ZaicodeRightClickSettings>
  );
}
