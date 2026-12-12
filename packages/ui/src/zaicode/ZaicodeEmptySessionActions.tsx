import { useState } from "react";
import { FileText, Play, RotateCcw } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import {
  ZaicodePrefCheck,
  ZaicodePrefHeading,
  ZaicodeRightClickSettings,
} from "./ZaicodePrefControls.js";

import { useZaicodeSessionNav } from "./zaicodeSessionNav.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export interface ZaicodeEmptySessionActionsProps {
  className?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  paneId?: string;
}

export interface QuickActionDescriptor {
  id: string;
  label: string;
  description: string;
  template: string;
  defaultTemplate: string;
  visible: boolean;
  preferenceKey: "newHandoffAction" | "goalCcAllAction";
}

const DEFAULT_NEW_HANDOFF_TEMPLATE = "SAIHANDOFF - \n\nMISSION:\n\n";
const DEFAULT_GOAL_CC_ALL_TEMPLATE = "/goal cc all";

/**
 * Entry points offered on empty session state after cleanup:
 * - NEW HANDOFF (pre-fills handoff structure for operator)
 * - GOAL CC ALL (pre-fills /goal cc all for operator review)
 * Both use authoritative composer draft API and neither auto-submits.
 */
export function ZaicodeEmptySessionActions({
  className,
  workspacePath,
  workspaceIdentity,
  paneId: _paneId,
}: ZaicodeEmptySessionActionsProps) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeUiPrefs();
  const [inserting, setInserting] = useState<string | null>(null);

  const resolveTarget = () => {
    const navPath = useZaicodeSessionNav.getState().activeWorkspacePath ?? "";
    const targetPath = workspacePath || navPath;
    const targetIdentity = workspaceIdentity;
    return { targetPath, targetIdentity };
  };

  const handleInsert = (id: string, text: string, successMessage: string) => {
    const { targetPath, targetIdentity } = resolveTarget();
    if (!targetPath) {
      toast(fmt("zaicode.emptyActions.noWorkspaceToast"));
      return;
    }

    try {
      setInserting(id);
      const requestId = useZCodeSessionStore
        .getState()
        .requestComposerTextInsert(
          targetPath,
          text,
          targetIdentity,
          undefined,
          "prepend-if-missing",
        );

      if (requestId > 0) {
        toast(successMessage);
      } else {
        toast(fmt("zaicode.emptyActions.notAcceptedToast"));
      }
    } catch (error) {
      toast(fmt("zaicode.emptyActions.insertFailedToast", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setInserting(null);
    }
  };

  const handleNewHandoff = () => {
    const template = prefs.newHandoffTemplate || DEFAULT_NEW_HANDOFF_TEMPLATE;
    handleInsert(
      "new-handoff",
      template,
      fmt("zaicode.emptyActions.handoffToast"),
    );
  };

  const handleGoalCcAll = () => {
    const template = prefs.goalCcAllTemplate || DEFAULT_GOAL_CC_ALL_TEMPLATE;
    handleInsert(
      "goal-cc-all",
      template,
      fmt("zaicode.emptyActions.goalToast"),
    );
  };

  if (!prefs.showNewHandoffAction && !prefs.showGoalCcAllAction) {
    return null;
  }

  return (
    <div
      className={cn("flex flex-wrap items-center gap-2 pt-2", className)}
      data-zaicode-empty-session-actions
    >
      {prefs.showNewHandoffAction ? (
        <ZaicodeRightClickSettings
          title={fmt("zaicode.emptyActions.newHandoffTitle")}
          preferenceKey="newHandoffAction"
          hint={fmt("zaicode.emptyActions.newHandoffHint")}
          panel={
            <div className="flex max-w-[340px] flex-col gap-2 text-ui-xs">
              <ZaicodePrefCheck
                checked={prefs.showNewHandoffAction}
                onChange={(showNewHandoffAction) => prefs.update({ showNewHandoffAction })}
                label={fmt("zaicode.emptyActions.showNewHandoff")}
              />
              <p className="text-foreground-subtle">{fmt("zaicode.emptyActions.newHandoffNote")}</p>
              <ZaicodePrefHeading>{fmt("zaicode.emptyActions.templateHeading")}</ZaicodePrefHeading>
              <textarea
                aria-label={fmt("zaicode.emptyActions.newHandoffTemplateLabel")}
                className="h-20 w-full resize-y border border-border bg-background p-1 font-mono text-ui-xs text-foreground"
                value={prefs.newHandoffTemplate}
                onKeyDown={(e) => e.stopPropagation()}
                onChange={(e) => prefs.update({ newHandoffTemplate: e.target.value })}
              />
              <button
                type="button"
                className="flex items-center gap-1 self-start border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground"
                onClick={() => prefs.update({ newHandoffTemplate: DEFAULT_NEW_HANDOFF_TEMPLATE })}
              >
                <RotateCcw className="size-3" />
                {fmt("zaicode.emptyActions.restoreTemplate")}
              </button>
            </div>
          }
        >
          <button
            type="button"
            className="flex items-center gap-1.5 border border-border bg-background px-2.5 py-1 text-ui-xs font-medium text-foreground shadow-sm hover:border-[var(--zaicode-highlight,var(--color-border-hover))] hover:bg-hover active:bg-hover/80"
            onClick={handleNewHandoff}
            disabled={inserting === "new-handoff"}
            title={fmt("zaicode.emptyActions.newHandoffButtonTitle")}
            data-testid="zaicode-new-handoff-action"
          >
            <FileText className="size-3.5 text-foreground-subtle" />
            <span>{fmt("zaicode.emptyActions.newHandoffWord")}</span>
          </button>
        </ZaicodeRightClickSettings>
      ) : null}

      {prefs.showGoalCcAllAction ? (
        <ZaicodeRightClickSettings
          title={fmt("zaicode.emptyActions.goalCcAllTitle")}
          preferenceKey="goalCcAllAction"
          hint={fmt("zaicode.emptyActions.goalCcAllHint")}
          panel={
            <div className="flex max-w-[340px] flex-col gap-2 text-ui-xs">
              <ZaicodePrefCheck
                checked={prefs.showGoalCcAllAction}
                onChange={(showGoalCcAllAction) => prefs.update({ showGoalCcAllAction })}
                label={fmt("zaicode.emptyActions.showGoalCcAll")}
              />
              <p className="text-foreground-subtle">{fmt("zaicode.emptyActions.goalCcAllNote")}</p>
              <ZaicodePrefHeading>{fmt("zaicode.emptyActions.commandHeading")}</ZaicodePrefHeading>
              <input
                aria-label={fmt("zaicode.emptyActions.goalCcAllTemplateLabel")}
                className="w-full border border-border bg-background p-1 font-mono text-ui-xs text-foreground"
                value={prefs.goalCcAllTemplate}
                onKeyDown={(e) => e.stopPropagation()}
                onChange={(e) => prefs.update({ goalCcAllTemplate: e.target.value })}
              />
              <button
                type="button"
                className="flex items-center gap-1 self-start border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground"
                onClick={() => prefs.update({ goalCcAllTemplate: DEFAULT_GOAL_CC_ALL_TEMPLATE })}
              >
                <RotateCcw className="size-3" />
                {fmt("zaicode.emptyActions.restoreCommand")}
              </button>
            </div>
          }
        >
          <button
            type="button"
            className="flex items-center gap-1.5 border border-border bg-background px-2.5 py-1 text-ui-xs font-medium text-foreground shadow-sm hover:border-[var(--zaicode-highlight,var(--color-border-hover))] hover:bg-hover active:bg-hover/80"
            onClick={handleGoalCcAll}
            disabled={inserting === "goal-cc-all"}
            title={fmt("zaicode.emptyActions.goalCcAllButtonTitle")}
            data-testid="zaicode-goal-cc-all-action"
          >
            <Play className="size-3.5 text-foreground-subtle" />
            <span>{fmt("zaicode.emptyActions.goalCcAllWord")}</span>
          </button>
        </ZaicodeRightClickSettings>
      ) : null}
    </div>
  );
}
