import { parseRuntimeInputPresentation } from "@zcode/contracts";
import { operatorTaskStartRoute } from "@zcode/shared";
import { isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  formatIncomingMessage,
  isMidTurnInputPresentation,
} from "../../system-reminder/incoming-message.js";
import { wrapSystemReminderForSource } from "../../system-reminder/source.js";

/** 仅单次请求拥有的投影映射；不写入 canonical history 或 provider payload。 */
export class ProviderEntryOrigins {
  private readonly origins = new WeakMap<RuntimeMessageEntry, readonly RuntimeMessageEntry[]>();

  get(entry: RuntimeMessageEntry): readonly RuntimeMessageEntry[] {
    return this.origins.get(entry) ?? [entry];
  }

  set(entry: RuntimeMessageEntry, inputs: readonly RuntimeMessageEntry[]): void {
    this.origins.set(
      entry,
      inputs.flatMap((input) => this.get(input)),
    );
  }

  hasRealUser(entry: RuntimeMessageEntry): boolean {
    return this.get(entry).some(isCanonicalRealUser);
  }

  representative(entry: RuntimeMessageEntry): RuntimeMessageEntry | undefined {
    const entries = this.get(entry);
    return (
      entries.findLast(isCanonicalRealUser) ??
      entries.findLast((item) => !isRuntimeAttachmentEntry(item))
    );
  }
}

function operatorTaskTransportLines(metadata: {
  operatorTaskFile?: string;
  operatorTaskCarrierMissing?: boolean;
  operatorTaskDelivery?: {
    state: "pending_registration" | "registered" | "intake_committed" | "registration_failed";
    messageId?: string | null;
    ingressId?: string | null;
    sealed?: boolean;
    disposition?: string | null;
    receipt?: string | null;
    source?: string | null;
    ticket?: string | null;
    amended?: boolean;
    nextAction?: string | null;
    ingressDetail?: string | null;
  };
}): string {
  const delivery = metadata.operatorTaskDelivery;
  if (metadata.operatorTaskFile && delivery) {
    if (delivery.state === "intake_committed") {
      const targetParts = [
        delivery.disposition ? `Disposition: ${delivery.disposition}` : null,
        delivery.receipt ? `Receipt: ${delivery.receipt}` : null,
        delivery.ticket ? `Objective: ${delivery.ticket}` : null,
        delivery.source && delivery.amended ? `Amends: ${delivery.source}` : null,
      ].filter(Boolean);
      return [
        "",
        `Operator directive registered by Host (${targetParts.join(" | ") || "INTAKE_COMMITTED"}).`,
        `Original bytes preserved at: ${metadata.operatorTaskFile}`,
        ...(delivery.nextAction ? [`Next engineering action: ${delivery.nextAction}`] : []),
        "Do NOT run manual `saipen start` registration commands; execute the requested engineering directly.",
      ].join("\n");
    }
    if (delivery.state === "registration_failed" || delivery.state === "pending_registration") {
      return [
        "",
        `Operator task transport (Host-owned, exact original bytes): ${metadata.operatorTaskFile}`,
        `Delivery disposition: ${delivery.disposition ?? "PENDING_AUTHORITY"} (host ingress not yet sealed${delivery.ingressDetail ? `: ${delivery.ingressDetail}` : ""}).`,
        "Original bytes remain durably pending. Do NOT guess digests or brute-force `saipen start`; continue authorized engineering and report pending intake truthfully.",
      ].join("\n");
    }
  }
  if (metadata.operatorTaskFile) {
    const route = operatorTaskStartRoute(metadata.operatorTaskFile);
    return [
      "",
      `Operator task transport (Host-owned, exact original bytes): ${metadata.operatorTaskFile}`,
      ...(route
        ? [`Register this message with: \`${route}\` — use these bytes verbatim.`]
        : []),
      "Do not paraphrase, translate or reconstruct the message text.",
    ].join("\n");
  }
  if (metadata.operatorTaskCarrierMissing) {
    return [
      "",
      "SAIPEN project: the Host published no operator task carrier for this message's bytes.",
      "Do not reconstruct or paraphrase it. Report the operator-ingress boundary as blocked instead of guessing.",
    ].join("\n");
  }
  return "";
}

function isCanonicalRealUser(entry: RuntimeMessageEntry): boolean {
  return (
    !isRuntimeAttachmentEntry(entry) &&
    entry.queryScope !== "output_token_continuation" &&
    entry.message.role === "user" &&
    !entry.message.toolCallId &&
    !entry.message.toolName &&
    (!entry.metadata || entry.metadata.source === "real_user")
  );
}

export function isPresentedInput(entry: RuntimeMessageEntry): boolean {
  return parseRuntimeInputPresentation(entry.metadata?.inputPresentation) !== undefined;
}

export function projectIncomingMessageEntries(
  entries: readonly RuntimeMessageEntry[],
  origins: ProviderEntryOrigins,
): RuntimeMessageEntry[] {
  return entries.map((entry) => {
    if (isRuntimeAttachmentEntry(entry) || entry.message.role !== "user") return entry;
    const presentation = parseRuntimeInputPresentation(entry.metadata?.inputPresentation);
    // T-749: the real operator's exact bytes live in a Host-owned carrier. Name
    // the runnable route inside the reminder so registration never needs a
    // digest-guessing loop. Transport guidance only; authority still comes from
    // the broker-sealed ingress that accepted those bytes.
    const operatorTransport =
      entry.metadata?.source === "real_user" ? operatorTaskTransportLines(entry.metadata) : "";
    if (!presentation) {
      // T-783: a startNow prompt has no inputPresentation, but its carrier route
      // is still the supported registration path; omitting it made the agent
      // guess and stop at HOST_PROVENANCE_UNAVAILABLE.
      if (!operatorTransport) return entry;
      const content = entry.message.content;
      const projectedContent =
        typeof content === "string"
          ? `${content}${operatorTransport}`
          : [...content, { type: "text" as const, text: operatorTransport }];
      const projected: RuntimeMessageEntry = {
        ...entry,
        message: { ...entry.message, content: projectedContent },
      };
      origins.set(projected, [entry]);
      return projected;
    }
    const content = entry.message.content;
    if (typeof content !== "string" && content.some((block) => block.type !== "text")) return entry;
    const body =
      typeof content === "string"
        ? content
        : content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    const formatted = formatIncomingMessage(body, presentation);
    // 新轮通知不经过 Attachment 包装；在同一投影边界补齐标签与转义，保持 user 身份和原始历史。
    const text =
      presentation === "task_notification"
        ? wrapSystemReminderForSource("incoming_message", formatted)
        : `${formatted}${operatorTransport}`;
    const projected: RuntimeMessageEntry = isMidTurnInputPresentation(presentation)
      ? {
          kind: "attachment",
          content: text,
          metadata: { source: "incoming_message", inputPresentation: presentation },
        }
      : { ...entry, message: { ...entry.message, content: text } };
    origins.set(projected, [entry]);
    return projected;
  });
}
