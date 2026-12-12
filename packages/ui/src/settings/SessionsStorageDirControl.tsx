import { FolderOpen, Loader2, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { isDataBaseDirForbiddenWindowsInstallDirError } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { zaicodeActiveText } from "@/i18n/activeText.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

interface SessionsStorageDirControlProps {
  /** Currently active SQLite DB path reported by storage status (optional). */
  activeDbPath?: string | null;
}

/**
 * Configure a custom directory (including another drive)
 * for storing ZAICODE's SQLite sessions database (db.sqlite, -wal, -shm).
 */
export function SessionsStorageDirControl({ activeDbPath }: SessionsStorageDirControlProps) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const baseServices = useBaseWorkspaceServices();
  const settingService = baseServices?.settingService;
  const platform = useOptionalPlatform();

  const [savedDir, setSavedDir] = useState("");
  const [draftDir, setDraftDir] = useState("");
  const [copyExisting, setCopyExisting] = useState(true);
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
        const current = settings.sessionsStorageDir?.trim() ?? "";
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
        const result = await settingService.updateSessionsStorageDir(nextDir || undefined, {
          copyExisting,
        });
        setSavedDir(nextDir);
        setDraftDir(nextDir);
        const detail = result.reusedExisting
          ? zaicodeActiveText("zaicode.sessionsDir.reused", { path: result.targetDbPath })
          : result.copied
            ? zaicodeActiveText("zaicode.sessionsDir.copied", { path: result.targetDbPath })
            : zaicodeActiveText("zaicode.sessionsDir.target", { path: result.targetDbPath });
        setStatus({
          kind: "saved",
          text: `${detail} ${zaicodeActiveText("zaicode.sessionsDir.restart")}`,
        });
      } catch (error) {
        const message = isDataBaseDirForbiddenWindowsInstallDirError(error)
          ? zaicodeActiveText("zaicode.sessionsDir.forbidden")
          : error instanceof Error
            ? error.message
            : String(error);
        setStatus({ kind: "error", text: message });
      } finally {
        setSaving(false);
      }
    },
    [copyExisting, settingService],
  );

  if (!settingService) return null;

  return (
    <div
      className="flex min-w-0 flex-col gap-2 border border-border bg-card p-3 text-ui-xs"
      data-testid="settings-sessions-storage-dir"
    >
      <div className="flex flex-col gap-0.5">
        <span className="font-semibold text-foreground">
          {fmt("zaicode.sessionsDir.title")}
        </span>
        <span className="text-foreground-subtle">
          {fmt("zaicode.sessionsDir.hint")}
        </span>
      </div>

      {activeDbPath ? (
        <div className="break-all font-mono text-ui-xs text-foreground-subtle">
          {fmt("zaicode.sessionsDir.active", { path: activeDbPath })}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <FolderOpen className="size-4 shrink-0 text-foreground-subtle" />
        <Input
          size="lg"
          data-testid="settings-sessions-storage-dir-input"
          value={draftDir}
          onChange={(event) => {
            setDraftDir(event.target.value);
            if (status) setStatus(null);
          }}
          disabled={loading || saving || picking}
          placeholder={fmt("zaicode.folderControl.placeholder", { dir: "~/.zcode/cli/db" })}
          className="min-w-[220px] flex-1 font-mono"
        />
        {platform?.selectDirectory ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="settings-sessions-storage-dir-browse"
            disabled={loading || saving || picking}
            onClick={() => void handleBrowse()}
          >
            {fmt("zaicode.saimail.settings.browse")}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          data-testid="settings-sessions-storage-dir-save"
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
            data-testid="settings-sessions-storage-dir-reset"
            disabled={loading || saving || picking}
            onClick={() => void applyDirectory("")}
            className="gap-1"
          >
            <RotateCcw className="size-3.5" />
            {fmt("zaicode.folderControl.reset")}
          </Button>
        ) : null}
      </div>

      <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
        <input
          type="checkbox"
          checked={copyExisting}
          disabled={saving}
          onChange={(event) => setCopyExisting(event.target.checked)}
          data-testid="settings-sessions-storage-dir-copy"
        />
        <span>
          {fmt("zaicode.sessionsDir.copy")}
        </span>
      </label>

      {status ? (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          data-testid="settings-sessions-storage-dir-status"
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
