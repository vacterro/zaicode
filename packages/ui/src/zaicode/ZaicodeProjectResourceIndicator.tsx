import { memo } from "react";
import { formatProjectBytes, projectResourceWorkspaceKey } from "@zcode/shared";
import { useZaicodeProjectResources } from "./zaicodeProjectResourceStore.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";

export const ZaicodeProjectResourceIndicator = memo(function ZaicodeProjectResourceIndicator({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const mode = useZaicodeSidebarPrefs((state) => state.resourceIndicators);
  const key = projectResourceWorkspaceKey(workspacePath, workspaceIdentity);
  const label = useZaicodeProjectResources(({ byProject }) => {
    if (mode === "off") return null;
    const row = byProject.get(key);
    const cpu = row?.cpuPercent == null ? "—" : `${Math.round(row.cpuPercent)}%`;
    if (mode === "cpu") return `CPU ${cpu}`;
    const ram = formatProjectBytes(row?.memoryBytes ?? null);
    const resources = `CPU ${cpu} · ${ram}`;
    return mode === "detailed" ? `${resources} · ${row?.processCount ?? "—"} proc` : resources;
  });
  return label === null ? null : (
    <span
      className="max-w-[45%] shrink-0 truncate text-ui-xs tabular-nums text-foreground-subtle"
      data-zaicode-project-resources={mode}
      title={label}
    >
      {label}
    </span>
  );
});
