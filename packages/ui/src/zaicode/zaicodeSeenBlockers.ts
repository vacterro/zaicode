import { create } from "zustand";
import type { ZaicodeSaipenSnapshot } from "./zaicodeSaipenModel.js";

/**
 * Blocked goals the operator has acknowledged. SAIPEN has no such state, so it
 * is kept here: a seen block keeps its reason but stops alarming (no red chip,
 * line or sidebar tint). The mark names the goal and the reason, so another
 * goal or another reason shows red again.
 */
const STORAGE_KEY = "zaicode-saipen-seen-blockers-v1";
const MAX_MARKS = 100;

export function zaicodeBlockerMark(saipen: ZaicodeSaipenSnapshot | null): string | null {
  const goal = saipen?.v1?.goal;
  return goal && saipen?.blocker ? `${goal.id}\n${saipen.blocker}` : null;
}

export function parseZaicodeSeenBlockers(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((mark): mark is string => typeof mark === "string").slice(-MAX_MARKS)
      : [];
  } catch {
    return [];
  }
}

function load(): string[] {
  try {
    return parseZaicodeSeenBlockers(localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

interface ZaicodeSeenBlockersState {
  marks: string[];
  setSeen: (mark: string, seen: boolean) => void;
}

export const useZaicodeSeenBlockers = create<ZaicodeSeenBlockersState>((set, get) => ({
  marks: load(),
  setSeen: (mark, seen) => {
    const others = get().marks.filter((entry) => entry !== mark);
    const marks = seen ? [...others, mark].slice(-MAX_MARKS) : others;
    set({ marks });
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(marks));
    } catch {
      // The mark still holds in this window.
    }
  },
}));

// Every window shows the same projects: a mark set in one calms the others.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) useZaicodeSeenBlockers.setState({ marks: parseZaicodeSeenBlockers(event.newValue) });
  });
}

export function useZaicodeBlockerSeen(saipen: ZaicodeSaipenSnapshot | null): boolean {
  const mark = zaicodeBlockerMark(saipen);
  return useZaicodeSeenBlockers((state) => mark !== null && state.marks.includes(mark));
}
