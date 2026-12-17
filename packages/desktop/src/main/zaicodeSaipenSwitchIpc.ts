import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { PlatformChannels, zaicodeSaipenSwitchChangeSchema } from "@zcode/shared";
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
}
