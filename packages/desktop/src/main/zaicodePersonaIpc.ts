import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import {
  normalizeZaicodePersonaSettings,
  PlatformChannels,
  type ZaicodePersonaSettings,
} from "@zcode/shared";

export function zaicodePersonaPath(): string {
  return join(app.getPath("userData"), "zaicode-persona.json");
}

export function readZaicodePersonaFile(path: string): ZaicodePersonaSettings {
  try {
    return normalizeZaicodePersonaSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return normalizeZaicodePersonaSettings(null);
  }
}

export function writeZaicodePersonaFile(path: string, raw: unknown): ZaicodePersonaSettings {
  const next = normalizeZaicodePersonaSettings(raw);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, path);
  return next;
}

export function registerZaicodePersonaIpc(): void {
  ipcMain.handle(PlatformChannels.GetZaicodePersona, () =>
    readZaicodePersonaFile(zaicodePersonaPath()),
  );
  ipcMain.handle(PlatformChannels.SetZaicodePersona, (_event, raw: unknown) => {
    const next = writeZaicodePersonaFile(zaicodePersonaPath(), raw);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(PlatformChannels.ZaicodePersonaChanged, next);
      }
    }
    return next;
  });
}
