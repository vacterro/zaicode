/**
 * T-735: the tray must be able to hand the operator a diagnostic report even
 * when the main renderer is frozen. Building the text here keeps the action
 * independent of the renderer and testable without Electron.
 *
 * Only identity and health facts: no conversation content, prompts, tool
 * output or credentials.
 */

export interface ZaicodeTrayWindowSnapshot {
  id: number;
  visible: boolean;
  minimized: boolean;
  unresponsive: boolean;
  waitingForResponse: boolean;
  /** Main-process time of the last bounded renderer recovery for this window. */
  lastRecoveryAt: number | null;
  url: string;
}

export interface ZaicodeTrayDiagnosticReportInput {
  generatedAt: string;
  appVersion: string;
  pid: number;
  platform: string;
  executablePath: string;
  appPath: string;
  packaged: boolean;
  logsDir: string;
  crashDir: string;
  autoRestartOnCrash: boolean;
  windows: readonly ZaicodeTrayWindowSnapshot[];
}

function sanitize(value: string): string {
  // Newlines would forge extra fields in the copied report.
  return value.replace(/[\r\n]+/g, " ");
}

export function buildZaicodeTrayDiagnosticReport(input: ZaicodeTrayDiagnosticReportInput): string {
  const lines = [
    "ZAICODE diagnostic report",
    `generatedAt: ${input.generatedAt}`,
    `appVersion: ${input.appVersion}`,
    `platform: ${input.platform}`,
    `packaged: ${input.packaged}`,
    `pid: ${input.pid}`,
    `executable: ${sanitize(input.executablePath)}`,
    `appPath: ${sanitize(input.appPath)}`,
    `logsDir: ${sanitize(input.logsDir)}`,
    `crashDir: ${sanitize(input.crashDir)}`,
    `autoRestartOnCrash: ${input.autoRestartOnCrash}`,
    `windows: ${input.windows.length}`,
  ];
  for (const window of input.windows) {
    lines.push(
      [
        `window ${window.id}`,
        `visible=${window.visible}`,
        `minimized=${window.minimized}`,
        `unresponsive=${window.unresponsive}`,
        `waitingForResponse=${window.waitingForResponse}`,
        `lastRecoveryAt=${window.lastRecoveryAt ?? "never"}`,
        `url=${sanitize(window.url)}`,
      ].join(" "),
    );
  }
  return `${lines.join("\n")}\n`;
}
