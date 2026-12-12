import { useEffect, useState } from "react";
import {
  DEFAULT_ZAICODE_SPLASH_OPTIONS,
  ZAICODE_SPLASH_MAX_WAIT_SECONDS,
  zaicodeSplashSize,
  type ZaicodeSplashFit,
  type ZaicodeSplashOptions,
  type ZaicodeSplashPrefsInput,
  type ZaicodeSplashPrefsState,
  type ZaicodeSplashScale,
} from "@zcode/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { ZaicodePrefCheck, ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { mirrorZaicodeSplashBoot } from "@/zaicode/zaicodeSplashMirror.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Settings -> ZAICODE -> Start-up splash (SRC-049, SRC-060). The picture that
 * appears the moment ZAICODE starts (launcher and app) is the operator's:
 * switch it off, pick any picture, choose how it fills the box and how big the
 * box is, and whether it stays until the interface is fully loaded.
 *
 * SRC-060: this card was locked for every operator. The desktop platform
 * adapter never passed the two splash calls through, so `prefs` stayed null
 * and every control stayed disabled.
 */

const FIT_OPTIONS: readonly { value: ZaicodeSplashFit; labelId: string; hintId: string }[] = [
  { value: "contain", labelId: "zaicode.settings.splash.fitContainLabel", hintId: "zaicode.settings.splash.fitContainHint" },
  { value: "cover", labelId: "zaicode.settings.splash.fitCoverLabel", hintId: "zaicode.settings.splash.fitCoverHint" },
  { value: "stretch", labelId: "zaicode.settings.splash.fitStretchLabel", hintId: "zaicode.settings.splash.fitStretchHint" },
];

const SCALE_OPTIONS: readonly { value: `${ZaicodeSplashScale}`; label: string; hintId: string }[] = [
  { value: "1", label: "560×300", hintId: "zaicode.settings.splash.scale1Hint" },
  { value: "1.5", label: "840×450", hintId: "zaicode.settings.splash.scale15Hint" },
  { value: "2", label: "1120×600", hintId: "zaicode.settings.splash.scale2Hint" },
];

const OBJECT_FIT: Record<ZaicodeSplashFit, "contain" | "cover" | "fill"> = {
  contain: "contain",
  cover: "cover",
  stretch: "fill",
};

