import { app, dialog } from "electron";
import { applyManagedSuiteEnvironment } from "./zaicodeManagedSuite.js";

function bootstrapManagedSuite(): boolean {
  if (process.platform !== "win32" || !app?.isPackaged) return false;
  try {
    return applyManagedSuiteEnvironment(process.execPath, process.env);
  } catch {
    // 直接启动也要拒绝不完整的套件，不能意外切换回电脑上的开发工具。
    dialog.showErrorBox(
      "ZAICODE",
      "Setup is incomplete. Finish installation or use Doctor to repair ZAICODE.",
    );
    app.exit(2);
    return false;
  }
}

export const managedSuite = bootstrapManagedSuite();
