import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What Windows shows for ZAICODE.exe: version strings and the embedded icon.
 *
 * electron-builder writes these with rcedit before it assembles the installer
 * (FileDescription/ProductName = productName, the build/icon.ico images). The
 * release must ship exactly that exe, so bundle-zaicode no longer edits it
 * after packaging; it checks it instead, here.
 */

/** Image payloads of an .ico file (each becomes one RT_ICON resource, byte for byte). */
export function readIcoImages(buffer) {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    throw new Error("not an .ico file");
  }
  const count = buffer.readUInt16LE(4);
  const images = [];
  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 16;
    if (entry + 16 > buffer.length) throw new Error("truncated .ico directory");
    const bytes = buffer.readUInt32LE(entry + 8);
    const offset = buffer.readUInt32LE(entry + 12);
    if (offset + bytes > buffer.length) throw new Error("truncated .ico image");
    images.push(buffer.subarray(offset, offset + bytes));
  }
  return images;
}

/** True when every image of the icon is embedded in the executable. */
export function executableEmbedsIcon(exeBuffer, icoBuffer) {
  const images = readIcoImages(icoBuffer);
  return images.length > 0 && images.every((image) => exeBuffer.indexOf(image) !== -1);
}

const VERSION_INFO_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$v = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:ZAICODE_EXE_METADATA_PATH)",
  "[pscustomobject]@{ productName = $v.ProductName; fileDescription = $v.FileDescription; fileVersion = $v.FileVersion; productVersion = $v.ProductVersion; originalFilename = $v.OriginalFilename; internalName = $v.InternalName; companyName = $v.CompanyName } | ConvertTo-Json -Compress",
].join("; ");

/** Version strings through the Windows API (the same values Explorer and Task Manager show). */
export function readVersionInfo(exePath, { spawn = spawnSync, env = process.env } = {}) {
  const result = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", VERSION_INFO_SCRIPT],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...env, ZAICODE_EXE_METADATA_PATH: exePath },
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `version info unreadable (exit ${result.status ?? "signal"}): ${String(result.stderr || result.error?.message || "").trim()}`,
    );
  }
  return JSON.parse(String(result.stdout).trim());
}

/**
 * Problems with the exe's identity; empty when it is the product's.
 * versionInfo comes from readVersionInfo (injected in tests).
 */
export function exeMetadataProblems({ versionInfo, productName, companyName, appVersion, iconEmbedded }) {
  const problems = [];
  if (versionInfo?.productName !== productName) problems.push(`product-name:${versionInfo?.productName ?? "none"}`);
  if (companyName !== undefined && versionInfo?.companyName !== companyName) {
    problems.push(`company-name:${versionInfo?.companyName ?? "none"}`);
  }
  if (versionInfo?.fileDescription !== productName) {
    problems.push(`file-description:${versionInfo?.fileDescription ?? "none"}`);
  }
  const version = String(appVersion ?? "");
  const sameVersion = (value) => {
    const text = String(value ?? "").trim();
    return text === version || text === `${version}.0`;
  };
  if (!version || !sameVersion(versionInfo?.productVersion)) {
    problems.push(`product-version:${versionInfo?.productVersion ?? "none"}`);
  }
  if (!version || !sameVersion(versionInfo?.fileVersion)) {
    problems.push(`file-version:${versionInfo?.fileVersion ?? "none"}`);
  }
  if (!iconEmbedded) problems.push("icon-not-embedded");
  return problems;
}

/** Full check of one exe on disk. */
export function inspectExecutable({ exePath, iconPath, productName, companyName, appVersion, spawn, env }) {
  const versionInfo = readVersionInfo(exePath, { spawn, env });
  const iconEmbedded = executableEmbedsIcon(readFileSync(exePath), readFileSync(iconPath));
  return {
    versionInfo,
    iconEmbedded,
    problems: exeMetadataProblems({ versionInfo, productName, companyName, appVersion, iconEmbedded }),
  };
}

/** rcedit shipped in electron-builder's winCodeSign cache, if any. */
export function findRcedit(env = process.env) {
  const local = env.LOCALAPPDATA;
  if (!local) return null;
  const cache = join(local, "electron-builder", "Cache", "winCodeSign");
  let entries;
  try {
    entries = readdirSync(cache);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const candidate = join(cache, entry, "rcedit-x64.exe");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * FALLBACK ONLY: write icon + version strings into an exe that no installer was
 * built from. When electron-builder's winCodeSign extraction fails on this
 * machine (non-elevated account, darwin symlinks), the unpacked build is still
 * produced and boot-gated, but the exe keeps Electron's own icon and metadata.
 *
 * It must never touch an exe an installer was already built from: the 0.0.4
 * installer shipped 81ad9ef4... while the gate checked 2169431f... because this
 * edit used to run after electron-builder. It must also run before the boot
 * gate, whose receipt binds the exe's SHA-256 (T-655).
 */
export function applyWindowsIconMetadata({ exePath, iconPath, productName, companyName, productVersion, rcedit, spawn = spawnSync }) {
  if (!existsSync(exePath)) return "missing-exe";
  if (!existsSync(iconPath)) return "missing-icon";
  if (!rcedit) return "no-rcedit";
  const strings = { ProductName: productName, FileDescription: productName, OriginalFilename: `${productName}.exe`, CompanyName: companyName };
  const args = [exePath, "--set-icon", iconPath];
  for (const [key, value] of Object.entries(strings)) args.push("--set-version-string", key, value);
  args.push("--set-file-version", productVersion, "--set-product-version", productVersion);
  const edit = spawn(rcedit, args, { windowsHide: true, stdio: "ignore" });
  return edit.status === 0 ? "applied" : "failed";
}

/**
 * Settle the identity of the exe the boot gate is about to attest.
 * - An installer exists: electron-builder's edit is final; only check it. A wrong
 *   identity refuses the installer (onRefuse), then the fallback edit repairs the
 *   unpacked exe, which is then unpacked-only.
 * - No installer: the fallback edit runs, then the check.
 */
export function settleExecutableIdentity({ exePath, iconPath, productName, companyName, appVersion, hasInstaller, onRefuse, rcedit, spawn, env }) {
  const inspect = () => {
    try {
      return inspectExecutable({ exePath, iconPath, productName, companyName, appVersion, spawn, env });
    } catch (error) {
      return { problems: [`unreadable: ${error instanceof Error ? error.message : String(error)}`] };
    }
  };
  let identity = hasInstaller ? inspect() : null;
  let edited = null;
  if (identity && identity.problems.length > 0) {
    onRefuse(`the installer's exe carries the wrong identity (${identity.problems.join(", ")})`);
    identity = null;
  }
  if (!identity) {
    edited = applyWindowsIconMetadata({ exePath, iconPath, productName, companyName, productVersion: appVersion, rcedit, spawn });
    identity = inspect();
  }
  return { ...identity, edited };
}
