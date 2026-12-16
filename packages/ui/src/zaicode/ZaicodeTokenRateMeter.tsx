import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatZaicodeTokenRate, useZaicodeTokenRate } from "./zaicodeTokenRate.js";

/**
 * Tokens-per-second meter on the composer toolbar, next to the context meter.
 * While the model writes: a live estimate ("~38 tok/s"); once the provider has
 * counted the request: its exact output speed ("42 tok/s"), kept until the next
 * request of this session. Nothing measured yet: nothing shown.
 */
export function ZaicodeTokenRateMeter({
  sessionId,
  className,
}: {
  sessionId: string | null;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const reading = useZaicodeTokenRate(sessionId);
  if (!reading) return null;
  const seconds = (reading.durationMs / 1000).toFixed(1);
  const tokens = Math.round(reading.tokens);
  const title = reading.estimated
    ? intl.formatMessage(
        {
          id: "zaicode.tokenRate.estimatedTitle",
          defaultMessage:
            "Output speed while the model writes, estimated from the streamed text: about {tokens} tokens in {seconds} s",
        },
        { tokens, seconds },
      )
    : intl.formatMessage(
        {
          id: "zaicode.tokenRate.exactTitle",
          defaultMessage:
            "Output speed of the last model reply, counted by the provider: {tokens} tokens in {seconds} s",
        },
        { tokens, seconds },
      );
  return (
    <span
      className={cn(
        // Fixed minimum width: a changing digit count does not re-fit the toolbar every tick.
        "flex min-w-[9ch] shrink-0 items-center justify-end px-1 text-ui-xs tabular-nums data-[composer-compact=true]:hidden",
        reading.estimated ? "text-foreground-subtlest" : "text-foreground-subtle",
        className,
      )}
      data-zaicode-token-rate={Math.round(reading.tokensPerSecond)}
      data-zaicode-token-rate-estimated={reading.estimated}
      // First to go when the toolbar is short of room.
      data-composer-collapse-priority="0"
      title={title}
    >
      {formatZaicodeTokenRate(reading)}
    </span>
  );
}
