import type { ZaicodeUpdateComponent, ZaicodeUpdateComponentId, ZaicodeUpdateStatus } from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  applyZaicodeUpdates,
  checkZaicodeUpdates,
  setZaicodeUpdateAuto,
  useZaicodeUpdates,
  zaicodeUpdatesAvailable,
} from "@/zaicode/zaicodeUpdatesStore.js";
import { uiLocale } from "@/i18n/activeText.js";

/**
 * Settings -> ZAICODE -> Updates (T-134): ZAICODE is four repositories that
 * work as one -- the workspace (launcher, installer), the app, SAIPEN and
 * SAIMAIL. Each row updates on its own, by hand or by itself; local work in a
 * clone is never touched (it is reported and left as it is).
 */

const STATUS_TEXT_ID: Record<ZaicodeUpdateStatus, { labelId: string; tone: "good" | "news" | "warn" | "dim" | "bad" }> = {
  current: { labelId: "zaicode.settings.updates.statusCurrent", tone: "good" },
  available: { labelId: "zaicode.settings.updates.statusAvailable", tone: "news" },
  updated: { labelId: "zaicode.settings.updates.statusUpdated", tone: "good" },
  ahead: { labelId: "zaicode.settings.updates.statusAhead", tone: "dim" },
  diverged: { labelId: "zaicode.settings.updates.statusDiverged", tone: "warn" },
  "local-changes": { labelId: "zaicode.settings.updates.statusLocalChanges", tone: "warn" },
  missing: { labelId: "zaicode.settings.updates.statusMissing", tone: "dim" },
  offline: { labelId: "zaicode.settings.updates.statusOffline", tone: "warn" },
  failed: { labelId: "zaicode.settings.updates.statusFailed", tone: "bad" },
};

const TONE: Record<"good" | "news" | "warn" | "dim" | "bad", string> = {
  good: "text-[var(--color-success)]",
  news: "text-[var(--zaicode-highlight,var(--color-warning))]",
  warn: "text-[var(--color-warning)]",
  dim: "text-foreground-subtlest",
  bad: "text-[var(--color-destructive)]",
};

function ago(at: number | null, fmt: (id: string, values?: Record<string, string | number>) => string): string {
  if (!at) return fmt("zaicode.settings.updates.never");
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return fmt("zaicode.settings.updates.justNow");
  if (minutes < 60) return fmt("zaicode.settings.updates.minAgo", { minutes });
  const hours = Math.round(minutes / 60);
  return hours < 48 ? fmt("zaicode.settings.updates.hAgo", { hours }) : new Date(at).toLocaleDateString(uiLocale());
}

function Row({

  entry,
  auto,
  busy,
  managed,
}: {
  entry: ZaicodeUpdateComponent;
  auto: boolean;
  busy: boolean;
  managed: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const status = STATUS_TEXT_ID[entry.status];
  return (
    <div className="flex flex-col gap-1 border-t border-border/60 py-2 first:border-t-0" data-zaicode-update-component={entry.id} data-status={entry.status}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-40 text-ui-sm text-foreground">{entry.title}</span>
        <span className="text-ui-xs tabular-nums text-foreground-subtle" title={entry.head ?? ""}>
          {entry.version !== "unknown" ? entry.version : ""}
          {entry.head ? ` · ${entry.head.slice(0, 8)}` : ""}
          {entry.branch ? ` · ${entry.branch}` : ""}
        </span>
        <span className={cn("text-ui-xs", TONE[status.tone])} title={entry.detail}>
          {busy ? fmt("zaicode.settings.updates.working") : fmt(status.labelId)}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1 text-ui-xs text-foreground-subtle" title={managed ? fmt("zaicode.settings.updates.byItselfTitle") : fmt("zaicode.settings.updates.devCheckoutTitle")}>
            <Switch checked={auto} onCheckedChange={(checked) => void setZaicodeUpdateAuto(entry.id, checked)} aria-label={fmt("zaicode.settings.updates.byItselfAria", { title: entry.title })} />
            {fmt("zaicode.settings.updates.byItself")}
          </label>
          <Button size="sm" variant="outline" disabled={busy || entry.status !== "available"} onClick={() => void applyZaicodeUpdates([entry.id])}>
            {fmt("zaicode.settings.updates.updateButton")}
          </Button>
        </span>
      </div>
      {entry.detail && entry.status !== "current" ? <p className="text-ui-xs text-foreground-subtlest">{entry.detail}</p> : null}
      {entry.subjects.length > 0 && entry.status === "available" ? (
        <ul className="ml-3 list-disc text-ui-xs text-foreground-subtle">
          {entry.subjects.map((line, index) => (
            <li key={index} className="truncate">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ZaicodeUpdatesSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const state = useZaicodeUpdates((store) => store.state);
  const error = useZaicodeUpdates((store) => store.error);
  if (!zaicodeUpdatesAvailable()) return null;
  const busy = state?.busy ?? null;
  const busyIds = new Set<ZaicodeUpdateComponentId>(state?.busyComponents ?? []);
  const ready = (state?.components ?? []).filter((entry) => entry.status === "available");
  return (
    <section className="border border-border bg-card p-4" data-zaicode-updates>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.updates.title")}</h2>
        <span className="text-ui-xs text-foreground-subtlest">
          {fmt("zaicode.settings.updates.checkedLine", { ago: ago(state?.lastCheckAt ?? null, fmt) })}
          {state?.lastUpdateAt ? fmt("zaicode.settings.updates.lastUpdateSuffix", { ago: ago(state.lastUpdateAt, fmt) }) : ""}
        </span>
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={Boolean(busy) || !state?.installRoot} onClick={() => void checkZaicodeUpdates()}>
            {busy === "check" ? fmt("zaicode.settings.updates.checking") : fmt("zaicode.settings.updates.checkNow")}
          </Button>
          <Button size="sm" disabled={Boolean(busy) || ready.length === 0} onClick={() => void applyZaicodeUpdates(ready.map((entry) => entry.id))}>
            {busy === "update" ? fmt("zaicode.settings.updates.updating") : ready.length > 1 ? fmt("zaicode.settings.updates.updateAllCount", { count: ready.length }) : fmt("zaicode.settings.updates.updateAll")}
          </Button>
        </span>
      </div>
      <p className="mt-1 text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.updates.intro")}</p>
      {state && !state.managed && state.installRoot ? (
        <p className="mt-1 text-ui-xs text-[var(--color-warning)]">{fmt("zaicode.settings.updates.devCheckoutNote", { root: state.installRoot })}</p>
      ) : null}
      {state?.error || error ? <p className="mt-1 text-ui-xs text-[var(--color-destructive)]">{state?.error ?? error}</p> : null}
      <div className="mt-2">
        {(state?.components ?? []).length === 0 ? (
          <p className="text-ui-xs text-foreground-subtlest">{busy ? fmt("zaicode.settings.updates.askingGithub") : fmt("zaicode.settings.updates.notCheckedYet")}</p>
        ) : (
          state!.components.map((entry) => (
            <Row key={entry.id} entry={entry} auto={state!.auto[entry.id]} busy={busyIds.has(entry.id)} managed={state!.managed} />
          ))
        )}
      </div>
    </section>
  );
}
