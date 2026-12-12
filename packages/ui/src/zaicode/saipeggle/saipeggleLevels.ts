import {
  SPG_BRICK_HALF,
  SPG_PEG_AREA,
  SPG_POWERS,
  type SaipeggleSettings,
  type SpgPeg,
  type SpgPower,
} from "./saipeggleModel.js";
import { saipegglePlaces, type SpgPlace } from "./saipegglePatterns.js";
import { saipeggleRng } from "./saipeggleRandom.js";
import { SPG_TEMPLATES, saipeggleTemplate } from "./saipeggleTemplates.js";

/**
 * SAIPEGGLE levels. The adventure is 11 stages of 5 levels; each stage
 * belongs to a master whose power the green pegs give. A level is a seed and
 * a board design: the same seed always builds the same board. Which pegs are
 * orange and green is dealt again on every attempt (the genre's rule), from
 * the seed and the attempt number, so a retry is fresh but reproducible.
 */

export interface SpgStage {
  index: number;
  nameId: string;
  power: SpgPower;
}

export const SPG_STAGES: readonly SpgStage[] = [
  { index: 1, nameId: "zaicode.saipeggle.stage.1", power: "guide" },
  { index: 2, nameId: "zaicode.saipeggle.stage.2", power: "multiball" },
  { index: 3, nameId: "zaicode.saipeggle.stage.3", power: "pyramid" },
  { index: 4, nameId: "zaicode.saipeggle.stage.4", power: "blast" },
  { index: 5, nameId: "zaicode.saipeggle.stage.5", power: "spooky" },
  { index: 6, nameId: "zaicode.saipeggle.stage.6", power: "lucky" },
  { index: 7, nameId: "zaicode.saipeggle.stage.7", power: "fireball" },
  { index: 8, nameId: "zaicode.saipeggle.stage.8", power: "zen" },
  { index: 9, nameId: "zaicode.saipeggle.stage.9", power: "multiball" },
  { index: 10, nameId: "zaicode.saipeggle.stage.10", power: "fireball" },
  { index: 11, nameId: "zaicode.saipeggle.stage.11", power: "lucky" },
];

export const SPG_LEVELS_PER_STAGE = 5;

export interface SpgLevelSpec {
  /** "3-2" for the adventure, "R:<seed>" for a random level, "C:<code hash>" for an imported one. */
  id: string;
  /** Display name, or a bundle id when it starts with "zaicode.saipeggle." (callers format). */
  name: string;
  /** Bundle id for " II"/" III" suffix (adventure levels only). */
  nameSuffixId?: string;
  /** Raw suffix text (random-level seed), appended after the formatted name. */
  nameSuffixText?: string;
  seed: string;
  template: string;
  /** 1-based adventure stage, null outside the adventure. */
  stage: number | null;
  power: SpgPower;
  /** A shared board: exact places instead of the template. */
  places?: SpgPlace[];
}

const ROMAN = ["", "zaicode.saipeggle.level.roman2", "zaicode.saipeggle.level.roman3"];

/** The 55 adventure levels, in order. */
export function saipeggleCampaign(): SpgLevelSpec[] {
  const order = saipeggleRng("SAIPEGGLE-ADVENTURE").shuffle(SPG_TEMPLATES.map((template) => template.id));
  const specs: SpgLevelSpec[] = [];
  for (const stage of SPG_STAGES) {
    for (let level = 1; level <= SPG_LEVELS_PER_STAGE; level += 1) {
      const index = specs.length;
      const template = saipeggleTemplate(order[index % order.length]!)!;
      specs.push({
        id: `${stage.index}-${level}`,
        name: template.nameId,
        nameSuffixId: ROMAN[Math.floor(index / order.length)] ?? "",
        seed: `ADV-${stage.index}-${level}`,
        template: template.id,
        stage: stage.index,
        power: stage.power,
      });
    }
  }
  return specs;
}

/** A random level from `seed` (any text). */
export function saipeggleRandomSpec(seed: string): SpgLevelSpec {
  const rng = saipeggleRng(`RANDOM/${seed}`);
  const template = rng.pick(SPG_TEMPLATES);
  return { id: `R:${seed}`, name: template.nameId, nameSuffixText: ` · ${seed}`, seed, template: template.id, stage: null, power: rng.pick(SPG_POWERS) };
}

const MARGIN = 5;

/**
 * A place is kept on a 1/16 px grid (exact in binary). The grid used to be
 * half a pixel: a row of bricks on one straight line then wandered +-0.25 px
 * off it, and a ball rolling along the row met a 0.4 px step at every seam and
 * was thrown up by it. 1/16 keeps the row straight to 0.03 px.
 */
