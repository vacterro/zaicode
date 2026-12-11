import { FolderOpen, Loader2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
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
            ? `Inkwell set to ${result.dir}. New agent processes write their temp work there; restart ZAICODE to apply it everywhere.`
            : `Inkwell reset to the default folder (${result.dir}). New agent processes use it after a restart.`,
        });
      } catch (error) {
        const message = isDataBaseDirForbiddenWindowsInstallDirError(error)
          ? "The inkwell cannot be inside the Windows ZAICODE installation directory."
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
        <span className="font-semibold text-foreground">Agent Inkwell (scratch / temp folder)</span>
        <span className="text-foreground-subtle">
          One folder for throw-away agent work. Default is a folder in the system temp directory on
          the system drive; pick another drive here and agents put their temp files there instead.
          Nothing in the inkwell is precious, and it is separate from the sessions database folder.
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
          placeholder="Default: <system temp>/zcode-inkwell — enter or browse any folder"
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
            Browse…
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          data-testid="settings-inkwell-dir-save"
          disabled={loading || saving || picking || !isDirty}
          onClick={() => void applyDirectory(trimmedDraft)}
        >
          {saving ? <Loader2 className="size-4 animate-spin" /> : "Save"}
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
            Reset default
          </Button>
        ) : null}
      </div>

      <p className="text-foreground-subtle">
        When a custom folder is set, agent processes also get their TMP/TEMP pointed here. The
        sessions database stays in its own folder above.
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
