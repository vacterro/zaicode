import { join } from "node:path";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import { PlatformChannels, zaicodeSaipenSwitchChangeSchema } from "@zcode/shared";
import { inspectZaicodeSaipenFolder, trashZaicodeSaipenFolder } from "./zaicodeSaipenFolder.js";
import { changeZaicodeSaipenSwitch, readZaicodeSaipenSwitch } from "./zaicodeSaipenSwitchStore.js";

export function zaicodeSaipenSwitchPath(): string {
  return join(app.getPath("userData"), "zaicode-saipen-switch.json");
}

export function registerZaicodeSaipenSwitchIpc(): void {
  ipcMain.handle(PlatformChannels.GetZaicodeSaipenSwitch, () =>
    readZaicodeSaipenSwitch(zaicodeSaipenSwitchPath()),
  );
  ipcMain.handle(PlatformChannels.ChangeZaicodeSaipenSwitch, (_event, change: unknown) => {
    const next = changeZaicodeSaipenSwitch(
      zaicodeSaipenSwitchPath(),
      zaicodeSaipenSwitchChangeSchema.parse(change),
    );
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(PlatformChannels.ZaicodeSaipenSwitchChanged, next);
      }
    }
    return next;
  });
  ipcMain.handle(PlatformChannels.InspectZaicodeSaipenFolder, (_event, projectPath: unknown) => {
    if (typeof projectPath !== "string") throw new TypeError("Expected a project path");
    return inspectZaicodeSaipenFolder(projectPath);
  });
  ipcMain.handle(PlatformChannels.TrashZaicodeSaipenFolder, (_event, projectPath: unknown, identity: unknown) => {
    if (typeof projectPath !== "string") throw new TypeError("Expected a project path");
    if (typeof identity !== "string") throw new TypeError("Expected a confirmed folder");
    return trashZaicodeSaipenFolder(projectPath, identity, (path) => shell.trashItem(path));
  });
}