function snap(value: number): number {
  return Math.round(value * 16) / 16;
}

function inside(p: SpgPlace): boolean {
  const reach = p.shape === "brick" ? SPG_BRICK_HALF : 0;
  return (
    p.x >= SPG_PEG_AREA.left + reach - MARGIN &&
    p.x <= SPG_PEG_AREA.right - reach + MARGIN &&
    p.y >= SPG_PEG_AREA.top - MARGIN &&
    p.y <= SPG_PEG_AREA.bottom + MARGIN
  );
}

function gap(a: SpgPlace, b: SpgPlace): number {
  return a.shape === "round" && b.shape === "round" ? 10 : 11.5;
}

/** The board's peg places: the template's patterns, kept inside the field, overlaps removed. */
export function saipeggleLayout(spec: SpgLevelSpec, density: number): SpgPlace[] {
  const raw = spec.places ?? (() => {
    const rng = saipeggleRng(`${spec.seed}/layout`);
    const template = saipeggleTemplate(spec.template) ?? SPG_TEMPLATES[0]!;
    return template.build(rng, density).flatMap((pattern) => saipegglePlaces(pattern, rng));
  })();
  const kept: SpgPlace[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !inside(p)) continue;
    if (kept.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < gap(p, q))) continue;
    kept.push({ x: snap(p.x), y: snap(p.y), shape: p.shape, angle: p.angle });
    if (kept.length >= 180) break;
  }
  return kept;
}

/** The pegs for one attempt: orange and green dealt from the seed and the attempt. */
export function saipeggleDeal(places: readonly SpgPlace[], spec: SpgLevelSpec, settings: Pick<SaipeggleSettings, "orange" | "green">, attempt: number): SpgPeg[] {
  const pegs: SpgPeg[] = places.map((p, id) => ({ id, x: p.x, y: p.y, shape: p.shape, angle: p.angle, kind: "blue", lit: false, gone: false }));
  const rng = saipeggleRng(`${spec.seed}/deal/${attempt}`);
  const order = rng.shuffle(pegs.map((peg) => peg.id));
  const orange =
    pegs.length > 0 && settings.orange > 0
      ? Math.max(1, Math.min(settings.orange, Math.floor(pegs.length * 0.45)))
      : 0;
  const green = Math.max(0, Math.min(settings.green, pegs.length - orange - 1));
  order.slice(0, orange).forEach((id) => (pegs[id]!.kind = "orange"));
  order.slice(orange, orange + green).forEach((id) => (pegs[id]!.kind = "green"));
  return pegs;
}

// ---- Level codes: a board anyone can paste in (Settings -> Levels -> Paste code).

const CODE_PREFIX = "SPG1.";

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(code: string): string {
  const unpadded = code.replace(/-/g, "+").replace(/_/g, "/");
  const padded = unpadded.padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), "=");
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

export function saipeggleLevelCode(spec: SpgLevelSpec, places: readonly SpgPlace[]): string {
  const data = {
    n: spec.name.slice(0, 40),
    s: spec.seed,
    w: spec.power,
    p: places.map((p) => [p.x, p.y, p.shape === "brick" ? Math.round((p.angle * 180) / Math.PI) : null]),
  };
  return CODE_PREFIX + toBase64Url(JSON.stringify(data));
}

/** A pasted code -> a level, or null when it is not a SAIPEGGLE code. */
export function saipeggleParseLevelCode(code: string): SpgLevelSpec | null {
  const text = code.trim();
  if (!text.startsWith(CODE_PREFIX)) return null;
  try {
    const data = JSON.parse(fromBase64Url(text.slice(CODE_PREFIX.length))) as { n?: unknown; s?: unknown; w?: unknown; p?: unknown };
    if (!Array.isArray(data.p) || data.p.length === 0 || data.p.length > 300) return null;
    const places: SpgPlace[] = [];
    for (const item of data.p) {
      if (!Array.isArray(item)) return null;
      const [x, y, angle] = item as unknown[];
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const brick = typeof angle === "number" && Number.isFinite(angle);
      places.push({ x, y, shape: brick ? "brick" : "round", angle: brick ? (angle * Math.PI) / 180 : 0 });
    }
    const seed = typeof data.s === "string" && data.s ? data.s.slice(0, 32) : "SHARED";
    const name = typeof data.n === "string" && data.n ? data.n.slice(0, 40) : "zaicode.saipeggle.level.sharedBoard";
    const power = SPG_POWERS.includes(data.w as SpgPower) ? (data.w as SpgPower) : "guide";
    return { id: `C:${seed}:${places.length}`, name, seed, template: "code", stage: null, power, places };
  } catch {
    return null;
  }
}
