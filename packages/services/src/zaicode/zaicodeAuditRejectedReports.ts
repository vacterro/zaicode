import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { ZaicodeAuditRejectedReport } from "@zcode/shared";

/**
 * T-686 §10 / SAIHANDOFF §11: preserve a rejected audit report before the
 * corrective attempt overwrites its path.
 *
 * - Enforces real filesystem containment (`realpathSync`) so symlinks escaping
 *   `campaignDir` are never copied.
 * - Collision-safe naming inside `rejected/` so an earlier preserved artifact
 *   is never silently overwritten.
 * - Returns null when there is nothing to preserve (no path, missing file, or
 *   containment violation).
 */
export function preserveRejectedAuditReport(input: {
  campaignDir: string;
  /** Campaign-relative report path from the wave state. */
  reportFile: string | null | undefined;
  attempt: number;
  reason: string;
  at: string;
}): ZaicodeAuditRejectedReport | null {
  if (!input.reportFile) return null;
  const source = resolve(input.campaignDir, input.reportFile);
  const rel = relative(input.campaignDir, source);
  // Lexical containment check first.
  if (rel.length === 0 || isAbsolute(rel) || rel.startsWith("..")) return null;
  if (!existsSync(source)) return null;

  // Real filesystem identity containment check (blocks symlink escape).
  let realCampaignDir: string;
  let realSource: string;
  try {
    realCampaignDir = realpathSync(input.campaignDir);
    realSource = realpathSync(source);
  } catch {
    return null;
  }
  const realRel = relative(realCampaignDir, realSource);
  if (realRel.length === 0 || isAbsolute(realRel) || realRel.startsWith("..")) return null;

  const attemptNum = Math.max(1, input.attempt);
  const base = basename(source);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let preservedRel = join("rejected", `${attemptNum}-${base}`);
  let target = resolve(input.campaignDir, preservedRel);
  let suffix = 2;
  // Collision-safe preservation: never silently overwrite prior rejected evidence.
  while (existsSync(target) && suffix <= 100) {
    preservedRel = join("rejected", `${attemptNum}-${stem}-${suffix}${ext}`);
    target = resolve(input.campaignDir, preservedRel);
    suffix += 1;
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(realSource, target);
  const sha256 = createHash("sha256").update(readFileSync(target)).digest("hex");
  return {
    attempt: attemptNum,
    file: preservedRel.replace(/\\/g, "/"),
    sha256,
    reason: input.reason,
    preservedAt: input.at,
  };
}
