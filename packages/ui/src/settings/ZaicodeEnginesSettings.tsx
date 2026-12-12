/* eslint-disable max-lines -- ZAICODE engines settings page keeps accounts, sweep options and autostart jobs together over one config write path. */
import { useEffect, useState } from "react";
import { CalendarClock, ExternalLink, Eye, EyeOff, Play, RefreshCw, UserPlus, Wrench } from "lucide-react";
import {
  isZaicodeMetricsOnlyAccount,
  ZAICODE_ENGINE_INTERVAL_CHOICES,
  ZAICODE_ENGINE_VENDOR_LABELS,
  ZAICODE_MULTI_HOME_VENDORS,
  formatZaicodeDuration,
  type ZaicodeEngineAccount,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import {
  getZaicodeEnginesBridge,
  isZaicodeEnginesAvailable,
  projectNameOf,
  psQuote,
  readZaicodeCurrentWorkspace,
  readZaicodeEngine,
  refreshZaicodeEngineLimits,
  setZaicodeActiveEngine,
  updateZaicodeEnginesConfig,
  useZaicodeActiveEngine,
  useZaicodeEngines,
} from "@/zaicode/zaicodeEngines.js";
import { launchZaicodeWorker, runZaicodeFixCommand } from "@/zaicode/zaicodeWorkers.js";
import { ZaicodeAccountLimits, useZaicodeClock, zaicodeVendorColor } from "@/zaicode/ZaicodeLimitViews.js";
import { ZaicodeMeterSettingsPanel } from "@/zaicode/ZaicodeMeterSettings.js";
import { useZaicodeAutostartJobs } from "@/zaicode/zaicodeAutostart.js";
import { openZaicodeScheduler } from "@/zaicode/ZaicodeSchedulerBits.js";
import { playZaicodeSound } from "@/zaicode/zaicodeSoundBus.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

const STATUS_TEXT_ID: Record<ZaicodeEngineAccount["status"], string> = {
  ready: "zaicode.settings.engines.status.ready",
  "login-required": "zaicode.settings.engines.status.loginRequired",
  "cli-missing": "zaicode.settings.engines.status.cliMissing",
  "no-plan": "zaicode.settings.engines.status.noPlan",
};

function Segmented<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label: string; title?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-px">
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          title={option.title}
          className={cn(
            "border px-2 py-0.5 text-ui-xs",
            option.value === value
              ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
              : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function fixCwd(account: ZaicodeEngineAccount): string {
  return readZaicodeCurrentWorkspace()?.path ?? account.home ?? "C:\\";
}

/**
 * How a second account of a vendor is signed in, per vendor (SRC-151:R007).
 *
 * This used to be a `vendor === "claude" ? ... : ...` ternary over a hardcoded
 * `"claude" | "codex"` parameter, which is why the page offered exactly two
 * buttons no matter what ZAICODE knew. The set of vendors that keep several
 * accounts now comes from ZAICODE_MULTI_HOME_VENDORS; a vendor added there needs
 * one entry here and nothing else.
 */
const ADD_ACCOUNT_COMMANDS: Readonly<
  Record<string, (home: string, cli: string) => string>
> = Object.freeze({
  claude: (home, cli) => `$env:CLAUDE_CONFIG_DIR = ${psQuote(home)}; & ${psQuote(cli)} auth login`,
  codex: (home) =>
    `$env:CODEX_HOME = ${psQuote(home)}; Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue; codex login`,
});

export function ZaicodeEnginesSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const engines = useZaicodeEngines();
  const activeEngine = useZaicodeActiveEngine();
  const now = useZaicodeClock(15_000);
  const [startWithWindows, setStartWithWindows] = useState<boolean | null>(null);
  const [confirmFixes, setConfirmFixes] = useState(false);

  useEffect(() => {
    void getZaicodeEnginesBridge()
      ?.getZaicodeStartWithWindows?.()
      .then((result) => setStartWithWindows(result.enabled))
      .catch(() => setStartWithWindows(null));
  }, []);

  if (!isZaicodeEnginesAvailable()) {
    return <p className="text-ui-base text-foreground-subtle">{fmt("zaicode.settings.engines.needsDesktop")}</p>;
  }

  const broken = engines.accounts.filter((account) => account.status !== "ready" && account.fixCommand);
  const hidden = new Set(engines.config.hiddenAccounts);

  const addAccount = async (vendor: string) => {
    const buildCommand = ADD_ACCOUNT_COMMANDS[vendor];
    if (!buildCommand) {
      toast(fmt("zaicode.settings.engines.oneAccount"));
      return;
    }
    const bridge = getZaicodeEnginesBridge();
    const result = await bridge?.prepareZaicodeEngineAccountHome?.(vendor);
    if (!result?.ok) {
      toast(result?.message ?? fmt("zaicode.settings.engines.prepareFailed"));
      return;
    }
    const template = engines.accounts.find((account) => account.vendor === vendor && account.cli);
    const cli = template?.cli ?? vendor;
    runZaicodeFixCommand({
      title: fmt("zaicode.settings.engines.addAccountTitle", { vendor }),
      command: buildCommand(result.home, cli),
      cwd: result.home,
    });
    toast(fmt("zaicode.settings.engines.addedToast", { message: result.message }));
  };

  return (
    <div className="flex flex-col gap-4" data-zaicode-engines-settings>
      <section className="border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.engines.title")}</h2>
            <p className="mt-1 max-w-[560px] text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.engines.intro")}</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={engines.sweeping}
              onClick={() =>
                void refreshZaicodeEngineLimits().then(() => {
                  playZaicodeSound("limits.refresh");
                  toast(fmt("zaicode.settings.engines.quotaReadAll"));
                })
              }
            >
              <RefreshCw className={cn("size-3.5", engines.sweeping && "animate-spin")} />
              {engines.sweeping ? fmt("zaicode.settings.engines.reading") : fmt("zaicode.settings.engines.readAllNow")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={broken.length === 0}
              title={broken.length === 0 ? fmt("zaicode.settings.engines.connectEverythingTitle") : undefined}
              onClick={() => setConfirmFixes((value) => !value)}
            >
              <Wrench className="size-3.5" />
              {broken.length ? fmt("zaicode.settings.engines.connectCount", { count: broken.length }) : fmt("zaicode.settings.engines.connectEverything")}
            </Button>
          </div>
        </div>

        {confirmFixes && broken.length > 0 ? (
          <div className="mt-3 border border-[var(--zaicode-highlight,var(--color-border-hover))] p-2 text-ui-xs">
            <p className="text-foreground">{fmt("zaicode.settings.engines.fixesIntro")}</p>
            <ul className="mt-1.5 flex flex-col gap-1">
              {broken.map((account) => (
                <li key={account.id} className="flex flex-col">
                  <span className="text-foreground-subtle">
                    {account.short} {account.label}: {account.statusDetail}
                  </span>
                  <code className="break-all bg-black/30 px-1 text-foreground">{account.fixCommand}</code>
                </li>
              ))}
            </ul>
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                onClick={() => {
                  for (const account of broken) {
                    runZaicodeFixCommand({
                      title: fmt("zaicode.settings.engines.fixTitle", { label: account.label }),
                      command: account.fixCommand!,
                      cwd: fixCwd(account),
                      accountId: account.id,
                    });
                  }
                  setConfirmFixes(false);
                }}
              >
                {broken.length === 1 ? fmt("zaicode.settings.engines.runFixes", { count: broken.length }) : fmt("zaicode.settings.engines.runFixesPlural", { count: broken.length })}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setConfirmFixes(false)}>
                {fmt("zaicode.settings.engines.cancel")}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="mt-3 grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-ui-xs">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.engines.readQuotaEvery")}</span>
          <Segmented
            value={engines.config.intervalMinutes}
            options={ZAICODE_ENGINE_INTERVAL_CHOICES.map((minutes) => ({
              value: minutes,
              label: minutes === 0 ? fmt("zaicode.settings.engines.manual") : `${minutes}m`,
            }))}
            onChange={(intervalMinutes) => void updateZaicodeEnginesConfig({ intervalMinutes })}
          />
          <span className="text-foreground-subtle">{fmt("zaicode.settings.engines.status")}</span>
          <span className="text-foreground-subtlest">
            {engines.lastSweepAt ? fmt("zaicode.settings.engines.lastReadAgo", { duration: formatZaicodeDuration(now - engines.lastSweepAt) }) : fmt("zaicode.settings.engines.notReadYet")}
            {engines.nextSweepAt ? fmt("zaicode.settings.engines.nextIn", { duration: formatZaicodeDuration(engines.nextSweepAt - now) }) : ""}
          </span>
        </div>
      </section>

      <section className="border border-border bg-card p-4" data-zaicode-meter-section>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.engines.limitMeters")}</h2>
        <p className="mb-2 mt-1 max-w-[560px] text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.engines.limitMetersHint")}</p>
        <ZaicodeMeterSettingsPanel />
      </section>

      <section className="border border-border bg-card p-4" data-zaicode-engine-accounts>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.engines.subscriptions")}</h2>
          <div className="flex flex-wrap gap-2">
            {ZAICODE_MULTI_HOME_VENDORS.map((vendor) => (
              <Button key={vendor} size="sm" variant="outline" onClick={() => void addAccount(vendor)}>
                <UserPlus className="size-3.5" />
                {fmt("zaicode.settings.engines.addVendorAccount", { vendor: ZAICODE_ENGINE_VENDOR_LABELS[vendor] })}
              </Button>
            ))}
          </div>
        </div>
        <div className="mt-3 flex flex-col gap-2">
          {engines.accounts.map((account) => {
            const snapshot = engines.limits[account.id];
            const reading = readZaicodeEngine(account, snapshot, now);
            const isHidden = hidden.has(account.id);
            const project = readZaicodeCurrentWorkspace()?.path;
            // Freebuff (SRC-043) is measured only: no START pick, no worker buttons.
            const metricsOnly = isZaicodeMetricsOnlyAccount(account);
            return (
              <div
                key={account.id}
                className={cn("flex flex-col gap-1.5 border border-border p-2", isHidden && "opacity-60")}
                data-zaicode-engine-row={account.short}
              >
                <div className="flex flex-wrap items-center gap-2 text-ui-xs">
                  <button
                    type="button"
                    disabled={metricsOnly}
                    className={cn(
                      "min-w-[34px] border px-1.5 py-0.5 font-semibold",
                      activeEngine === account.id
                        ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected"
                        : "border-border",
                    )}
                    style={{ color: zaicodeVendorColor(account.vendor) }}
                    title={
                      activeEngine === account.id
                        ? fmt("zaicode.settings.engines.startActiveTitle")
                        : fmt("zaicode.settings.engines.useForStart")
                    }
                    onClick={() => setZaicodeActiveEngine(activeEngine === account.id ? null : account.id)}
                  >
                    {account.short}
                  </button>
                  <span className="text-foreground">{account.label}</span>
                  <span className="truncate text-foreground-subtlest">{account.source}</span>
                  <span
                    className={cn(
                      "border px-1",
                      account.status === "ready" ? "border-[#4f9a2f] text-[#7fc35a]" : "border-[#c9a227] text-[#e0c060]",
                    )}
                  >
                    {fmt(STATUS_TEXT_ID[account.status])}
                  </span>
                  {reading.availability === "blocked" ? <span className="text-[#c8502a]">{fmt("zaicode.settings.engines.blocked")}</span> : null}
                  {metricsOnly ? (
                    <span className="border border-border px-1 text-foreground-subtle" title={fmt("zaicode.settings.engines.metricsOnlyTitle")}>
                      {fmt("zaicode.settings.engines.metricsOnly")}
                    </span>
                  ) : null}
                  <span className="flex-1" />
                  {metricsOnly ? null : (
                  <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={account.status === "cli-missing" || !project}
                    title={project ? fmt("zaicode.settings.engines.startHereTitle", { short: account.short, project: projectNameOf(project) }) : fmt("zaicode.settings.engines.openProjectFirst")}
                    onClick={() =>
                      project &&
                      void launchZaicodeWorker({ account, projectPath: project }).then((result) => toast(result.message))
                    }
                  >
                    <Play className="size-3.5" />
                    {fmt("zaicode.settings.engines.startHere")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={account.status === "cli-missing" || !project}
                    title={fmt("zaicode.settings.engines.startOwnWindow")}
                    onClick={() =>
                      project &&
                      void launchZaicodeWorker({ account, projectPath: project, where: "external" }).then((result) =>
                        toast(result.message),
                      )
                    }
                  >
                    <ExternalLink className="size-3.5" />
                  </Button>
                  </>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    title={fmt("zaicode.settings.engines.readQuotaNow")}
                    disabled={engines.probing.includes(account.id)}
                    onClick={() => void refreshZaicodeEngineLimits(account.id)}
                  >
                    <RefreshCw className={cn("size-3.5", engines.probing.includes(account.id) && "animate-spin")} />
                  </Button>
                  {account.fixCommand ? (
                    <Button
                      size="sm"
                      variant="outline"
                      title={fmt("zaicode.settings.engines.runsCommand", { command: account.fixCommand! })}
                      onClick={() =>
                        runZaicodeFixCommand({
                          title: fmt("zaicode.settings.engines.fixTitle", { label: account.label }),
                          command: account.fixCommand!,
                          cwd: fixCwd(account),
                          accountId: account.id,
                        })
                      }
                    >
                      <Wrench className="size-3.5" />
                      {fmt("zaicode.settings.engines.fix")}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    title={isHidden ? fmt("zaicode.settings.engines.showOnSidebar") : fmt("zaicode.settings.engines.hideFromSidebar")}
                    onClick={() =>
                      void updateZaicodeEnginesConfig({
                        hiddenAccounts: isHidden
                          ? engines.config.hiddenAccounts.filter((id) => id !== account.id)
                          : [...engines.config.hiddenAccounts, account.id],
                      })
                    }
                  >
                    {isHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                  </Button>
                </div>
                <div className="text-ui-xs">
                  <ZaicodeAccountLimits
                    account={account}
                    snapshot={snapshot}
                    now={now}
                    probing={engines.probing.includes(account.id)}
                    compact
                  />
                </div>
              </div>
            );
          })}
          {engines.accounts.length === 0 ? (
            <p className="text-ui-xs text-foreground-subtle">{fmt("zaicode.settings.engines.lookingForAccounts")}</p>
          ) : null}
        </div>
      </section>

      <section className="border border-border bg-card p-4">
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.engines.workersTitle")}</h2>
        <div className="mt-2 flex flex-col gap-2 text-ui-xs">
          <label className="flex flex-col gap-1">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.engines.workerPrompt")}</span>
            <input
              className="border border-border bg-background px-2 py-1 text-foreground"
              defaultValue={engines.config.workerPrompt}
              onBlur={(event) => void updateZaicodeEnginesConfig({ workerPrompt: event.target.value })}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-foreground-subtle">
              {fmt("zaicode.settings.engines.yoloMode")}
            </span>
            <Switch
              checked={engines.config.workerYolo}
              onCheckedChange={(workerYolo) => void updateZaicodeEnginesConfig({ workerYolo })}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-foreground-subtle">
              {fmt("zaicode.settings.engines.keepRolling")}
            </span>
            <Switch
              checked={engines.config.keepWindowsRolling}
              onCheckedChange={(keepWindowsRolling) => void updateZaicodeEnginesConfig({ keepWindowsRolling })}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-foreground-subtle">
              {fmt("zaicode.settings.engines.readZcodeKey")}
            </span>
            <Switch
              checked={engines.config.readZcodeConfig}
              onCheckedChange={(readZcodeConfig) => void updateZaicodeEnginesConfig({ readZcodeConfig })}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-foreground-subtle">
              {fmt("zaicode.settings.engines.readFreebuff")}
            </span>
            <Switch
              checked={engines.config.readFreebuff}
              onCheckedChange={(readFreebuff) => void updateZaicodeEnginesConfig({ readFreebuff })}
            />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.engines.startWithWindows")}</span>
            <Switch
              checked={Boolean(startWithWindows)}
              disabled={startWithWindows === null}
              onCheckedChange={(enabled) =>
                void getZaicodeEnginesBridge()
                  ?.setZaicodeStartWithWindows?.(enabled)
                  .then((result) => setStartWithWindows(result.enabled))
              }
            />
          </label>
        </div>
      </section>

      <ZaicodeSchedulerPointer />
    </div>
  );
}

/** Scheduled starts moved to the SCHEDULER (SRC-038); this page only points there. */
function ZaicodeSchedulerPointer() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const jobs = useZaicodeAutostartJobs();
  const armed = jobs.filter((job) => job.enabled).length;
  return (
    <section className="flex items-center justify-between gap-3 border border-border bg-card p-4" data-zaicode-autostart>
      <div>
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.engines.scheduledStarts")}</h2>
        <p className="mt-1 max-w-[560px] text-ui-xs text-foreground-subtle">
          {fmt("zaicode.settings.engines.scheduledHint")} {armed > 0 ? fmt("zaicode.settings.engines.armedNow", { count: armed }) : fmt("zaicode.settings.engines.nothingArmed")}
        </p>
      </div>
      <Button size="sm" variant="outline" onClick={() => openZaicodeScheduler()}>
        <CalendarClock className="size-3.5" />
        {fmt("zaicode.settings.engines.openScheduler")}
      </Button>
    </section>
  );
}
