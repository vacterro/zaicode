import { FolderOpen, Loader2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { zaicodeActiveText } from "@/i18n/activeText.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { isDataBaseDirForbiddenWindowsInstallDirError } from "@zcode/shared";

/**
 * The agent inkwell: one configurable scratch/temp root that agents write
 * disposable work into. Default lives under the system temp directory on the
 * system drive; pointing it at another drive keeps that drive from filling up.
 * It is deliberately separate from the sessions database directory: the
 * database is copied and migrated, the inkwell is only created because
 * everything in it is throw-away.
 */
export function InkwellDirControl() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const baseServices = useBaseWorkspaceServices();
  const settingService = baseServices?.settingService;
  const platform = useOptionalPlatform();

  const [savedDir, setSavedDir] = useState("");
  const [draftDir, setDraftDir] = useState("");
  const [loading, setLoading] = useState(true);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: "saved" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!settingService) {
      setLoading(false);
      return;
    }
    let active = true;
    void settingService
      .get()
      .then((settings) => {
        if (!active) return;
        const current = settings.inkwellDir?.trim() ?? "";
        setSavedDir(current);
        setDraftDir(current);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [settingService]);

  const trimmedDraft = draftDir.trim();
  const isDirty = trimmedDraft !== savedDir;

  const handleBrowse = useCallback(async () => {
    if (!platform?.selectDirectory) return;
    setPicking(true);
    try {
      const selected = await platform.selectDirectory();
      if (selected) {
        setDraftDir(selected);
        setStatus(null);
      }
    } finally {
      setPicking(false);
    }
  }, [platform]);

  const applyDirectory = useCallback(
    async (nextDir: string) => {
      if (!settingService) return;
      setSaving(true);
      setStatus(null);
      try {
        const result = await settingService.updateInkwellDir(nextDir || undefined);
        setSavedDir(nextDir);
        setDraftDir(nextDir);
        setStatus({
          kind: "saved",
          text: nextDir
            ? zaicodeActiveText("zaicode.inkwellDir.saved", { dir: result.dir })
            : zaicodeActiveText("zaicode.inkwellDir.reset", { dir: result.dir }),
        });
      } catch (error) {
        const message = isDataBaseDirForbiddenWindowsInstallDirError(error)
          ? zaicodeActiveText("zaicode.inkwellDir.forbidden")
          : error instanceof Error
            ? error.message
            : String(error);
        setStatus({ kind: "error", text: message });
      } finally {
        setSaving(false);
      }
    },
    [settingService],
  );

  if (!settingService) return null;

  return (
    <div
      className="flex min-w-0 flex-col gap-2 border border-border bg-card p-3 text-ui-xs"
      data-testid="settings-inkwell-dir"
    >
      <div className="flex flex-col gap-0.5">
        <span className="font-semibold text-foreground">{fmt("zaicode.inkwellDir.title")}</span>
        <span className="text-foreground-subtle">
          {fmt("zaicode.inkwellDir.hint")}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <FolderOpen className="size-4 shrink-0 text-foreground-subtle" />
        <Input
          size="lg"
          data-testid="settings-inkwell-dir-input"
          value={draftDir}
          onChange={(event) => {
            setDraftDir(event.target.value);
            if (status) setStatus(null);
          }}
          disabled={loading || saving || picking}
          placeholder={fmt("zaicode.folderControl.placeholder", { dir: "%TEMP%/zcode-inkwell" })}
          className="min-w-[220px] flex-1 font-mono"
        />
        {platform?.selectDirectory ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="settings-inkwell-dir-browse"
            disabled={loading || saving || picking}
            onClick={() => void handleBrowse()}
          >
            {fmt("zaicode.saimail.settings.browse")}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          data-testid="settings-inkwell-dir-save"
          disabled={loading || saving || picking || !isDirty}
          onClick={() => void applyDirectory(trimmedDraft)}
        >
          {saving ? <Loader2 className="size-4 animate-spin" /> : fmt("common.save")}
        </Button>
        {savedDir ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="settings-inkwell-dir-reset"
            disabled={loading || saving || picking}
            onClick={() => void applyDirectory("")}
            className="gap-1"
          >
            <RotateCcw className="size-3.5" />
            {fmt("zaicode.folderControl.reset")}
          </Button>
        ) : null}
      </div>

      <p className="text-foreground-subtle">
        {fmt("zaicode.inkwellDir.note")}
      </p>

      {status ? (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          data-testid="settings-inkwell-dir-status"
          data-state={status.kind}
          className={
            status.kind === "error"
              ? "break-words text-ui-xs text-destructive"
              : "break-words text-ui-xs text-amber-600 dark:text-amber-400"
          }
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
