import { useState } from "react";
import { resolveWorkspaceKey, resolveZaicodeAutoPolicy } from "@zcode/shared";
import { Inbox } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";
import { zaicodeCollectCommand, zaicodeOutboxCollectGuard } from "./zaicodeSubOutbox.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZaicodeSubOutbox } from "./useZaicodeSubOutbox.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * SRC-112: the SubSaipen OUTBOX, in one row above the composer.
 *
 * A subSaipen leaves finished work in its OUTBOX and never touches the board.
 * Without a surface, that work sits invisible until someone goes looking, so
 * this row says how many packages are ready and offers the one action the
 * protocol defines: Collect, which is the canonical `saipen collect <producer>`
 * -- SAIPEN keeps admission and decides what becomes a ticket.
 *
 * Auto-continuation is the sidebar's own Auto switch, not a second one here:
 * one meaning for "nothing acts by itself". While it is ON and the composer
 * can send, a newly ready producer collects itself once -- guarded by a
 * signature, so a poll that sees the same package again never sends twice.
 */
export function ZaicodeSubOutboxChip({
  workspacePath,
  workspaceIdentity,
  disabled,
  onCommand,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  disabled: boolean;
  onCommand: (command: string) => boolean | void | Promise<boolean | void>;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const outbox = useZaicodeSubOutbox(workspacePath, workspaceIdentity);
  const platform = useOptionalPlatform();
  const workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  const auto = useZaicodeAuditStore((state) => !state.policySaving && resolveZaicodeAutoPolicy(state, workspaceKey).smartMode);
  const [open, setOpen] = useState(false);
  const producers = outbox?.producers ?? [];

  if (!outbox) return null;
  const { counts } = outbox;
  if (!counts.actionable && !open) return null;

  const label = [
    counts.ready > 0 ? fmt("zaicode.subOutbox.readyCount", { count: counts.ready }) : null,
    counts.blocked > 0 ? fmt("zaicode.subOutbox.blockedCount", { count: counts.blocked }) : null,
    counts.draft > 0 ? fmt("zaicode.subOutbox.inProgress", { count: counts.draft }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const listed = outbox.packages.filter(
    (entry) => entry.status === "ready" || entry.status === "blocked",
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
    <div
      className={cn("flex min-w-0 shrink-0 items-center gap-1", className)}
      data-zaicode-sub-outbox={counts.ready}
    >
      <PopoverTrigger asChild><button
        type="button"
        className="flex h-6 min-w-0 shrink-0 items-center gap-1.5 border border-border px-2 text-ui-xs text-foreground hover:bg-hover"
        title={[
          outbox.readError
            ? fmt("zaicode.subOutbox.couldNotRead", { error: outbox.readError })
            : fmt("zaicode.subOutbox.packagesTitle"),
          label,
          fmt("zaicode.subOutbox.clickFullList"),
        ]
          .filter(Boolean)
          .join("\n")}
        aria-expanded={open}
        aria-label={fmt("zaicode.subOutbox.ariaLabel", { label: label || fmt("zaicode.subOutbox.noWaiting") })}
        data-zaicode-sub-outbox-toggle
      >
        <Inbox className="size-3 shrink-0" />
        <span className="truncate tabular-nums">{counts.ready || counts.blocked || counts.draft || "OUTBOX"}</span>
      </button></PopoverTrigger>
      {counts.ready > 0 ? (
        <button
          type="button"
          className="flex h-6 shrink-0 items-center gap-1.5 border border-[var(--zaicode-highlight,var(--color-border-hover))] px-2 text-ui-xs text-foreground hover:bg-hover disabled:opacity-45"
          disabled={disabled}
          title={fmt("zaicode.subOutbox.collectTitle", { producers: producers.join(", ") })}
          onClick={() => {
            // T-635: the Host can run the canonical collect itself and answer
            // with SAIPEN's own terminal class, so this generation's outcome is
            // recorded and never re-sent. Older hosts keep the chat route.
            const collectDirect = platform?.collectSaipenProducer;
            if (collectDirect) {
              const known = producers.filter((producer) => zaicodeCollectCommand(producer));
              void (async () => {
                for (const producer of known) {
                  const generations = outbox.packages
                    .filter((entry) => entry.status === "ready" && entry.producer === producer)
                    .map((entry) => entry.generation);
                  const result = await collectDirect({ workspacePath, producer });
                  for (const generation of generations) {
                    zaicodeOutboxCollectGuard.recordCollectOutcome(
                      workspaceKey,
                      producer,
                      generation,
                      { status: result.outcome, reason: result.code ?? null },
                    );
                  }
                  const integrated =
                    result.outcome === "INTEGRATED" || result.outcome === "ALREADY_CONSUMED";
                  toast(
                    fmt("zaicode.subOutbox.resultLine", { producer, outcome: result.outcome }) + (result.code ? fmt("zaicode.subOutbox.resultCodeSuffix", { code: result.code }) : ""),
                    integrated ? { durationMs: 5000 } : { variant: "warning", durationMs: 8000 },
                  );
                }
              })().catch((error: unknown) => {
                toast(error instanceof Error ? error.message : fmt("zaicode.subOutbox.collectFailedToast"), {
                  variant: "warning",
                });
              });
              return;
            }
            // T-412: the toast follows the host ACK, not the click.
            const delivery = zaicodeOutboxCollectGuard.collect(
              workspaceKey,
              outbox.packages,
              onCommand,
              true,
            );
            void delivery
              .then((accepted) => {
                if (accepted.length > 0)
                  toast(fmt("zaicode.subOutbox.collectingToast", { names: accepted.join(", ") }), { durationMs: 5000 });
              })
              .catch((error: unknown) => {
                toast(
                  error instanceof Error ? error.message : fmt("zaicode.subOutbox.collectRefusedToast"),
                  { variant: "warning" },
                );
              });
          }}
          data-zaicode-sub-outbox-collect={producers.join(",")}
        >
          {fmt("zaicode.subOutbox.collectWord")}
        </button>
      ) : null}
      {open ? (
        <PopoverContent side="top" align="end" className="max-w-[min(420px,90vw)]"><div className="flex min-w-0 flex-col gap-0.5 text-ui-xs text-foreground-subtlest">
          {listed.length === 0 ? (
            <span>{fmt("zaicode.subOutbox.noneWaitingLine")}</span>
          ) : (
            listed.map((entry) => (
              <span key={entry.id} className="truncate" title={entry.summary ?? entry.title}>
                <span className={entry.critical ? "text-destructive" : undefined}>
                  {entry.id} · {entry.status}
                </span>
                {entry.severity ? ` ${entry.severity}` : ""} — {entry.title}
              </span>
            ))
          )}
        </div></PopoverContent>
      ) : null}
    </div>
    </Popover>
  );
}
