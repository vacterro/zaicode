import type { SpgColors } from "./saipeggleColors.js";
import { saipeggleText, saipeggleTextWidth } from "./saipeggleFont.js";
import type { SpgGame } from "./saipeggleGame.js";
import { SPG_BOARD, SPG_H, SPG_LONG_SHOT, SPG_POWER_INFO, SPG_W, saipeggleMultiplier, saipeggleMultiplierMarks } from "./saipeggleModel.js";
import { pxBead, pxPanel } from "./saipegglePixels.js";
import type { SpgView } from "./saipeggleDraw.js";

/** SAIPEGGLE's side panels, top line, banners and full-screen messages. */

const fmt = (value: number) => value.toLocaleString("en-US");

type SpgFmt = (id: string, values?: Record<string, string | number>) => string;
function hudText(view: SpgView | undefined, id: string, fallback: string, values?: Record<string, string | number>): string {
  return view?.fmt ? view.fmt(id, values) : fallback;
}

function leftPanel(ctx: CanvasRenderingContext2D, game: SpgGame, c: SpgColors, view?: SpgView): void {
  pxPanel(ctx, 0, 0, SPG_BOARD.left, SPG_H, c.panel, c.frameLight, c.frame);
  saipeggleText(ctx, hudText(view, "zaicode.saipeggle.hud.balls", "BALLS"), 24, 6, c.dim, { align: "center" });
  saipeggleText(ctx, String(game.ballsLeft), 24, 16, c.text, { align: "center", scale: 2 });
  // The tube: one bead per ball left, the next one on top.
  const top = 36;
  const bottom = 196;
  ctx.fillStyle = c.bg;
  ctx.fillRect(17, top, 14, bottom - top);
  ctx.fillStyle = c.frame;
  ctx.fillRect(16, top, 1, bottom - top);
  ctx.fillRect(31, top, 1, bottom - top);
  const shown = Math.min(game.ballsLeft, Math.floor((bottom - top - 4) / 8));
  for (let i = 0; i < shown; i += 1) pxBead(ctx, 24, bottom - 6 - i * 8, 3, c.ball, c.ballShade, c.text);
  const info = SPG_POWER_INFO[game.power];
  saipeggleText(ctx, hudText(view, "zaicode.saipeggle.hud.power", "POWER"), 24, 202, c.dim, { align: "center" });
  saipeggleText(ctx, view?.powerShort ?? info.shortId, 24, 212, c.peg.green.lit, { align: "center" });
  const charge =
    game.power === "guide"
      ? game.guideShots
      : game.power === "pyramid"
        ? game.pyramidTurns
        : game.power === "zen"
          ? game.zenShots
          : game.guideShots || game.pyramidTurns || game.zenShots;
  if (charge > 0) saipeggleText(ctx, `x${charge}`, 24, 222, c.highlight, { align: "center" });
}

function rightPanel(ctx: CanvasRenderingContext2D, game: SpgGame, c: SpgColors, view?: SpgView): void {
  const x = SPG_BOARD.right;
  const w = SPG_W - x;
  pxPanel(ctx, x, 0, w, SPG_H, c.panel, c.frameLight, c.frame);
  const multiplier = saipeggleMultiplier(game.orangeHit, game.orangeTotal);
  saipeggleText(ctx, hudText(view, "zaicode.saipeggle.hud.fever", "FEVER"), x + w / 2, 6, c.dim, { align: "center" });
  saipeggleText(ctx, `x${multiplier}`, x + w / 2, 16, multiplier >= 5 ? c.peg.orange.lit : c.text, { align: "center", scale: 2 });
  const top = 36;
  const bottom = 214;
  const barX = x + 9;
  ctx.fillStyle = c.bg;
  ctx.fillRect(barX, top, 10, bottom - top);
  const total = Math.max(1, game.orangeTotal);
  const cell = (bottom - top) / total;
  for (let i = 0; i < game.orangeHit && i < total; i += 1) {
    const y0 = Math.round(bottom - (i + 1) * cell);
    const y1 = Math.round(bottom - i * cell);
    ctx.fillStyle = i % 2 === 0 ? c.peg.orange.base : c.peg.orange.lit;
    ctx.fillRect(barX + 1, y0 + 1, 8, Math.max(1, y1 - y0 - 1));
  }
  for (const mark of saipeggleMultiplierMarks(total)) {
    const y = Math.round(bottom - mark.at * cell);
    ctx.fillStyle = c.frameLight;
    ctx.fillRect(barX - 2, y, 14, 1);
    saipeggleText(ctx, `x${mark.multiplier}`, barX + 13, y - 3, game.orangeHit >= mark.at ? c.highlight : c.dim);
  }
  saipeggleText(ctx, `${Math.max(0, game.orangeTotal - game.orangeHit)}`, x + w / 2, 220, c.peg.orange.lit, { align: "center" });
  saipeggleText(ctx, hudText(view, "zaicode.saipeggle.hud.left", "LEFT"), x + w / 2, 229, c.dim, { align: "center" });
}

