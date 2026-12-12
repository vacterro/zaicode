import { DesktopCommandIds } from "@zcode/shared";
import { openAIDirectorForWorkspace } from "./zaicodeActions.js";
import type { ZaicodeAuditProgress } from "./zaicodeAuditStore.js";
import type { ZaicodeDirectorWatching } from "./zaicodeDirectorWatching.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * T-288 (SRC-201): the "A3 x/y" audit-wave chip on a project row.
 *
 * The chip says how much of the project's A3 campaign is done ("audit waves
 * done of planned"), and it is the operator's to switch off (Settings >
 * Sidebar > A3 audit marks). This component owns the ONE visibility rule, so
 * the row, the setting and the test read the same answer instead of each call
 * site deciding for itself:
 *
 * - nothing when the operator switched the A3 marks off;
 * - nothing when the project has no active campaign;
 * - nothing on a project switched off (Shift+click) -- unless the campaign is
 *   actually running, because a running audit is the one fact a switched-off
 *   project still has to show (SRC-062).
 */
export function ZaicodeAuditProgressChip({
  progress,
  running,
  projectOff,
  showMarks,
  watching,
  workspaceKey,
  workspacePath,
}: {
  progress: ZaicodeAuditProgress | null;
  running: boolean;
  projectOff: boolean;
  showMarks: boolean;
  watching?: ZaicodeDirectorWatching | null;
  /** Canonical identity of the row this chip sits on; sent with the open request. */
  workspaceKey?: string | null;
  workspacePath?: string | null;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  // T-607: a Director campaign is often planned or waiting with no audit wave
  // yet, so the old A3-progress-only visibility would hide the one fact the
  // operator asked for — what the Director is doing on this project.
  //
  // T-620 (SRC-457): this is an INTERACTIVE control, so it must never live in a
  // zone that hides on row hover. The row renders it outside the status zone.
  if (watching) {
    return (
      <button
        type="button"
        className="inline-flex min-w-[78px] shrink-0 cursor-pointer items-center justify-center whitespace-nowrap border border-[#a06a20] bg-[#2b2111] px-1 text-[10px] leading-3 text-[#f0c040] hover:bg-[#3a2c16] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[#f0c040]"
        title={`${watching.detailId ? fmt(watching.detailId, watching.detailValues) : watching.detail}${fmt("zaicode.auditProgress.openDirectorSuffix")}`}
        aria-label={fmt("zaicode.auditProgress.directorOnProject", { detail: watching.detailId ? fmt(watching.detailId, watching.detailValues) : watching.detail })}
        data-zaicode-director-watching={watching.kind}
        data-zaicode-director-audits={watching.openAudits}
        data-zaicode-director-workspace={workspaceKey ?? undefined}
        onClick={() => {
          // T-620: Director lives INSIDE ZAICODE. Prefer the in-app navigation;
          // the legacy standalone window is only a fallback for a renderer that
          // has no embedded workspace (for example the console window itself).
          if (openAIDirectorForWorkspace(workspaceKey ?? "", workspacePath ?? "")) return;
          const bridge = (window as unknown as {
            zcode?: {
              executeDesktopCommand?: (
                id: string,
                options?: { directorWorkspaceKey?: string; directorWorkspacePath?: string },
              ) => void;
            };
          }).zcode;
          bridge?.executeDesktopCommand?.(DesktopCommandIds.OpenDirectorLiveConsole, {
            ...(workspaceKey ? { directorWorkspaceKey: workspaceKey } : {}),
            ...(workspacePath ? { directorWorkspacePath: workspacePath } : {}),
          });
        }}
      >
        {fmt(watching.labelId, watching.labelValues)}
      </button>
    );
  }
  if (!showMarks || !progress || (!running && projectOff)) return null;
  return (
    <span
      className={
        running
          ? "border border-[#a06a20] bg-[#2b2111] px-0.5 text-[10px] leading-3 text-[#f0c040]"
          : "border border-border px-0.5 text-[10px] leading-3 text-foreground-subtlest"
      }
      title={fmt("zaicode.auditProgress.title", { current: progress.currentComplete, total: progress.currentTotal, other: progress.otherCampaigns > 0 ? fmt("zaicode.auditProgress.otherCampaigns", { count: progress.otherCampaigns, complete: progress.complete, total: progress.total }) : "", state: running ? fmt("zaicode.auditProgress.runningNowSuffix") : fmt("zaicode.auditProgress.plannedSuffix") })}
      data-zaicode-a3-progress={`${progress.currentComplete}/${progress.currentTotal}`}
      data-zaicode-a3-other-campaigns={progress.otherCampaigns}
      data-zaicode-a3-running={running ? "1" : "0"}
    >
      A3 {progress.currentComplete}/{progress.currentTotal}
      {progress.otherCampaigns > 0 ? ` +${progress.otherCampaigns}` : ""}
    </span>
  );
}
