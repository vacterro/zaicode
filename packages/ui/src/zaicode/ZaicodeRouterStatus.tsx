import { useState } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeRouterSetup, zaicodeRouterSupervisorLabel } from "./zaicodeRouterSetup.js";

const DISMISS_KEY = "zaicode-router-status-dismissed-v1";

function readDismissedSignature(): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(DISMISS_KEY) : null;
  } catch {
    return null;
  }
}

/** Read-only projection of the main router owner; compact banners are calm and dismissible. */
export function ZaicodeRouterStatus({ compact = false }: { compact?: boolean }) {
  const { intl } = useZCodeIntl();
  const host = useZaicodeRouterSetup((value) => value.host);
  const [dismissedSig, setDismissedSig] = useState<string | null>(() => readDismissedSignature());
  const state = host?.supervisor;
  if (!state || (compact && (state.status === "preferred" || state.status === "restored"))) return null;
  const signature = `${state.status}:${state.failure ?? ""}`;
  if (compact && dismissedSig === signature) return null;
  const label = zaicodeRouterSupervisorLabel(host);
  const dismiss = () => {
    setDismissedSig(signature);
    try {
      localStorage.setItem(DISMISS_KEY, signature);
    } catch {
      // Ignore storage failures when dismissing an ephemeral banner.
    }
  };
  if (compact) {
    return (
      <div
        role="status"
        data-zaicode-router-supervisor={state.status}
        title={state.failure ?? label ?? undefined}
        className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-1 text-ui-xs text-foreground-subtle"
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <button
          type="button"
          aria-label={intl.formatMessage({ id: "zaicode.router.status.dismiss" })}
          data-zaicode-router-status-dismiss
          className="shrink-0 px-1 hover:bg-hover"
          onClick={dismiss}
        >
          ×
        </button>
      </div>
    );
  }
  return (
    <div
      role="status"
      data-zaicode-router-supervisor={state.status}
      title={state.failure ?? label ?? undefined}
      className={state.status === "unavailable" ? "text-destructive" : "text-foreground-subtle"}
    >
      {label}
    </div>
  );
}