function topLine(ctx: CanvasRenderingContext2D, game: SpgGame, c: SpgColors, view?: SpgView): void {
  ctx.fillStyle = c.bg;
  ctx.fillRect(SPG_BOARD.left, 0, SPG_BOARD.right - SPG_BOARD.left, SPG_BOARD.top);
  saipeggleText(ctx, fmt(game.score), SPG_BOARD.left + 4, 4, c.text);
  const levelName = view?.levelName ?? game.spec.name;
  const title = `${game.spec.stage ? `${game.spec.id} ` : ""}${levelName}`.toUpperCase();
  const room = Math.floor((SPG_BOARD.right - SPG_BOARD.left - 90) / 6);
  saipeggleText(ctx, title.length > room ? `${title.slice(0, room - 1)}.` : title, SPG_BOARD.right - 4, 4, c.dim, { align: "right" });
}

function box(ctx: CanvasRenderingContext2D, c: SpgColors, w: number, h: number): { x: number; y: number } {
  const x = Math.round((SPG_BOARD.left + SPG_BOARD.right - w) / 2);
  const y = Math.round((SPG_H - h) / 2);
  pxPanel(ctx, x, y, w, h, c.panel, c.frameLight, c.frame);
  return { x, y };
}

function lines(ctx: CanvasRenderingContext2D, c: SpgColors, rows: readonly [string, string, number?][], x: number, y: number): void {
  let top = y;
  for (const [text, color, scale] of rows) {
    saipeggleText(ctx, text, x, top, color, { align: "center", scale: scale ?? 1, shadow: c.bg });
    top += (scale ?? 1) * 7 + 5;
  }
}

export function drawSaipeggleHud(ctx: CanvasRenderingContext2D, game: SpgGame, c: SpgColors, view?: SpgView): void {
  leftPanel(ctx, game, c, view);
  rightPanel(ctx, game, c, view);
  topLine(ctx, game, c, view);
}

