import { X } from "lucide-react";
import { createPortal } from "react-dom";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { useZaicodeActions } from "./zaicodeActions.js";
import { useZaicodeUsage, zaicodeUsageSurface } from "./zaicodeUsage.js";
import { ZaicodeUsageView } from "./ZaicodeUsageView.js";
import { ZaicodeSaipenSidePane } from "./ZaicodeSaipenSidePane.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";
import { ZaicodeResizableInspector } from "./ZaicodeResizableInspector.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** Inspectors also work over a centered draft, before a workspace pane is visible. */
export function ZaicodeGlobalSidebars() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const swapped = useZaicodeSidebarPrefs((state) => state.sidebarsSwapped);
  const storedTarget = useZaicodeActions((state) => state.saipenSidebar);
  const setTarget = useZaicodeActions((state) => state.setSaipenSidebar);
  const workspaceOpener = useZaicodeActions((state) => state.openSaipen);
  const target = workspaceOpener ? null : storedTarget;
  const usageMode = useZaicodeUsage((state) => state.mode);
  // T-319: the exact complement of the workspace layout's condition -- this
  // portal draws a reading only while no visible workspace owns its panes.
  // 只有 global 分支属于 portal；!= none 会把 workspace 的 page/sidebar 也重复挂载。
  const usage = zaicodeUsageSurface(usageMode, Boolean(workspaceOpener)) === "global";
  const fullPage = usage && usageMode === "page";
  if (!target && !usage) return null;
  return createPortal(
    <ZaicodeResizableInspector fixed fullPage={fullPage} side={swapped ? "left" : "right"} label={usage ? fmt("zaicode.globalSidebars.9routerUsage", { mode: usageMode }) : fmt("zaicode.globalSidebars.saipenSidebar")}>
      {usage ? (
        <ScopedErrorBoundary scope="zaicode-global-usage" resetKeys={[usageMode]} variant="panel" className="h-full">
          <ZaicodeUsageView sidebar={usageMode === "sidebar"} />
        </ScopedErrorBoundary>
      ) : target ? (
        <>
          <header className="flex shrink-0 items-center gap-2 border-b border-border p-2 text-ui-xs">
            <strong className="mr-auto truncate" title={target.workspacePath}>SAIPEN · {target.workspacePath}</strong>
            <button type="button" aria-label={fmt("zaicode.globalSidebars.closeSaipenSidebar")} onClick={() => setTarget(null)}>
              <X className="size-4" />
            </button>
          </header>
          <ScopedErrorBoundary scope="zaicode-global-saipen" resetKeys={[target.workspacePath, target.workspaceIdentity]} variant="panel" className="min-h-0 flex-1">
            <ZaicodeSaipenSidePane workspacePath={target.workspacePath} workspaceIdentity={target.workspaceIdentity} className="h-full" />
          </ScopedErrorBoundary>
        </>
      ) : null}
    </ZaicodeResizableInspector>, document.body,
  );
}
