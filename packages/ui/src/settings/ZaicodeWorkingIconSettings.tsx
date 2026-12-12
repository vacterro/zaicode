import { useRef, type ReactNode } from "react";
import { RotateCcw, Upload } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { ZaicodeWorkingIcon } from "@/zaicode/ZaicodeWorkingIcon.js";
import { ZaicodePrefCheck, ZaicodePrefCombo, ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { isZaicodeComboClick, nextZaicodeCombo } from "@/zaicode/zaicodeCombo.js";
import { parseZaicodeModelIdentity, resolveZaicodeModelWorking, setZaicodeGlobalAppearance, setZaicodeModelAppearance, useZaicodeModelAppearancePrefs } from "@/zaicode/zaicodeModelAppearance.js";
import { ZAICODE_IMAGE_COMBO, ZAICODE_WORKING_CUSTOM_IMAGE_MAX, ZAICODE_WORKING_IMAGES, ZAICODE_WORKING_MOTIONS, useZaicodeLights, zaicodeWorkingMotionsReach, type ZaicodeWorkingIconPrefs } from "@/zaicode/zaicodeHighlights.js";
import { readZaicodeWorkingMedia, ZAICODE_WORKING_MEDIA_ACCEPT, ZAICODE_WORKING_MEDIA_MAX_DIMENSION } from "@/zaicode/zaicodeWorkingMedia.js";
import { ZaicodeLayerTuningPanel, ZaicodeMotionMixTuning } from "./ZaicodeLightsTuning.js";
import { ZaicodeEasingPicker, ZaicodeLightsSlider as Slider } from "./ZaicodeCurveEditor.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function Block({ title, hint, children, actions }: { title: string; hint: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-3 text-ui-xs">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-ui-lg text-foreground">{title}</h2>
          <p className="mt-1 max-w-[620px] text-foreground-subtle">{hint}</p>
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function ResetButton({ onClick }: { onClick: () => void }) {
  const { intl } = useZCodeIntl();
  return (
    <button
      type="button"
      className="flex shrink-0 items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
      onClick={onClick}
    >
      <RotateCcw className="size-3" />
      {intl.formatMessage({ id: "zaicode.settings.workingIcon.default" })}
    </button>
  );
}

export function WorkingIconBlock({ model = null, tabs }: { model?: string | null; tabs?: ReactNode }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const global = useZaicodeLights((state) => state.working);
  const prefs = useZaicodeModelAppearancePrefs();
  const working = resolveZaicodeModelWorking(prefs, model, global);
  const setWorking = useZaicodeLights((state) => state.setWorking);
  const resetWorking = useZaicodeLights((state) => state.resetWorking);
  const fileInput = useRef<HTMLInputElement>(null);
  const identity = parseZaicodeModelIdentity(model);
  const set = (patch: Partial<ZaicodeWorkingIconPrefs>) => {
    if (identity) setZaicodeModelAppearance(identity, { mode: "separate", working: { ...working, ...patch }, workerIcon: "" });
    else { setWorking({ ...working, ...patch }); setZaicodeGlobalAppearance({ workerIcon: "" }); }
  };
  const reaches = zaicodeWorkingMotionsReach(working.motions);
  return (
    <Block
      title={fmt("zaicode.settings.workingIcon.title")}
      hint={fmt("zaicode.settings.workingIcon.hint")}
      actions={<ResetButton onClick={() => {
        if (identity) {
          setZaicodeModelAppearance(identity, { working: undefined, workerIcon: "" });
        } else { resetWorking(); setZaicodeGlobalAppearance({ workerIcon: "" }); }
      }} />}
    >
      {tabs}
      <div role="tabpanel" id="zaicode-model-appearance-editor" aria-label={model ?? fmt("zaicode.settings.workingIcon.defaultAppearance")} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3 border border-border bg-background p-3" data-zaicode-working-preview>
        <span className="flex size-10 items-center justify-center">
          <ZaicodeWorkingIcon prefs={working} className="size-8" />
        </span>
        <span className="flex items-center gap-2 text-ui-base text-foreground">
          <ZaicodeWorkingIcon prefs={working} />
          PHASE BUILD T-49
        </span>
        <span className="text-foreground-subtlest">{fmt("zaicode.settings.workingIcon.livePreview")}</span>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-foreground-subtle">
          {fmt("zaicode.settings.workingIcon.picture")}
          <span className="text-foreground-subtlest">
            {working.images.length > 1 ? fmt("zaicode.settings.workingIcon.stackedSuffix", { count: working.images.length }) : ""} · {fmt("zaicode.settings.workingIcon.stackHint", { max: ZAICODE_IMAGE_COMBO.max })}
          </span>
        </span>
        <div className="flex flex-wrap gap-1" role="group">
          {ZAICODE_WORKING_IMAGES.map((image) => {
            const disabled = image.id === "custom" && !working.customImage;
            const on = working.images.includes(image.id);
            return (
              <button
                key={image.id}
                type="button"
                role="checkbox"
                aria-checked={on}
                title={disabled ? fmt("zaicode.settings.workingIcon.loadFirst") : fmt("zaicode.settings.workingIcon.imageTitle", { label: fmt(image.labelId) })}
                disabled={disabled}
                className={cn(
                  "flex items-center gap-1 border px-1.5 py-1",
                  on ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground" : "border-border text-foreground-subtle hover:bg-hover",
                  disabled && "opacity-40",
                )}
                onClick={(event) =>
                  set({
                    images: nextZaicodeCombo(working.images, image.id, isZaicodeComboClick(event), ZAICODE_IMAGE_COMBO),
                  })
                }
              >
                <ZaicodeWorkingIcon prefs={{ ...working, images: [image.id], motions: ["none"] }} className="size-4" />
                {fmt(image.labelId)}
              </button>
            );
          })}
          <button
            type="button"
            className="flex items-center gap-1 border border-border px-1.5 py-1 text-foreground-subtle hover:bg-hover"
            onClick={() => fileInput.current?.click()}
          >
            <Upload className="size-3" />
            {fmt("zaicode.settings.workingIcon.loadOwn")}
          </button>
          <input
            ref={fileInput}
            type="file"
            accept={ZAICODE_WORKING_MEDIA_ACCEPT}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              void readZaicodeWorkingMedia(file)
                .then((customImage) => set({ customImage, images: ["custom"] }))
                .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)));
            }}
          />
          <span className="text-ui-xs text-foreground-subtlest">
            {fmt("zaicode.settings.workingIcon.mediaNote", { mib: ZAICODE_WORKING_CUSTOM_IMAGE_MAX / 1024 / 1024, dim: ZAICODE_WORKING_MEDIA_MAX_DIMENSION })}
          </span>
        </div>
      </div>
      <ZaicodePrefCombo
        label={fmt("zaicode.settings.workingIcon.motion")}
        values={working.motions}
        neutral="none"
        onChange={(motions) => set({ motions })}
        options={ZAICODE_WORKING_MOTIONS.map((motion) => ({
          value: motion.id,
          label: fmt(motion.labelId),
          hint: fmt(motion.hintId),
        }))}
      />
      <div className="grid max-w-[560px] gap-1.5">
        <Slider label={fmt("zaicode.settings.workingIcon.speed")} value={working.seconds} min={0.2} max={20} step={0.1} format={(value) => `${value.toFixed(1)} s`} onChange={(seconds) => set({ seconds })} />
        {reaches ? <Slider label={fmt("zaicode.settings.workingIcon.reach")} value={working.amplitude} min={5} max={100} format={(value) => `${value}%`} onChange={(amplitude) => set({ amplitude })} /> : null}
        <Slider label={fmt("zaicode.settings.workingIcon.size")} value={working.size} min={60} max={200} step={5} format={(value) => `${value}%`} onChange={(size) => set({ size })} />
        <Slider label={fmt("zaicode.settings.workingIcon.opacity")} value={working.opacity} min={20} max={100} step={5} format={(value) => `${value}%`} onChange={(opacity) => set({ opacity })} />
      </div>
      <div className="flex flex-wrap gap-4">
        <ZaicodePrefSegment
          label={fmt("zaicode.settings.workingIcon.direction")}
          value={working.direction}
          onChange={(direction) => set({ direction })}
          options={[
            { value: "cw", label: fmt("zaicode.settings.workingIcon.cw") },
            { value: "ccw", label: fmt("zaicode.settings.workingIcon.ccw") },
            { value: "alternate", label: fmt("zaicode.settings.workingIcon.alternate") },
          ]}
        />
        <ZaicodeEasingPicker
          label={fmt("zaicode.settings.workingIcon.movement")}
          value={working.easing}
          curve={working.curve}
          onChange={(easing) => set({ easing: easing ?? "linear" })}
          onCurve={(curve) => set({ curve })}
        />
        {working.easing === "steps" ? (
          <label className="flex flex-col gap-0.5">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.workingIcon.ticks")}</span>
            <input
              type="number"
              min={2}
              max={24}
              value={working.steps}
              className="w-16 border border-border bg-background px-1 text-foreground"
              onChange={(event) => set({ steps: Number(event.target.value) })}
            />
          </label>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-4">
        <ZaicodePrefSegment
          label={fmt("zaicode.settings.workingIcon.colour")}
          value={working.color}
          onChange={(color) => set({ color })}
          options={[
            { value: "text", label: fmt("zaicode.settings.workingIcon.colourText") },
            { value: "accent", label: fmt("zaicode.settings.workingIcon.colourTheme") },
            { value: "custom", label: fmt("zaicode.settings.workingIcon.colourOwn") },
          ]}
        />
        {working.color === "custom" ? <input type="color" value={working.custom} onChange={(event) => set({ custom: event.target.value })} /> : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <ZaicodePrefCheck checked={working.glow} onChange={(glow) => set({ glow })} label={fmt("zaicode.settings.workingIcon.glow")} />
        <ZaicodePrefCheck
          checked={working.keepMoving}
          onChange={(keepMoving) => set({ keepMoving })}
          label={fmt("zaicode.settings.workingIcon.keepMoving")}
          hint={fmt("zaicode.settings.workingIcon.keepMovingHint")}
        />
      </div>
      {working.motions.filter((motion) => motion !== "none").length > 1 ? (
        <ZaicodeMotionMixTuning
          working={working}
          onTuning={(motion, tuning) => {
            const next = { ...working.tuning };
            if (tuning) next[motion] = tuning;
            else delete next[motion];
            set({ tuning: next });
          }}
        />
      ) : null}
      <ZaicodeLayerTuningPanel
        working={working}
        onLayer={(image, layer) => {
          const next = { ...working.layers };
          if (layer) next[image] = layer;
          else delete next[image];
          set({ layers: next });
        }}
      />
      </div>
    </Block>
  );
}