export function drawSaipeggleOverlay(ctx: CanvasRenderingContext2D, game: SpgGame, c: SpgColors, view: SpgView): void {
  const mid = (SPG_BOARD.left + SPG_BOARD.right) / 2;
  if (game.banner && game.phase !== "won" && game.phase !== "lost" && game.phase !== "intro") {
    const blink = game.banner.age > 1.5 && Math.floor(game.banner.age * 16) % 2 === 0;
    if (!blink) {
      // Its own band, so a banner never mixes with the pegs and the floating points under it.
      const bannerText = game.banner.textId && view.fmt
        ? view.fmt(game.banner.textId, game.banner.textValues && view.fmt ? Object.fromEntries(Object.entries(game.banner.textValues).map(([k, v]) => [k, typeof v === "string" && v.startsWith("zaicode.saipeggle.") ? view.fmt!(v) : v])) : game.banner.textValues)
        : game.banner.textId === "zaicode.saipeggle.banner.longShot"
          ? hudText(view, "zaicode.saipeggle.banner.longShot", "LONG SHOT", { value: fmt(SPG_LONG_SHOT) })
          : game.banner.text;
      const scale = saipeggleTextWidth(bannerText, 2) <= SPG_BOARD.right - SPG_BOARD.left - 16 ? 2 : 1;
      const height = scale * 7 + 10;
      pxPanel(ctx, SPG_BOARD.left + 4, 60, SPG_BOARD.right - SPG_BOARD.left - 8, height, c.panel, c.frameLight, c.frame);
      saipeggleText(ctx, bannerText, mid, 65, game.fever ? c.peg.orange.lit : c.highlight, { align: "center", scale, shadow: c.bg });
    }
  }
  const blinkOn = Math.floor(view.time * 2) % 2 === 0;
  if (game.phase === "intro") {
    const info = SPG_POWER_INFO[game.power];
    const b = box(ctx, c, 200, 104);
    lines(ctx, c, [
      [game.spec.stage ? hudText(view, "zaicode.saipeggle.hud.level", `LEVEL ${game.spec.id}`, { id: game.spec.id }) : hudText(view, "zaicode.saipeggle.hud.quickPlay", "QUICK PLAY"), c.dim],
      [(view?.levelName ?? game.spec.name).toUpperCase().slice(0, 16), c.highlight, 2],
      [hudText(view, "zaicode.saipeggle.hud.master", `MASTER ${(view?.powerMaster ?? info.masterId).toUpperCase()}`, { master: (view?.powerMaster ?? info.masterId).toUpperCase() }), c.text],
      [hudText(view, "zaicode.saipeggle.hud.powerLine", `POWER: ${(view?.powerName ?? info.nameId).toUpperCase()}`, { name: (view?.powerName ?? info.nameId).toUpperCase() }), c.peg.green.lit],
      [hudText(view, "zaicode.saipeggle.hud.orangeBalls", `${game.orangeTotal} ORANGE · ${game.ballsLeft} BALLS`, { orange: game.orangeTotal, balls: game.ballsLeft }), c.peg.orange.lit],
      [blinkOn ? hudText(view, "zaicode.saipeggle.hud.clickSpace", "CLICK OR SPACE") : "", c.text],
    ], mid, b.y + 8);
  } else if (game.phase === "won" && game.phaseTime > 0.4) {
    const b = box(ctx, c, 200, 118);
    lines(ctx, c, [
      [hudText(view, "zaicode.saipeggle.hud.levelClear", "LEVEL CLEAR!"), c.highlight, 2],
      [hudText(view, "zaicode.saipeggle.hud.feverBonus", `FEVER     +${fmt(game.feverBonus)}`, { value: fmt(game.feverBonus) }), c.peg.orange.lit],
      [hudText(view, "zaicode.saipeggle.hud.ballsBonus", `BALLS     +${fmt(game.ballBonus)}`, { value: fmt(game.ballBonus) }), c.peg.blue.lit],
      [hudText(view, "zaicode.saipeggle.hud.score", `SCORE ${fmt(game.score)}`, { value: fmt(game.score) }), c.text, 2],
      [view.best !== null && game.score >= view.best ? hudText(view, "zaicode.saipeggle.hud.newBest", "NEW BEST!") : view.best !== null ? hudText(view, "zaicode.saipeggle.hud.best", `BEST ${fmt(view.best)}`, { value: fmt(view.best) }) : "", c.peg.green.lit],
      [blinkOn ? hudText(view, "zaicode.saipeggle.hud.clickNextReplay", "CLICK: NEXT   R: REPLAY") : "", c.text],
    ], mid, b.y + 8);
  } else if (game.phase === "lost" && game.phaseTime > 0.4) {
    const b = box(ctx, c, 196, 84);
    const left = game.orangeTotal - game.orangeHit;
    lines(ctx, c, [
      [hudText(view, "zaicode.saipeggle.hud.outOfBalls", "OUT OF BALLS"), c.peg.orange.lit, 2],
      [left === 1 ? hudText(view, "zaicode.saipeggle.hud.orangeLeftOne", `${left} ORANGE PEG LEFT`, { left }) : hudText(view, "zaicode.saipeggle.hud.orangeLeftMany", `${left} ORANGE PEGS LEFT`, { left }), c.text],
      [hudText(view, "zaicode.saipeggle.hud.score", `SCORE ${fmt(game.score)}`, { value: fmt(game.score) }), c.dim],
      [blinkOn ? hudText(view, "zaicode.saipeggle.hud.clickRetry", "CLICK OR R: TRY AGAIN") : "", c.text],
    ], mid, b.y + 10);
  }
  if (view.paused) {
    const b = box(ctx, c, 160, 50);
    lines(ctx, c, [
      [hudText(view, "zaicode.saipeggle.hud.paused", "PAUSED"), c.highlight, 2],
      [hudText(view, "zaicode.saipeggle.hud.pauseHint", "P: RESUME  ESC: MENU"), c.text],
    ], mid, b.y + 10);
  }
}
