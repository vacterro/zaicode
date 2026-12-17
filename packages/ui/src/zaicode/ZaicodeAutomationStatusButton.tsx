import { useState, type ReactNode } from "react";
import type { IZaicodeAuditService } from "@zcode/services";
import { CheckCheck, ChevronDown } from "lucide-react";
import { resolveZaicodeAutoPolicy } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import type { ZaicodeSessionBrief } from "./zaicodeContinue.js";
import { openZaicodeSession } from "./zaicodeSessionNav.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { ZaicodeProjectAutomationControls, reviewerPolicyOf } from "./ZaicodeReviewerSettings.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Calm operator pass: ONE status button ("Auto: Off · Done 0 ▾") for the
 * sidebar automation trio. It reads at a glance (a dot: green = unseen DONE,
 * gold = automation on, grey = quiet) and opens one small panel holding the
 * AUTO + REV switches and the DONE inbox — the exact controls, handlers,
 * tooltips and data attributes that used to sit as three always-visible
 * big buttons. `sessionLine` labels each DONE row; `onOpenNextDone` is the
 * strip's existing next-unseen opener.
 *
 * Without `lead` it stands beside CONTINUE ALL and is as wide as its words:
 * the dot, DONE and the count. Auto and the reviewer are in its tooltip.
 */
export function ZaicodeAutomationStatusButton({
  audits,
  workspaceKey = "",
  projectName = "",
  done,
  interrupted,
  sessionLine,
  onOpenNextDone,
  lead,
  continuable = 0,
}: {
  audits: IZaicodeAuditService | null;
  workspaceKey?: string;
  projectName?: string;
  done: readonly ZaicodeSessionBrief[];
  interrupted: readonly ZaicodeSessionBrief[];
  sessionLine: (session: ZaicodeSessionBrief) => string;
  onOpenNextDone: () => boolean;
  /** T-802: the folded block: this line stands for CONTINUE ALL too, and its panel starts with that button. */
  lead?: ReactNode;
  /** How many stopped runs that button would continue. */
  continuable?: number;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const [open, setOpen] = useState(false);
  const auto = useZaicodeAuditStore();
  const key = workspaceKey.trim();
  const policy = resolveZaicodeAutoPolicy(auto, key);
  const rev = reviewerPolicyOf(auto, key);
  const on = policy.smartMode || rev.mode !== "off";
  const big =
    "flex min-h-9 h-auto min-w-0 items-center justify-center gap-1.5 border px-2 py-1 text-ui-sm font-semibold leading-tight disabled:cursor-default disabled:opacity-45";
  const openSession = (session: ZaicodeSessionBrief) => {
    setOpen(false);
    openZaicodeSession({
      sessionId: session.sessionId,
      title: session.title,
      workspacePath: session.workspacePath,
      ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
    });
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex min-h-7 min-w-0 items-center justify-center gap-1.5 border px-2 py-0.5 text-ui-xs leading-tight hover:bg-hover",
            lead ? "w-full" : "shrink-0",
            on || done.length > 0 ? "border-border text-foreground" : "border-border text-foreground-subtle",
          )}
          title={fmt("zaicode.automationStatus.title", { auto: policy.smartMode ? fmt("zaicode.automationStatus.onWord") : fmt("zaicode.automationStatus.offWord"), reviewer: rev.mode === "off" ? fmt("zaicode.automationStatus.offWord") : rev.mode.toUpperCase(), done: done.length, interrupted: interrupted.length > 0 ? fmt("zaicode.automationStatus.interruptedSuffix", { count: interrupted.length }) : "" })}
          aria-label={fmt("zaicode.automationStatus.aria", { auto: policy.smartMode ? fmt("zaicode.automationStatus.onLower") : fmt("zaicode.automationStatus.offLower"), reviewer: rev.mode, done: done.length })}
          aria-expanded={open}
          data-zaicode-status-button=""
        >
          <span
            className={cn(
              "size-2 shrink-0",
              done.length > 0
                ? "bg-[var(--color-success)]"
                : on
                  ? "bg-[var(--zaicode-highlight,var(--color-warning))]"
                  : "bg-foreground-subtlest",
            )}
            aria-hidden="true"
          />
          <span className="truncate">
            {lead
              ? fmt("zaicode.automationStatus.buttonLabel", { auto: policy.smartMode ? fmt("zaicode.automationStatus.onWord") : fmt("zaicode.automationStatus.offWord"), done: done.length })
              : `${fmt("zaicode.automationStatus.doneWord")} ${done.length}`}
            {interrupted.length > 0 ? ` · ‖${interrupted.length}` : ""}
            {lead && continuable > 0 ? ` · ▶${continuable}` : ""}
          </span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="bottom" className="w-72 max-w-[90vw] gap-2 p-2">
        {lead}
        <div className="flex flex-col gap-1" data-zaicode-automation-controls>
          <ZaicodeProjectAutomationControls
            audits={audits}
            className={big}
            workspaceKey={workspaceKey}
            projectName={projectName}
          />
        </div>
        <div className="border-t border-border pt-1.5">
          <div className="flex items-center gap-1.5 px-1 pb-1 text-ui-xs text-foreground-subtle">
            <CheckCheck className="size-3.5 shrink-0" aria-hidden="true" />
            <span>
              {fmt("zaicode.automationStatus.doneLine", { done: done.length, interrupted: interrupted.length > 0 ? fmt("zaicode.automationStatus.interruptedSuffix2", { count: interrupted.length }) : "" })}
            </span>
          </div>
          {done.length === 0 && interrupted.length === 0 ? (
            <span className="px-1 text-ui-xs text-foreground-subtlest">{fmt("zaicode.automationStatus.nothingNew")}</span>
          ) : (
            <div className="flex flex-col">
              {done.map((session) => (
                <button
                  key={session.sessionId}
                  type="button"
                  className="truncate px-1 py-0.5 text-left text-ui-xs text-foreground hover:bg-hover"
                  onClick={() => openSession(session)}
                >
                  {sessionLine(session)}
                </button>
              ))}
              {interrupted.length > 0 ? (
                <>
                  <span className="mt-1 border-t border-border px-1 pt-1 text-ui-xs text-[#e0a03c]">{fmt("zaicode.automationStatus.interruptedHeader")}</span>
                  {interrupted.map((session) => (
                    <button
                      key={session.sessionId}
                      type="button"
                      className="truncate px-1 py-0.5 text-left text-ui-xs text-foreground hover:bg-hover"
                      onClick={() => openSession(session)}
                    >
                      ‖ {sessionLine(session)}
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          )}
          <button
            type="button"
            className={cn(
              big,
              "mt-1.5 w-full",
              done.length > 0
                ? "border-[var(--color-success)] text-[var(--color-success)] hover:bg-hover"
                : "border-border text-foreground-subtle",
            )}
            disabled={done.length === 0}
            title={
              done.length > 0
                ? fmt("zaicode.automationStatus.openNextTitle", { list: done.map(sessionLine).join("\n") })
                : fmt("zaicode.automationStatus.nothingNew")
            }
            onClick={() => {
              if (onOpenNextDone()) setOpen(false);
            }}
            data-zaicode-next-done={done.length}
          >
            <CheckCheck className="size-4 shrink-0" />
            {fmt("zaicode.automationStatus.doneWord")}
            <span className="tabular-nums">{done.length}</span>
            {interrupted.length > 0 ? (
              <span
                className="text-ui-xs font-normal text-[#e0a03c]"
                title={fmt("zaicode.automationStatus.interruptedNotDone", { count: interrupted.length })}
              >
                ‖{interrupted.length}
              </span>
            ) : null}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
