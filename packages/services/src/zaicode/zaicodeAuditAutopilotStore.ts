import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
  type ZaicodeAuditAutopilotCampaign,
} from "@zcode/shared";

/**
 * Durable storage for the parent A3 autopilot campaign.
 *
 * The parent record is what makes "start it once" survive a host restart: it
 * names the open iteration, the source revision it audits and the findings that
 * are still open. A campaign that only lived in memory would lose exactly that
 * on the first crash, which is the failure this ticket exists to remove.
 *
 * Writes are atomic (temp file + rename) and reads validate the record's own
 * shape. A file that cannot be read back as a campaign of this schema version
 * is reported as absent rather than half-understood: a half-parsed parent would
 * silently reset iteration numbers, and a reset iteration number is a duplicate
 * dispatch waiting to happen.
 */

export interface ZaicodeAuditAutopilotStore {
  root(): string;
  load(autopilotId: string): ZaicodeAuditAutopilotCampaign | null;
  /** List every readable campaign, newest first. */
  list(): ZaicodeAuditAutopilotCampaign[];
  save(campaign: ZaicodeAuditAutopilotCampaign): void;
  /** Serialize every read-modify-write of one campaign inside this process. */
  withCampaign<T>(autopilotId: string, run: () => Promise<T> | T): Promise<T>;
}

function isCampaign(value: unknown): value is ZaicodeAuditAutopilotCampaign {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ZaicodeAuditAutopilotCampaign>;
  return (
    record.schemaVersion === ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION &&
    typeof record.autopilotId === "string" &&
    record.autopilotId.length > 0 &&
    typeof record.operatorActionId === "string" &&
    Array.isArray(record.projects) &&
    typeof record.state === "string"
  );
}

export function createZaicodeAuditAutopilotStore(options: { rootDir: () => string }): ZaicodeAuditAutopilotStore {
  const locks = new Map<string, Promise<unknown>>();

  const root = () => options.rootDir();

  const file = (autopilotId: string) => join(root(), autopilotId, "campaign.json");

  const load = (autopilotId: string): ZaicodeAuditAutopilotCampaign | null => {
    const path = file(autopilotId);
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      // An unreadable or foreign record is absent, never partially trusted:
      // reading half a campaign would restart its iteration counter at zero.
      if (!isCampaign(parsed)) return null;
      if (parsed.autopilotId !== autopilotId) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  return {
    root,
    load,
    list() {
      const dir = root();
      if (!existsSync(dir)) return [];
      const campaigns: ZaicodeAuditAutopilotCampaign[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const campaign = load(entry.name);
        if (campaign) campaigns.push(campaign);
      }
      campaigns.sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
      return campaigns;
    },
    save(campaign) {
      const path = file(campaign.autopilotId);
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(campaign, null, 2)}\n`, "utf8");
      renameSync(tmp, path);
    },
    withCampaign<T>(autopilotId: string, run: () => Promise<T> | T): Promise<T> {
      const previous = (locks.get(autopilotId) ?? Promise.resolve()) as Promise<unknown>;
      const next = previous.then(run, run);
      const cleanup = next.then(
        () => undefined,
        () => undefined,
      );
      locks.set(autopilotId, cleanup);
      void cleanup.finally(() => {
        // Only the tail of the queue may remove the entry, or a later caller's
        // lock would be dropped and two writers would run at once.
        if (locks.get(autopilotId) === cleanup) locks.delete(autopilotId);
      });
      return next;
    },
  };
}
