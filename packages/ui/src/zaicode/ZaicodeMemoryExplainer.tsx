import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Memory in plain words (Settings -> Memory, ZAICODE): what gets remembered,
 * when, where it lives, what it costs and how to steer it. The facts mirror
 * the agent runtime: one Markdown file per fact under
 * `~/.zcode/cli/memories/projects/<project>-<hash>/memory/`, an index
 * (MEMORY.md) read at the start of each new session, and an automatic
 * extraction pass after conversations while the switch is on.
 */
export function ZaicodeMemoryExplainer({ enabled }: { enabled: boolean }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [open, setOpen] = useState(!enabled);
  return (
    <section className="border border-border bg-card p-3 text-ui-xs" data-zaicode-memory-explainer>
      <button
        type="button"
        className="flex w-full items-center gap-1 text-left text-ui-sm text-foreground"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {fmt("zaicode.memoryExplainer.title")}
        <span className="ml-2 text-ui-xs text-foreground-subtle">
          {fmt(enabled ? "zaicode.memoryExplainer.onLine" : "zaicode.memoryExplainer.offLine")}
        </span>
      </button>
      {open ? (
        <div className="mt-2 flex flex-col gap-2 text-foreground">
          <p className="text-foreground-subtle">{fmt("zaicode.memoryExplainer.intro")}</p>
          <ol className="flex list-decimal flex-col gap-1 pl-4">
            <li>
              <strong className="font-normal text-foreground">{fmt("zaicode.memoryExplainer.itLearns")}</strong>{" "}
              <span className="text-foreground-subtle">{fmt("zaicode.memoryExplainer.learnsBody")}</span>
            </li>
            <li>
              <strong className="font-normal text-foreground">{fmt("zaicode.memoryExplainer.itRemembers")}</strong>{" "}
              <span className="text-foreground-subtle">{fmt("zaicode.memoryExplainer.remembersBody")}</span>
            </li>
            <li>
              <strong className="font-normal text-foreground">{fmt("zaicode.memoryExplainer.youSteer")}</strong>{" "}
              <span className="text-foreground-subtle">{fmt("zaicode.memoryExplainer.steerBody")}</span>
            </li>
          </ol>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-foreground-subtle">
            <span>{fmt("zaicode.memoryExplainer.whereLabel")}</span>
            <code className="break-all text-foreground">~/.zcode/cli/memories/projects/&lt;project&gt;/memory/</code>
            <span>{fmt("zaicode.memoryExplainer.costLabel")}</span>
            <span>{fmt("zaicode.memoryExplainer.costText")}</span>
            <span>{fmt("zaicode.memoryExplainer.whoLabel")}</span>
            <span>{fmt("zaicode.memoryExplainer.whoText")}</span>
            <span>{fmt("zaicode.memoryExplainer.whenLabel")}</span>
            <span>{fmt("zaicode.memoryExplainer.whenText")}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
