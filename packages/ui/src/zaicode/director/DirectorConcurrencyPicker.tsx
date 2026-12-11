import type { ZaicodeDirectorConcurrencyMode } from "@zcode/shared";

/**
 * SAIHANDOFF XXVI: concurrent audits are unlimited by default.
 *
 * The old closed set of four buttons encoded a product ceiling that no longer
 * exists. UNLIMITED and ADAPTIVE carry no number at all; only CUSTOM asks for
 * one, and that number is bounded by the representation limit, never by four.
 */
export function DirectorConcurrencyPicker(props: {
  label: string;
  mode: ZaicodeDirectorConcurrencyMode;
  limit: string;
  onChangeMode: (mode: ZaicodeDirectorConcurrencyMode) => void;
  onChangeLimit: (limit: string) => void;
  labels: { unlimited: string; adaptive: string; custom: string };
}) {
  const modes: Array<{ mode: ZaicodeDirectorConcurrencyMode; label: string }> = [
    { mode: "unlimited", label: props.labels.unlimited },
    { mode: "adaptive", label: props.labels.adaptive },
    { mode: "custom", label: props.labels.custom },
  ];
  return (
    <div className="grid gap-1 text-ui-xs">
      <span>{props.label}</span>
      <div className="flex items-center gap-1" role="group" aria-label={props.label}>
        {modes.map((entry) => {
          const active = props.mode === entry.mode;
          const testId =
            entry.mode === "custom"
              ? "ai-director-concurrency-custom"
              : `ai-director-concurrency-${entry.mode}`;
          return (
            <button
              key={entry.mode}
              type="button"
              aria-pressed={active}
              data-testid={testId}
              className={`min-h-6 border px-2 ${active ? "border-foreground bg-surface-hover text-foreground" : "border-border bg-background text-foreground-subtle hover:bg-surface-hover"}`}
              onClick={() => props.onChangeMode(entry.mode)}
            >
              {entry.label}
            </button>
          );
        })}
        {props.mode === "custom" ? (
          <input
            aria-label={props.labels.custom}
            data-testid="ai-director-max-concurrency"
            inputMode="numeric"
            className="h-6 w-14 border border-border bg-background px-1 text-foreground"
            value={props.limit}
            onChange={(event) => props.onChangeLimit(event.target.value)}
          />
        ) : null}
      </div>
    </div>
  );
}
