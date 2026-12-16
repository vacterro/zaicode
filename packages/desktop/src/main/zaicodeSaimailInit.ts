import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readSaimailWorkspaceFacts, runSaimailCli } from "./zaicodeSaimailPost.js";

/** Only a missing preference permits automatic local setup. Null means explicitly off. */
export async function localMailSetupDecision(
  preferencesPath: string,
): Promise<"initialize" | "preserve" | "unreadable"> {
  try {
    const stored: unknown = JSON.parse(await readFile(preferencesPath, "utf8"));
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return "unreadable";
    return Object.hasOwn(stored, "saimailWorkspace") ? "preserve" : "initialize";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "initialize" : "unreadable";
  }
}

/** Managed first use and manual setup share the same private CLI and workspace checks. */
export async function initZaicodeSaimailWorkspace(
  workspace: string,
): Promise<{ ok: boolean; message: string }> {
  const existing = existsSync(join(workspace, "saimail-workspace.json"));
  if (!existing) {
    const result = await runSaimailCli([
      "init",
      "--workspace",
      workspace,
      "--seat",
      "operator",
      "--json",
    ]);
    if (result.missing) {
      return {
        ok: false,
        message: "SAIMAIL is unavailable. Repair the installation, then restart ZAICODE.",
      };
    }
    if (result.code !== 0 || result.json?.ok !== true) {
      return {
        ok: false,
        message: "SAIMAIL could not create the mailbox. Check folder access and retry.",
      };
    }
  }
  // 旧版只检查文件是否存在，损坏的邮箱也会误报成功。
  const facts = readSaimailWorkspaceFacts(workspace);
  if (!facts.exists || !facts.recipientKid || !facts.senderKid) {
    return {
      ok: false,
      message: "The mailbox identity could not be read. Existing files were kept.",
    };
  }
  return { ok: true, message: existing ? "Mailbox already exists." : "Mailbox created." };
}
