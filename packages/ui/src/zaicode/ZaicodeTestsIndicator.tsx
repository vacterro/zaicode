import { FlaskConical } from "lucide-react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { withZaicodeHighlight } from "./zaicodeHighlights.js";
import { useZaicodeModelHighlight } from "./useZaicodeModelHighlight.js";

export function ZaicodeTestsIndicator({ count, commands = [], project = false }: { count: number; commands?: readonly string[]; project?: boolean }) {
  const light = useZaicodeModelHighlight(project ? "projectTests" : "sessionTests", count > 0);
  const { intl } = useZCodeIntl();
  if (!count) return null;
  const label = intl.formatMessage({ id: "zaicode.tests.runningTitle" }, { count });
  return <span {...withZaicodeHighlight({ className: "inline-flex shrink-0 items-center gap-0.5 text-ui-xs text-foreground-subtle", title: [label, ...commands].join("\n") }, light)} aria-label={label} data-zaicode-tests={project ? "project" : "session"}>
    <FlaskConical className="size-3.5" aria-hidden="true" />{intl.formatMessage({ id: "zaicode.tests.word" })}{count > 1 ? ` ${count}` : ""}
  </span>;
}
