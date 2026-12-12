import { useCallback, useMemo, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useZaicodeDisabledProjects } from "./zaicodeProjectSwitch.js";
import { useZaicodeSessionRoles, zaicodeRoleFromTitle } from "./zaicodeSessionRoles.js";
import { useZaicodeMainSessions } from "./zaicodeMainSession.js";
import { applyZaicodeMainBulkAssign, type ZaicodeMainBulkProject } from "./zaicodeMainBulkAssign.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

interface SessionGroupLike {
  workspacePath: string;
  workspaceIdentity?: string;
  items: readonly ZCodeTaskMeta[];
}

/**
 * Right-click on "Project = MAIN": assign MAIN across every registered project
 * in one command (SRC-290). SET ALL, never TOGGLE ALL — a valid MAIN is left
 * exactly as it is, and nothing is created, started or stopped here.
 *
 * The command enumerates the tabs the sidebar already loaded, so projects
 * hidden by filtering, a collapsed group, a folded slot or virtualization are
 * all included; a switched-off project is counted and left off.
 */
export function ZaicodeMainBulkAssignMenu({
  open,
  onOpenChange,
  tabs,
  sessionGroups,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tabs: readonly WorkspaceTabState[];
  sessionGroups: ReadonlyMap<string, SessionGroupLike>;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const disabledKeys = useZaicodeDisabledProjects((state) => state.keys);
  const [busy, setBusy] = useState(false);
  const disabledSet = useMemo(() => new Set(disabledKeys), [disabledKeys]);

  const projects = useMemo<ZaicodeMainBulkProject[]>(
    () =>
      tabs.map((tab) => {
        const key = tab.workspaceIdentity?.trim() || tab.workspacePath;
        const group = sessionGroups.get(key);
        const items = group?.items ?? [];
        return {
          key,
          name: tab.label?.trim() || tab.workspacePath,
          disabled: disabledSet.has(key),
          // Archived rows live in their own section and are not offered here.
          sessions: items.map((item) => ({
            sessionId: item.taskId,
            title: item.title || fmt("zaicode.bulkAssign.untitledSession"),
            updatedAt: item.updatedAt,
            role: resolveSessionRole(item),
          })),
        };
      }),
    [tabs, sessionGroups, disabledSet],
  );

  const run = useCallback(() => {
    if (busy || projects.length === 0) return;
    setBusy(true);
    try {
      const store = useZaicodeMainSessions.getState();
      const result = applyZaicodeMainBulkAssign(projects, store);
      const { plan } = result;
      const total = plan.assigned + plan.unchanged + plan.pending + plan.skipped;
      const head = !result.persisted
        ? fmt("zaicode.bulkAssign.notSavedToast")
        : plan.assigned === 0 && plan.pending === 0
          ? fmt("zaicode.bulkAssign.nothingToast")
          : fmt("zaicode.bulkAssign.completeToast");
      const counts =
        fmt("zaicode.bulkAssign.headLine", { total, unchanged: plan.unchanged }) +
        fmt("zaicode.bulkAssign.countsLine", { assigned: plan.assigned, pending: plan.pending, skipped: plan.skipped });
      const pendingNames = plan.outcomes
        .filter((outcome) => outcome.kind === "pending")
        .map((outcome) => outcome.name)
        .join(", ");
      const message = pendingNames
        ? `${head}\n${counts}\n${fmt("zaicode.bulkAssign.pendingLine", { names: pendingNames })}`
        : `${head}\n${counts}`;
      onOpenChange(false);
      toast(message, {
        ...(result.persisted ? {} : { variant: "warning" as const }),
        ...(plan.assigned + plan.pending > 0
          ? { actionLabel: fmt("zaicode.bulkAssign.undoToast"), onAction: () => result.undo() }
          : {}),
      });
    } finally {
      setBusy(false);
    }
  }, [busy, fmt, projects, onOpenChange]);

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      {/* The visible tab keeps its plain left-click; this is its keyboard path. */}
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="sr-only"
          data-zaicode-main-bulk-trigger=""
          title={fmt("zaicode.bulkAssign.menuTitle")}
        >
          {fmt("zaicode.bulkAssign.triggerWord")}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64">
        <DropdownMenuLabel>{fmt("zaicode.bulkAssign.menuWord")}</DropdownMenuLabel>
        <DropdownMenuItem
          disabled={busy || projects.length === 0}
          data-zaicode-main-bulk-assign=""
          title={fmt("zaicode.bulkAssign.itemTitle")}
          onSelect={run}
        >
          <span className="w-4 text-center text-[var(--zaicode-highlight,var(--color-warning))]">
            ◆
          </span>
          {fmt("zaicode.bulkAssign.makeAllItem")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <div className="px-2 py-1 text-ui-caption text-foreground-subtle">
          {fmt("zaicode.bulkAssign.setAllNote")}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A persistent subSaipen role recorded for the session, else the one its title was born with. */
function resolveSessionRole(item: ZCodeTaskMeta) {
  const stored = useZaicodeSessionRoles.getState().bySession[item.taskId];
  return stored ?? zaicodeRoleFromTitle(item.title);
}