export function ZaicodeSplashSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const WAIT_OPTIONS = ZAICODE_SPLASH_MAX_WAIT_SECONDS.map((seconds) => ({
    value: `${seconds}` as const,
    label: `${seconds} s`,
    hint: fmt("zaicode.settings.splash.waitHint", { seconds }),
  }));
  const fitOptions = FIT_OPTIONS.map((o) => ({ value: o.value, label: fmt(o.labelId), hint: fmt(o.hintId) }));
  const scaleOptions = SCALE_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: fmt(o.hintId) }));
  const platform = usePlatform();
  const [prefs, setPrefs] = useState<ZaicodeSplashPrefsState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [bundledBroken, setBundledBroken] = useState(false);

  useEffect(() => {
    const load = platform.getZaicodeSplashPrefs;
    if (!load) {
      setUnavailable(true);
      return;
    }
    void load()
      .then((loaded) => {
        setPrefs(loaded);
        mirrorZaicodeSplashBoot(loaded);
      })
      .catch((caught: unknown) => {
        setUnavailable(true);
        setMessage(caught instanceof Error ? caught.message : String(caught));
      });
  }, [platform]);

  const canEdit = Boolean(prefs && platform.setZaicodeSplashPrefs) && !busy;

  const apply = (input: ZaicodeSplashPrefsInput, done: string) => {
    if (!platform.setZaicodeSplashPrefs) return;
    setBusy(true);
    setMessage(null);
    void platform
      .setZaicodeSplashPrefs(input)
      .then((next) => {
        setPrefs(next);
        mirrorZaicodeSplashBoot(next);
        setMessage(done);
      })
      .catch((caught: unknown) => setMessage(caught instanceof Error ? caught.message : String(caught)))
      .finally(() => setBusy(false));
  };

  const setOption = <K extends keyof ZaicodeSplashOptions>(key: K, value: ZaicodeSplashOptions[K]) => {
    if (!prefs) return;
    apply({ enabled: prefs.enabled, options: { [key]: value } }, fmt("zaicode.settings.splash.savedNextStart"));
  };

  const options: ZaicodeSplashOptions = prefs ?? DEFAULT_ZAICODE_SPLASH_OPTIONS;
  const size = zaicodeSplashSize(options.scale);
  const pictureSrc = prefs?.customDataUrl ?? (bundledBroken ? null : "./zaicode-splash.png");

  return (
    <section className="rounded-xl border border-border bg-card p-4" data-zaicode-splash-settings data-zaicode-help="splash">
      <label className="flex items-center justify-between gap-3">
        <span className="flex flex-col gap-1">
          <span className="text-ui-base text-foreground">{fmt("zaicode.settings.splash.title")}</span>
          <span className="text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.splash.intro")}</span>
        </span>
        <Switch
          checked={prefs?.enabled ?? true}
          disabled={!canEdit}
          onCheckedChange={(enabled) =>
            apply(
              { enabled },
              enabled ? fmt("zaicode.settings.splash.onNextStart") : fmt("zaicode.settings.splash.offLoaded"),
            )
          }
        />
      </label>

      {unavailable ? (
        <p className="mt-2 text-ui-xs text-foreground-subtle" role="status">
          {fmt("zaicode.settings.splash.desktopOnly")}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-start gap-3">
        <div
          className="relative shrink-0 overflow-hidden border border-border bg-[#1a1810]"
          style={{ width: 224, height: 120 }}
          title={fmt("zaicode.settings.splash.previewTitle", { width: size.width, height: size.height })}
          data-zaicode-splash-preview
        >
          {pictureSrc ? (
            <img
              src={pictureSrc}
              alt={fmt("zaicode.settings.splash.pictureAlt")}
              className="block size-full"
              style={{ objectFit: OBJECT_FIT[options.fit] }}
              onError={() => {
                if (!prefs?.customDataUrl) setBundledBroken(true);
              }}
            />
          ) : (
            <span className="flex size-full items-center justify-center text-ui-xs text-foreground-subtlest">
              {prefs?.hasCustom ? fmt("zaicode.settings.splash.customWord") : fmt("zaicode.settings.splash.defaultWord")}
            </span>
          )}
          {options.status ? (
            <span className="absolute inset-x-1.5 bottom-1 flex justify-between text-[9px] leading-3 text-[#d4c89a]">
              <span>{fmt("zaicode.settings.splash.loadingWord")}</span>
              <span className="text-[#9c9371]">ZAICODE</span>
            </span>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2 text-ui-xs">
          <div className="flex flex-wrap gap-1">
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || !platform.selectFile}
              onClick={() => {
                void platform
                  .selectFile()
                  .then((path) => {
                    if (path) apply({ enabled: prefs?.enabled ?? true, imagePath: path }, fmt("zaicode.settings.splash.installed"));
                  })
                  .catch((caught: unknown) =>
                    setMessage(caught instanceof Error ? caught.message : String(caught)),
                  );
              }}
            >
              {fmt("zaicode.settings.splash.pickPicture")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || !prefs?.hasCustom}
              onClick={() => apply({ enabled: prefs?.enabled ?? true, imagePath: null }, fmt("zaicode.settings.splash.backBundled"))}
            >
              {fmt("zaicode.settings.splash.useDefault")}
            </Button>
          </div>
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.splash.formatNote")}</span>

          <ZaicodePrefSegment
            label={fmt("zaicode.settings.splash.fitLabel")}
            value={options.fit}
            options={fitOptions}
            disabled={!canEdit}
            onChange={(fit) => setOption("fit", fit)}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.splash.sizeLabel")}
            value={`${options.scale}` as `${ZaicodeSplashScale}`}
            options={scaleOptions}
            disabled={!canEdit}
            onChange={(scale) => setOption("scale", Number(scale) as ZaicodeSplashScale)}
          />
          <ZaicodePrefCheck
            checked={options.status}
            disabled={!canEdit}
            onChange={(status) => setOption("status", status)}
            label={fmt("zaicode.settings.splash.statusLabel")}
            hint={fmt("zaicode.settings.splash.statusHint")}
          />
          <ZaicodePrefCheck
            checked={options.holdUntilReady}
            disabled={!canEdit}
            onChange={(holdUntilReady) => setOption("holdUntilReady", holdUntilReady)}
            label={fmt("zaicode.settings.splash.holdLabel")}
            hint={fmt("zaicode.settings.splash.holdHint")}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.splash.maxWaitLabel")}
            value={`${options.maxWaitSec}` as (typeof WAIT_OPTIONS)[number]["value"]}
            options={WAIT_OPTIONS}
            disabled={!canEdit || !options.holdUntilReady}
            onChange={(seconds) => setOption("maxWaitSec", Number(seconds))}
          />
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.splash.nextStartNote")}</span>
        </div>
      </div>

      {message ? (
        <p className="mt-2 text-ui-xs text-foreground-subtle" role="status">
          {message}
        </p>
      ) : null}
    </section>
  );
}
