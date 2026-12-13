import { useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderPlus, MoreHorizontal, Pin, PinOff } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ZaicodeNameField } from "./ZaicodeNameField.js";
import {
  ZAICODE_UNFILED,
  useZaicodeProjectFolders,
  type ZaicodeProjectFolder,
} from "./zaicodeProjectFolders.js";
import { ZAICODE_PROJECT_DESTRUCTIVE_LABELS, ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS, moveTargetsFor } from "./zaicodeProjectOrganization.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The folder and pin controls (Wave 4, parts A, B and D).
 *
 * Three rules this component exists to keep honest. The folder menu says
 * "Delete folder (projects are kept)" in those words, because the operator
 * has a real reason to fear the line next to it. Every destructive action has
 * its own distinct name -- remove from folder, unpin, delete folder -- so no
 * menu item can be read as "delete my project". And the move is offered as a
 * menu of folders, not only as a drag: dragging is the fast path, the menu is
 * the reachable one.
 */

export function ZaicodeNewFolderButton({
  toolbar = false,
  unfiledCount,
}: {
  /** Among the frameless icons of the project toolbar (T-829): their size, no frame of its own. */
  toolbar?: boolean;
  /** Projects in no folder; told in the tooltip. */
  unfiledCount?: number;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const createFolder = useZaicodeProjectFolders((state) => state.createFolder);
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-zaicode-new-folder
          data-zaicode-unfiled-count={unfiledCount}
          className={cn(
            // Icon only (SRC-083): a square that reads as a button (a frame, the plus on the folder,
            // the highlight colour on hover) and takes a third of the room the word did.
            "flex size-6 shrink-0 items-center justify-center border border-border bg-surface text-foreground hover:border-[var(--zaicode-highlight,var(--color-border-hover))] hover:bg-hover",
            toolbar && "border-transparent bg-transparent text-foreground-subtle hover:text-foreground",
          )}
          aria-label={fmt("zaicode.folderParts.newFolder")}
          title={[
            fmt("zaicode.folderParts.newFolderTitle"),
            unfiledCount === undefined ? null : `${fmt("zaicode.sidebarProjects.unfiled")}: ${unfiledCount}`,
          ]
            .filter(Boolean)
            .join("\n")}
        >
          <FolderPlus className={toolbar ? "size-3.5" : "size-4"} />
        </button>
      </PopoverTrigger>
      {/* The name is asked for right here (T-128): window.prompt does not exist in the desktop app, so the old button did nothing. */}
      <PopoverContent align="start" className="w-64 rounded-none p-2" data-zaicode-new-folder-popover>
        <p className="mb-1 text-ui-xs text-foreground-subtle">{fmt("zaicode.folderParts.appearsAboveSlots")}</p>
        <ZaicodeNameField
          initial={fmt("zaicode.folderParts.newFolder")}
          label={fmt("zaicode.folderParts.folderNameLabel")}
          confirmLabel={fmt("zaicode.folderParts.createWord")}
          onSubmit={(name) => {
            // A blank name still creates a folder ("New folder"), so the button always does something; the name is editable afterwards.
            createFolder(name);
            setOpen(false);
          }}
          onCancel={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The folder's own menu. The header decides when it exists (T-128): it used to hold a second `open` flag of its own that
 * started false and returned nothing, so the menu could never be seen and Rename / Delete folder were unreachable.
 */
export function ZaicodeFolderMenu({ folder, onClose }: { folder: ZaicodeProjectFolder; onClose: () => void }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [renaming, setRenaming] = useState(false);
  const renameFolder = useZaicodeProjectFolders((state) => state.renameFolder);
  const deleteFolder = useZaicodeProjectFolders((state) => state.deleteFolder);
  return (
    <>
      <div className="fixed inset-0 z-30" onClick={onClose} onContextMenu={(event) => { event.preventDefault(); onClose(); }} />
      <div
        role="menu"
        data-zaicode-folder-menu={folder.id}
        className="absolute z-40 mt-1 w-60 border border-border bg-popover p-1 text-foreground shadow-md"
      >
        {renaming ? (
          <ZaicodeNameField
            initial={folder.name}
            label={fmt("zaicode.folderParts.folderNameLabel")}
            confirmLabel={fmt("zaicode.folderParts.renameWord")}
            className="p-0.5"
            onSubmit={(name) => {
              renameFolder(folder.id, name);
              onClose();
            }}
            onCancel={() => setRenaming(false)}
          />
        ) : (
          <>
            <button type="button" role="menuitem" className="block w-full px-1.5 py-0.5 text-left hover:bg-hover" onClick={() => setRenaming(true)}>
              {fmt("zaicode.folderParts.renameFolderItem")}
            </button>
            <button
              type="button"
              role="menuitem"
              className="block w-full px-1.5 py-0.5 text-left text-destructive hover:bg-hover"
              title={fmt("zaicode.folderParts.deleteNote")}
              onClick={() => {
                onClose();
                deleteFolder(folder.id);
              }}
            >
              {fmt(ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS.deleteFolder)}
            </button>
          </>
        )}
      </div>
    </>
  );
}

export function ZaicodeProjectFolderHeader({
  folder,
  count,
  collapsed,
  className,
}: {
  folder: ZaicodeProjectFolder | null;
  count: number;
  collapsed: boolean;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const folders = useZaicodeProjectFolders((state) => state.folders);
  const setCollapsed = useZaicodeProjectFolders((state) => state.setCollapsed);
  const [menuOpen, setMenuOpen] = useState(false);
  const unfiled = folder === null;
  const label = unfiled ? fmt("zaicode.folderParts.noFolder") : folder.name;
  // Unfiled holds whatever is not filed, so folding it away would hide live
  // projects; only real folders can collapse.
  const collapsible = !unfiled;
  return (
    <div
      data-zaicode-folder-header={unfiled ? ZAICODE_UNFILED : folder.id}
      data-zaicode-folder-count={count}
      className={cn("group/folder relative flex items-center gap-1 px-1 py-0.5", className)}
    >
      {collapsible ? (
        <button
          type="button"
          className="flex size-4 items-center justify-center text-foreground-subtlest hover:text-foreground"
          aria-expanded={!collapsed}
          aria-label={fmt(collapsed ? "zaicode.folderParts.expandLabel" : "zaicode.folderParts.collapseLabel", { label })}
          title={fmt(collapsed ? "zaicode.folderParts.expandLabel" : "zaicode.folderParts.collapseLabel", { label })}
          onClick={() => setCollapsed(folder!.id, !collapsed)}
        >
          {collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
        </button>
      ) : (
        <span className="inline-block size-4" />
      )}
      <Folder className="size-3 shrink-0 text-foreground-subtlest" />
      <span className="truncate text-ui-sm text-foreground-subtle" title={label}>
        {label}
      </span>
      {count === 0 ? <span className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.folderParts.emptyWord")}</span> : null}
      <span className="text-ui-sm tabular-nums text-foreground-subtlest">{count}</span>
      {!unfiled ? (
        <button
          type="button"
          className="ml-auto opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/folder:opacity-100"
          aria-label={fmt("zaicode.folderParts.folderOptionsLabel", { name: folder.name })}
          title={fmt("zaicode.folderParts.folderOptionsLabel", { name: folder.name })}
          onClick={() => setMenuOpen((value) => !value)}
        >
          <MoreHorizontal className="size-3" />
        </button>
      ) : null}
      {menuOpen && folder ? <ZaicodeFolderMenu folder={folder} onClose={() => setMenuOpen(false)} /> : null}
      {unfiled ? <span className="sr-only">{fmt("zaicode.folderParts.foldersCountSr", { count: folders.length })}</span> : null}
    </div>
  );
}

export function ZaicodeProjectPinButton({ projectId, pinned }: { projectId: string; pinned: boolean }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const togglePinned = useZaicodeProjectFolders((state) => state.togglePinned);
  return (
    <button
      type="button"
      data-zaicode-pin={projectId}
      data-zaicode-pin-state={pinned ? "pinned" : "unpinned"}
      // Not hover-revealed: the row carries no `group/row`, so a
      // `group-hover/row:opacity-100` would never fire and the button would sit
      // at opacity 0 forever. The caller already mounts it only with the rest
      // of the row's actions, so it is visible exactly when it is reachable.
      className={cn(
        "flex size-4 shrink-0 items-center justify-center",
        pinned
          ? "text-[var(--zaicode-highlight,var(--color-warning))]"
          : "text-foreground-subtlest hover:bg-hover hover:text-foreground",
      )}
      aria-pressed={pinned}
      aria-label={fmt(pinned ? ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS.unpin : "zaicode.folderParts.pinProjectTitle")}
      title={
        pinned
          ? fmt(ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS.unpin)
          : fmt("zaicode.folderParts.pinProjectHintTitle")
      }
      onClick={(event) => {
        event.stopPropagation();
        togglePinned(projectId);
      }}
    >
      {pinned ? <Pin className="size-3" /> : <PinOff className="size-3" />}
    </button>
  );
}

/** The keyboard-reachable alternative to dragging a project into a folder. */
export function ZaicodeProjectMoveMenu({ projectId, folderId }: { projectId: string; folderId: string }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const folders = useZaicodeProjectFolders((state) => state.folders);
  const moveProject = useZaicodeProjectFolders((state) => state.moveProject);
  const targets = moveTargetsFor({ folders } as never);
  return (
    <div role="group" data-zaicode-project-move={projectId} className="flex flex-col gap-px">
      {targets.map((target) => (
        <button
          key={target.id}
          type="button"
          role="menuitemradio"
          aria-checked={folderId === target.id}
          className={cn(
            "block w-full px-1.5 py-0.5 text-left hover:bg-hover",
            folderId === target.id && "bg-selected text-foreground",
          )}
          title={
            target.id === ZAICODE_UNFILED ? fmt(ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS.unfile) : fmt("zaicode.folderParts.moveIntoLabel", { target: target.label })
          }
          onClick={() => moveProject(projectId, target.id === ZAICODE_UNFILED ? null : target.id)}
        >
          {target.id === ZAICODE_UNFILED ? fmt(ZAICODE_PROJECT_DESTRUCTIVE_LABEL_IDS.unfile) : fmt("zaicode.folderParts.moveIntoLabel", { target: target.label })}
        </button>
      ))}
    </div>
  );
}
