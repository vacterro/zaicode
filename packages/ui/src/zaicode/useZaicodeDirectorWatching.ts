import { useEffect, useState } from "react";
import { zaicodeAuditAutopilotHoldsWorkspace, type ZaicodeAuditAutopilotCampaign } from "@zcode/shared";
import type { IZaicodeAuditAutopilotService } from "@zcode/services";
import { useServices } from "@/hooks/useServices.js";
import { zaicodeDirectorWatchingFor, type ZaicodeDirectorWatching } from "./zaicodeDirectorWatching.js";

/**
 * T-607 / SAIHANDOFF-25 §16: shared module-level subscription cache per
 * autopilot service instance so N sidebar project rows share ONE `list()` fetch
 * and ONE coalesced `onDidChange` subscription instead of causing a per-row
 * full-store refresh storm or sidebar jitter.
 */
interface SharedWatchingChannel {
  campaigns: readonly ZaicodeAuditAutopilotCampaign[];
  listeners: Set<(next: readonly ZaicodeAuditAutopilotCampaign[]) => void>;
  disposable: { dispose(): void } | null;
  scheduled: ReturnType<typeof setTimeout> | null;
}

const channels = new WeakMap<IZaicodeAuditAutopilotService, SharedWatchingChannel>();

function subscribeSharedDirectorCampaigns(
  autopilots: IZaicodeAuditAutopilotService,
  listener: (next: readonly ZaicodeAuditAutopilotCampaign[]) => void,
): () => void {
  let channel = channels.get(autopilots);
  if (!channel) {
    channel = {
      campaigns: [],
      listeners: new Set(),
      disposable: null,
      scheduled: null,
    };
    const currentChannel = channel;
    const load = () => {
      void autopilots
        .list()
        .then((next) => {
          currentChannel.campaigns = next;
          for (const notify of currentChannel.listeners) notify(next);
        })
        .catch(() => undefined);
    };
    load();
    if (autopilots.onDidChange) {
      currentChannel.disposable = autopilots.onDidChange(() => {
        if (currentChannel.scheduled !== null) return;
        currentChannel.scheduled = setTimeout(() => {
          currentChannel.scheduled = null;
          load();
        }, 150);
      });
    }
    channels.set(autopilots, currentChannel);
  }
  channel.listeners.add(listener);
  listener(channel.campaigns);
  return () => {
    const existing = channels.get(autopilots);
    if (!existing) return;
    existing.listeners.delete(listener);
    if (existing.listeners.size === 0) {
      if (existing.scheduled !== null) clearTimeout(existing.scheduled);
      existing.disposable?.dispose();
      channels.delete(autopilots);
    }
  };
}

export function useZaicodeDirectorWatching(
  workspacePath: string,
): ZaicodeDirectorWatching | null {
  const autopilots = useServices().zaicodeAuditAutopilotService ?? null;
  const [campaigns, setCampaigns] = useState<readonly ZaicodeAuditAutopilotCampaign[]>([]);

  useEffect(() => {
    if (!autopilots) return;
    return subscribeSharedDirectorCampaigns(autopilots, setCampaigns);
  }, [autopilots]);

  return zaicodeDirectorWatchingFor(campaigns, workspacePath);
}

/**
 * T-647 / SAIHANDOFF-33 §15: is ANY project supervised right now?
 *
 * The workspace view used a per-workspace answer for its initial tab, so an
 * operator whose selected ordinary workspace is not itself watched still saw
 * the empty SETTINGS control while other projects were running. This reads the
 * same durable campaign list and answers about the whole supervised set.
 */
export function useZaicodeDirectorAnyWatching(): boolean {
  const autopilots = useServices().zaicodeAuditAutopilotService ?? null;
  const [campaigns, setCampaigns] = useState<readonly ZaicodeAuditAutopilotCampaign[]>([]);

  useEffect(() => {
    if (!autopilots) return;
    return subscribeSharedDirectorCampaigns(autopilots, setCampaigns);
  }, [autopilots]);

  return campaigns.some(
    (campaign) => campaign.directorConfig?.enabled && zaicodeAuditAutopilotHoldsWorkspace(campaign.state),
  );
}

/**
 * T-647 / SAIHANDOFF-33 §14: the canonical Director campaign ids for a
 * workspace. The row badge uses them to bind an audit campaign to its real
 * owner instead of guessing from the newest timestamp.
 */
export function useZaicodeDirectorAutopilotIds(workspacePath: string): string[] {
  const autopilots = useServices().zaicodeAuditAutopilotService ?? null;
  const [campaigns, setCampaigns] = useState<readonly ZaicodeAuditAutopilotCampaign[]>([]);

  useEffect(() => {
    if (!autopilots) return;
    return subscribeSharedDirectorCampaigns(autopilots, setCampaigns);
  }, [autopilots]);

  const ids: string[] = [];
  for (const campaign of campaigns) {
    if (!campaign.directorConfig?.enabled) continue;
    if (!zaicodeAuditAutopilotHoldsWorkspace(campaign.state)) continue;
    if (!campaign.projects.some((project) => project.workspacePath === workspacePath)) continue;
    ids.push(campaign.autopilotId);
  }
  return ids;
}
