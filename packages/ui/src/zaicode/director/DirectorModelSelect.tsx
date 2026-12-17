import { directorModelChoiceId, directorModelOptions, type DirectorModelChoice } from "./directorConfig.js";

/** One model field of the Director form; `value` is the stored picker value, reasoning level included. */
export function DirectorModelSelect(props: {
  label: string;
  emptyLabel: string;
  models: readonly DirectorModelChoice[];
  value: string;
  /** A stored value whose entry this field must not offer. */
  exclude?: string;
  disabled?: boolean;
  testId?: string;
  onPick: (modelId: string) => void;
}) {
  const excluded = props.exclude ? directorModelChoiceId(props.models, props.exclude) : null;
  return (
    <label className="grid gap-1 text-ui-xs">
      <span>{props.label}</span>
      <select
        className="min-h-6 border border-border bg-background px-1 text-foreground focus-visible:outline focus-visible:outline-1"
        value={directorModelChoiceId(props.models, props.value)}
        onChange={(event) => props.onPick(event.target.value)}
        disabled={props.disabled}
        data-testid={props.testId}
      >
        <option value="">{props.emptyLabel}</option>
        {directorModelOptions(props.models, props.value)
          .filter((model) => model.id !== excluded)
          .map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
      </select>
    </label>
  );
}
