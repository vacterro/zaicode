/**
 * The Sounds table: the catalog, the persisted shape, the normalizer and pool
 * selection. Deliberately free of audio, assets and IndexedDB, so the whole
 * settings model can be reasoned about and tested without an AudioContext or
 * a single decoded file. The playback engine that consumes it lives in
 * zaicodeSoundEvents.ts.
 */
import { useSyncExternalStore } from "react";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import {
  ZAICODE_SOUND_LIMIT_MAX,
  normalizeZaicodeSoundLimit,
  normalizeZaicodeSoundOverlap,
  type ZaicodeSoundOverlap,
} from "./zaicodeSoundPolicy.js";
import { isZaicodeChokeGroup } from "./zaicodeSoundVoices.js";
import { zaicodeActionCueEvents } from "./zaicodeActionCues.js";
import { normalizeZaicodeSoundConditions, type ZaicodeSoundConditionFields } from "./zaicodeSoundConditions.js";
import {
  normalizeZaicodePool,
  pickZaicodePoolSound,
  redistributeZaicodePool,
  zaicodeRng,
  type ZaicodePoolEntry,
} from "./zaicodeSoundPools.js";
import { zaicodeSoundEntry } from "./zaicodeSoundCatalog.js";

/**
 * ZAICODE sound events, FastPrompter-style: every action has its own row —
 * on/off, sound, gain in dB relative to the master volume, overlay/replace —
 * and nothing about which sound plays is hard-coded at the call site. Call
 * sites only name the event: `playZaicodeSound("session.new")`.
 *
 * Buttons can also opt in declaratively: `data-zaicode-sound="saipen.start"`
 * plays on click through one document-level listener.
 */

export type ZaicodeSoundGroup =
  | "Agent"
  | "Sessions"
  | "Composer"
  | "Sidebar"
  | "Window"
  | "Engines"
  | "SAIMAIL"
  | "Interface"
  | "Orchestra"
  | "Updates"
  | "SAIPEGGLE";

export interface ZaicodeSoundEventDef {
  id: string;
  group: ZaicodeSoundGroup;
  labelId: string;
  hintId: string;
  /** Pictogram key (see ZaicodeSoundSettings glyphs). */
  glyph: string;
  sound: string;
  enabled: boolean;
  gainDb: number;
}

const fp = (file: string) => `fastprompter:${file}`;

export const ZAICODE_SOUND_EVENTS: readonly ZaicodeSoundEventDef[] = [
  // Agent state (the former cue table)
  { id: "agent.done", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.done.label", hintId: "zaicode.settings.soundEvent.agent.done.hint", glyph: "check", sound: "default", enabled: true, gainDb: 0 },
  { id: "agent.failed", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.failed.label", hintId: "zaicode.settings.soundEvent.agent.failed.hint", glyph: "cross", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: 0 },
  { id: "agent.question", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.question.label", hintId: "zaicode.settings.soundEvent.agent.question.hint", glyph: "question", sound: fp("chime_bell_ding1.wav"), enabled: true, gainDb: 0 },
  { id: "agent.human", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.human.label", hintId: "zaicode.settings.soundEvent.agent.human.hint", glyph: "hand", sound: fp("notify.wav"), enabled: true, gainDb: 0 },
  { id: "agent.update", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.update.label", hintId: "zaicode.settings.soundEvent.agent.update.hint", glyph: "dot", sound: fp("blip_b.wav"), enabled: false, gainDb: -6 },
  { id: "agent.started", group: "Agent", labelId: "zaicode.settings.soundEvent.agent.started.label", hintId: "zaicode.settings.soundEvent.agent.started.hint", glyph: "play", sound: fp("pop.wav"), enabled: false, gainDb: -6 },
  { id: "audit.start", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.start.label", hintId: "zaicode.settings.soundEvent.audit.start.hint", glyph: "play", sound: fp("menu_mnu_click.wav"), enabled: true, gainDb: -6 },
  { id: "audit.plan", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.plan.label", hintId: "zaicode.settings.soundEvent.audit.plan.hint", glyph: "plus", sound: fp("click_soft.wav"), enabled: true, gainDb: -8 },
  { id: "audit.waveDone", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.waveDone.label", hintId: "zaicode.settings.soundEvent.audit.waveDone.hint", glyph: "step", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "audit.complete", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.complete.label", hintId: "zaicode.settings.soundEvent.audit.complete.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -4 },
  { id: "audit.blocked", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.blocked.label", hintId: "zaicode.settings.soundEvent.audit.blocked.hint", glyph: "warn", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: -4 },
  { id: "audit.cancel", group: "Agent", labelId: "zaicode.settings.soundEvent.audit.cancel.label", hintId: "zaicode.settings.soundEvent.audit.cancel.hint", glyph: "cross", sound: fp("ui_clear.wav"), enabled: true, gainDb: -8 },
  { id: "changes.heal", group: "Agent", labelId: "zaicode.settings.soundEvent.changes.heal.label", hintId: "zaicode.settings.soundEvent.changes.heal.hint", glyph: "plus", sound: fp("pop.wav"), enabled: true, gainDb: -10 },
  { id: "changes.damage", group: "Agent", labelId: "zaicode.settings.soundEvent.changes.damage.label", hintId: "zaicode.settings.soundEvent.changes.damage.hint", glyph: "cross", sound: fp("click_tactile_click.wav"), enabled: true, gainDb: -10 },
  { id: "changes.spawn", group: "Agent", labelId: "zaicode.settings.soundEvent.changes.spawn.label", hintId: "zaicode.settings.soundEvent.changes.spawn.hint", glyph: "plus", sound: fp("pop.wav"), enabled: false, gainDb: -8 },
  // Sessions
  { id: "session.new", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.new.label", hintId: "zaicode.settings.soundEvent.session.new.hint", glyph: "plus", sound: fp("ui_new.wav"), enabled: true, gainDb: -3 },
  { id: "session.open", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.open.label", hintId: "zaicode.settings.soundEvent.session.open.hint", glyph: "swap", sound: fp("button1.wav"), enabled: false, gainDb: -6 },
  { id: "session.archive", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.archive.label", hintId: "zaicode.settings.soundEvent.session.archive.hint", glyph: "box", sound: fp("chest_closed.wav"), enabled: true, gainDb: -3 },
  { id: "session.restore", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.restore.label", hintId: "zaicode.settings.soundEvent.session.restore.hint", glyph: "undo", sound: fp("chest_open.wav"), enabled: true, gainDb: -3 },
  { id: "session.rename", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.rename.label", hintId: "zaicode.settings.soundEvent.session.rename.hint", glyph: "pen", sound: fp("click_soft.wav"), enabled: true, gainDb: -6 },
  { id: "session.pin", group: "Sessions", labelId: "zaicode.settings.soundEvent.session.pin.label", hintId: "zaicode.settings.soundEvent.session.pin.hint", glyph: "pin", sound: fp("click_tactile_click.wav"), enabled: true, gainDb: -6 },
  // Composer / SAIPEN strip
  { id: "composer.send", group: "Composer", labelId: "zaicode.settings.soundEvent.composer.send.label", hintId: "zaicode.settings.soundEvent.composer.send.hint", glyph: "send", sound: fp("blip_c.wav"), enabled: false, gainDb: -8 },
  { id: "saipen.start", group: "Composer", labelId: "zaicode.settings.soundEvent.saipen.start.label", hintId: "zaicode.settings.soundEvent.saipen.start.hint", glyph: "play", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -4 },
  { id: "saipen.step", group: "Composer", labelId: "zaicode.settings.soundEvent.saipen.step.label", hintId: "zaicode.settings.soundEvent.saipen.step.hint", glyph: "step", sound: fp("menu_mnu_next.wav"), enabled: true, gainDb: -4 },
  { id: "saipen.clear", group: "Composer", labelId: "zaicode.settings.soundEvent.saipen.clear.label", hintId: "zaicode.settings.soundEvent.saipen.clear.hint", glyph: "cross", sound: fp("ui_clear.wav"), enabled: true, gainDb: -4 },
  { id: "saipen.mode", group: "Composer", labelId: "zaicode.settings.soundEvent.saipen.mode.label", hintId: "zaicode.settings.soundEvent.saipen.mode.hint", glyph: "grid", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -4 },
  // Sidebar
  { id: "sidebar.project", group: "Sidebar", labelId: "zaicode.settings.soundEvent.sidebar.project.label", hintId: "zaicode.settings.soundEvent.sidebar.project.hint", glyph: "folder", sound: fp("menu1.wav"), enabled: true, gainDb: -21.5 },
  { id: "sidebar.drop", group: "Sidebar", labelId: "zaicode.settings.soundEvent.sidebar.drop.label", hintId: "zaicode.settings.soundEvent.sidebar.drop.hint", glyph: "move", sound: fp("pop_up_02.wav"), enabled: true, gainDb: -6 },
  { id: "sidebar.mode", group: "Sidebar", labelId: "zaicode.settings.soundEvent.sidebar.mode.label", hintId: "zaicode.settings.soundEvent.sidebar.mode.hint", glyph: "list", sound: fp("menu_mnu_click.wav"), enabled: true, gainDb: -8 },
  { id: "sidebar.collapse", group: "Sidebar", labelId: "zaicode.settings.soundEvent.sidebar.collapse.label", hintId: "zaicode.settings.soundEvent.sidebar.collapse.hint", glyph: "fold", sound: fp("click_mouse_click3.wav"), enabled: false, gainDb: -10 },
  // Window
  { id: "window.snap", group: "Window", labelId: "zaicode.settings.soundEvent.window.snap.label", hintId: "zaicode.settings.soundEvent.window.snap.hint", glyph: "grid", sound: fp("pop_up_02.wav"), enabled: true, gainDb: -3 },
  { id: "window.picker", group: "Window", labelId: "zaicode.settings.soundEvent.window.picker.label", hintId: "zaicode.settings.soundEvent.window.picker.hint", glyph: "grid", sound: fp("menu_launch_upmenu1.wav"), enabled: true, gainDb: -8 },
  { id: "window.preset", group: "Window", labelId: "zaicode.settings.soundEvent.window.preset.label", hintId: "zaicode.settings.soundEvent.window.preset.hint", glyph: "save", sound: fp("ui_save.wav"), enabled: true, gainDb: -4 },
  { id: "window.drag", group: "Window", labelId: "zaicode.settings.soundEvent.window.drag.label", hintId: "zaicode.settings.soundEvent.window.drag.hint", glyph: "move", sound: fp("blip_c.wav"), enabled: false, gainDb: -10 },
  // Engines, workers, limits, autostart
  { id: "engine.select", group: "Engines", labelId: "zaicode.settings.soundEvent.engine.select.label", hintId: "zaicode.settings.soundEvent.engine.select.hint", glyph: "engine", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -6 },
  { id: "worker.launch", group: "Engines", labelId: "zaicode.settings.soundEvent.worker.launch.label", hintId: "zaicode.settings.soundEvent.worker.launch.hint", glyph: "play", sound: fp("menu_launch_upmenu1.wav"), enabled: true, gainDb: -6 },
  { id: "worker.exit", group: "Engines", labelId: "zaicode.settings.soundEvent.worker.exit.label", hintId: "zaicode.settings.soundEvent.worker.exit.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "worker.fail", group: "Engines", labelId: "zaicode.settings.soundEvent.worker.fail.label", hintId: "zaicode.settings.soundEvent.worker.fail.hint", glyph: "cross", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: -4 },
  { id: "worker.fix", group: "Engines", labelId: "zaicode.settings.soundEvent.worker.fix.label", hintId: "zaicode.settings.soundEvent.worker.fix.hint", glyph: "wrench", sound: fp("click_tactile_click.wav"), enabled: true, gainDb: -8 },
  { id: "limits.refill", group: "Engines", labelId: "zaicode.settings.soundEvent.limits.refill.label", hintId: "zaicode.settings.soundEvent.limits.refill.hint", glyph: "battery", sound: fp("success_levelup.wav"), enabled: true, gainDb: -4 },
  { id: "limits.low", group: "Engines", labelId: "zaicode.settings.soundEvent.limits.low.label", hintId: "zaicode.settings.soundEvent.limits.low.hint", glyph: "warn", sound: fp("pop.wav"), enabled: true, gainDb: -4 },
  { id: "limits.refresh", group: "Engines", labelId: "zaicode.settings.soundEvent.limits.refresh.label", hintId: "zaicode.settings.soundEvent.limits.refresh.hint", glyph: "refresh", sound: fp("pop_up_02.wav"), enabled: false, gainDb: -10 },
  { id: "autostart.fire", group: "Engines", labelId: "zaicode.settings.soundEvent.autostart.fire.label", hintId: "zaicode.settings.soundEvent.autostart.fire.hint", glyph: "clock", sound: fp("newday.wav"), enabled: true, gainDb: -6 },
  // T-134: the free pool had no voice of its own (it only showed a card).
  { id: "free.ready", group: "Engines", labelId: "zaicode.settings.soundEvent.free.ready.label", hintId: "zaicode.settings.soundEvent.free.ready.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "free.newModel", group: "Engines", labelId: "zaicode.settings.soundEvent.free.newModel.label", hintId: "zaicode.settings.soundEvent.free.newModel.hint", glyph: "plus", sound: fp("click_soft.wav"), enabled: true, gainDb: -8 },
  { id: "autostart.missed", group: "Engines", labelId: "zaicode.settings.soundEvent.autostart.missed.label", hintId: "zaicode.settings.soundEvent.autostart.missed.hint", glyph: "clock", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: -6 },
  // SAIMAIL
  { id: "saimail.new", group: "SAIMAIL", labelId: "zaicode.settings.soundEvent.saimail.new.label", hintId: "zaicode.settings.soundEvent.saimail.new.hint", glyph: "mail", sound: fp("notify.wav"), enabled: true, gainDb: -2 },
  { id: "saimail.open", group: "SAIMAIL", labelId: "zaicode.settings.soundEvent.saimail.open.label", hintId: "zaicode.settings.soundEvent.saimail.open.hint", glyph: "mail", sound: fp("menu1.wav"), enabled: true, gainDb: -6 },
  // Interface
  { id: "ui.settings", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.settings.label", hintId: "zaicode.settings.soundEvent.ui.settings.hint", glyph: "gear", sound: fp("panel_open.wav"), enabled: true, gainDb: -8 },
  { id: "ui.copy", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.copy.label", hintId: "zaicode.settings.soundEvent.ui.copy.hint", glyph: "copy", sound: fp("pop.wav"), enabled: true, gainDb: -8 },
  { id: "ui.hotkey", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.hotkey.label", hintId: "zaicode.settings.soundEvent.ui.hotkey.hint", glyph: "key", sound: fp("menu_mnu_click.wav"), enabled: false, gainDb: -10 },
  { id: "ui.toggle", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.toggle.label", hintId: "zaicode.settings.soundEvent.ui.toggle.hint", glyph: "toggle", sound: fp("tick_on.wav"), enabled: true, gainDb: -10 },
  { id: "ui.button", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.button.label", hintId: "zaicode.settings.soundEvent.ui.button.hint", glyph: "dot", sound: fp("click_tactile_click.wav"), enabled: true, gainDb: -16 },
  { id: "ui.select", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.select.label", hintId: "zaicode.settings.soundEvent.ui.select.hint", glyph: "list", sound: fp("menu_mnu_click.wav"), enabled: true, gainDb: -14 },
  { id: "ui.contextMenu", group: "Interface", labelId: "zaicode.settings.soundEvent.ui.contextMenu.label", hintId: "zaicode.settings.soundEvent.ui.contextMenu.hint", glyph: "grid", sound: fp("menu_launch_upmenu1.wav"), enabled: true, gainDb: -12 },
  { id: "todo.tick", group: "Interface", labelId: "zaicode.settings.soundEvent.todo.tick.label", hintId: "zaicode.settings.soundEvent.todo.tick.hint", glyph: "check", sound: fp("tick_on.wav"), enabled: true, gainDb: -8 },
  { id: "problip.goal", group: "Interface", labelId: "zaicode.settings.soundEvent.problip.goal.label", hintId: "zaicode.settings.soundEvent.problip.goal.hint", glyph: "star", sound: fp("success_levelup.wav"), enabled: true, gainDb: -4 },
  // Orchestra (SRC-060): every kind of control has its own voice. One listener
  // per kind (installZaicodeDeclarativeSounds); a control with its own cue wins.
  { id: "ui.tab", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.tab.label", hintId: "zaicode.settings.soundEvent.ui.tab.hint", glyph: "list", sound: fp("click_hint.wav"), enabled: true, gainDb: -12 },
  { id: "ui.menuItem", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.menuItem.label", hintId: "zaicode.settings.soundEvent.ui.menuItem.hint", glyph: "list", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -14 },
  { id: "ui.menuOpen", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.menuOpen.label", hintId: "zaicode.settings.soundEvent.ui.menuOpen.hint", glyph: "grid", sound: fp("menu1.wav"), enabled: true, gainDb: -14 },
  { id: "ui.checkOn", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.checkOn.label", hintId: "zaicode.settings.soundEvent.ui.checkOn.hint", glyph: "check", sound: fp("tick_on.wav"), enabled: true, gainDb: -12 },
  { id: "ui.checkOff", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.checkOff.label", hintId: "zaicode.settings.soundEvent.ui.checkOff.hint", glyph: "cross", sound: fp("tick_off.wav"), enabled: true, gainDb: -12 },
  { id: "ui.slider", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.slider.label", hintId: "zaicode.settings.soundEvent.ui.slider.hint", glyph: "dot", sound: fp("blip_c.wav"), enabled: true, gainDb: -16 },
  { id: "ui.link", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.link.label", hintId: "zaicode.settings.soundEvent.ui.link.hint", glyph: "swap", sound: fp("click_soft.wav"), enabled: true, gainDb: -12 },
  { id: "ui.expand", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.expand.label", hintId: "zaicode.settings.soundEvent.ui.expand.hint", glyph: "fold", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -14 },
  { id: "ui.collapse", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.collapse.label", hintId: "zaicode.settings.soundEvent.ui.collapse.hint", glyph: "fold", sound: fp("click_mouse_click3.wav"), enabled: true, gainDb: -14 },
  { id: "ui.dialogOpen", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.dialogOpen.label", hintId: "zaicode.settings.soundEvent.ui.dialogOpen.hint", glyph: "box", sound: fp("pop.wav"), enabled: true, gainDb: -12 },
  { id: "ui.dialogClose", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.dialogClose.label", hintId: "zaicode.settings.soundEvent.ui.dialogClose.hint", glyph: "box", sound: fp("click_soft.wav"), enabled: true, gainDb: -12 },
  { id: "ui.denied", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.denied.label", hintId: "zaicode.settings.soundEvent.ui.denied.hint", glyph: "cross", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: -12 },
  { id: "ui.paste", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.paste.label", hintId: "zaicode.settings.soundEvent.ui.paste.hint", glyph: "copy", sound: fp("pop.wav"), enabled: true, gainDb: -12 },
  { id: "ui.toast", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.toast.label", hintId: "zaicode.settings.soundEvent.ui.toast.hint", glyph: "dot", sound: fp("notify.wav"), enabled: true, gainDb: -14 },
  { id: "ui.escape", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.escape.label", hintId: "zaicode.settings.soundEvent.ui.escape.hint", glyph: "undo", sound: fp("blip_c.wav"), enabled: false, gainDb: -14 },
  { id: "ui.hover", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.hover.label", hintId: "zaicode.settings.soundEvent.ui.hover.hint", glyph: "dot", sound: fp("cs_style/buttonrollover.wav"), enabled: false, gainDb: -22 },
  { id: "ui.typing", group: "Orchestra", labelId: "zaicode.settings.soundEvent.ui.typing.label", hintId: "zaicode.settings.soundEvent.ui.typing.hint", glyph: "key", sound: fp("type_key_1.wav"), enabled: false, gainDb: -20 },
  // T-134: ZAICODE, SAIPEN and SAIMAIL update one by one (Settings -> Updates).
  { id: "update.available", group: "Updates", labelId: "zaicode.settings.soundEvent.update.available.label", hintId: "zaicode.settings.soundEvent.update.available.hint", glyph: "refresh", sound: fp("notify.wav"), enabled: true, gainDb: -8 },
  { id: "update.applied", group: "Updates", labelId: "zaicode.settings.soundEvent.update.applied.label", hintId: "zaicode.settings.soundEvent.update.applied.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "update.failed", group: "Updates", labelId: "zaicode.settings.soundEvent.update.failed.label", hintId: "zaicode.settings.soundEvent.update.failed.hint", glyph: "warn", sound: fp("menu_launch_deny1.wav"), enabled: true, gainDb: -6 },
  // SAIPEGGLE (SRC-062): the game's own voices; the peg hits climb a scale within a shot.
  { id: "saipeggle.shoot", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.shoot.label", hintId: "zaicode.settings.soundEvent.saipeggle.shoot.hint", glyph: "play", sound: fp("pop.wav"), enabled: true, gainDb: -8 },
  { id: "saipeggle.peg", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.peg.label", hintId: "zaicode.settings.soundEvent.saipeggle.peg.hint", glyph: "dot", sound: fp("chime_bell_ding1.wav"), enabled: true, gainDb: -10 },
  { id: "saipeggle.clear", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.clear.label", hintId: "zaicode.settings.soundEvent.saipeggle.clear.hint", glyph: "dot", sound: fp("pop.wav"), enabled: true, gainDb: -16 },
  { id: "saipeggle.power", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.power.label", hintId: "zaicode.settings.soundEvent.saipeggle.power.hint", glyph: "star", sound: fp("menu_launch_select1.wav"), enabled: true, gainDb: -6 },
  { id: "saipeggle.bucket", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.bucket.label", hintId: "zaicode.settings.soundEvent.saipeggle.bucket.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "saipeggle.freeBall", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.freeBall.label", hintId: "zaicode.settings.soundEvent.saipeggle.freeBall.hint", glyph: "plus", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "saipeggle.style", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.style.label", hintId: "zaicode.settings.soundEvent.saipeggle.style.hint", glyph: "star", sound: fp("success_levelup.wav"), enabled: true, gainDb: -6 },
  { id: "saipeggle.lost", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.lost.label", hintId: "zaicode.settings.soundEvent.saipeggle.lost.hint", glyph: "cross", sound: fp("blip_c.wav"), enabled: true, gainDb: -12 },
  { id: "saipeggle.fever", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.fever.label", hintId: "zaicode.settings.soundEvent.saipeggle.fever.hint", glyph: "star", sound: fp("chime_bell_ding1.wav"), enabled: true, gainDb: -4 },
  { id: "saipeggle.feverBucket", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.feverBucket.label", hintId: "zaicode.settings.soundEvent.saipeggle.feverBucket.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -4 },
  { id: "saipeggle.win", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.win.label", hintId: "zaicode.settings.soundEvent.saipeggle.win.hint", glyph: "check", sound: fp("success_levelup.wav"), enabled: true, gainDb: -4 },
  { id: "saipeggle.fail", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.fail.label", hintId: "zaicode.settings.soundEvent.saipeggle.fail.hint", glyph: "warn", sound: fp("ui_clear.wav"), enabled: true, gainDb: -8 },
  { id: "saipeggle.wall", group: "SAIPEGGLE", labelId: "zaicode.settings.soundEvent.saipeggle.wall.label", hintId: "zaicode.settings.soundEvent.saipeggle.wall.hint", glyph: "dot", sound: fp("pop_up_02.wav"), enabled: false, gainDb: -18 },

  // Wave 3, part C: the agent-action cues join the SAME table, in the same
  // Agent group, with the same row controls (sound, pool, gain, mix).
  ...zaicodeActionCueEvents(),
];

const EVENT_BY_ID = new Map(ZAICODE_SOUND_EVENTS.map((event) => [event.id, event]));

export const ZAICODE_SOUND_GAIN_MIN = -24;
export const ZAICODE_SOUND_GAIN_MAX = 12;

/** T-134: `when`, `throughQuiet` and `cooldownSec` (zaicodeSoundConditions.ts) ride on every row. */
export interface ZaicodeSoundEventSetting extends ZaicodeSoundConditionFields {
  enabled: boolean;
  /** The single sound, in Single mode; the fallback in Pool mode. */
  sound: string;
  gainDb: number;
  /**
   * Wave 3: automatic loudness compensation, dB, ON TOP of the operator's own
   * gainDb. Kept apart so "Undo normalization" can drop it without touching
   * what the operator picked or how loud they asked for it.
   */
  normalizeDb: number;
  /** replace = stop this event's previous sound first; overlay = let them mix. */
  mode: "overlay" | "replace";
  /** single = one sound; pool = a weighted set, one of which plays each time. */
  soundMode: ZaicodeSoundSelectionMode;
  /** Only consulted in pool mode; shares come from normalizing the weights. */
  pool: ZaicodePoolEntry[];
}

export const ZAICODE_SOUND_SELECTION_MODES = ["single", "pool"] as const;
export type ZaicodeSoundSelectionMode = (typeof ZAICODE_SOUND_SELECTION_MODES)[number];

/** Every gain that plays is the operator's gain plus the automatic compensation. */
export function zaicodeEffectiveGainDb(row: Pick<ZaicodeSoundEventSetting, "gainDb" | "normalizeDb">): number {
  return row.gainDb + row.normalizeDb;
}

/**
 * A pool member's stored `missing` flag, corrected by what the folder and the pack hold right now (T-416).
 * The flag was written when a file was gone; when the same path is playable again a member must not stay
 * hidden. Entries no layer here can see keep their flag, so real absence is still reported.
 */
export function zaicodePoolForSelection(pool: readonly ZaicodePoolEntry[]): ZaicodePoolEntry[] {
  if (!pool.some((entry) => entry.missing && zaicodeSoundEntry(entry.id) !== undefined)) return [...pool];
  return pool.map((entry) => (entry.missing && zaicodeSoundEntry(entry.id) !== undefined ? { ...entry, missing: false } : entry));
}

/** What this event will play right now: a pool draw, or the single sound. */
export function zaicodeSoundForEvent(id: string, seed = "default"): string | null {
  const row = readZaicodeSoundSettings().events[id];
  if (!row) return null;
  if (row.soundMode !== "pool" || row.pool.length === 0) return row.sound;
  return pickZaicodePoolSound(zaicodePoolForSelection(row.pool), zaicodeRng(`${id}:${seed}`)) ?? row.sound;
}

/** Every sound an event can reach: its single sound and every usable pool member. */
export function zaicodeSoundsForEvent(id: string): string[] {
  const row = readZaicodeSoundSettings().events[id];
  if (!row) return [];
  return [...new Set([row.sound, ...zaicodePoolForSelection(row.pool).filter((entry) => !entry.missing).map((entry) => entry.id)])];
}

/** The effective probabilities of a pool, exactly as the settings screen shows it. */
export function zaicodePoolSharesForEvent(id: string) {
  const row = readZaicodeSoundSettings().events[id];
  return row ? normalizeZaicodePool(zaicodePoolForSelection(row.pool)) : { shares: [], selectable: 0, totalBps: 0 };
}

/** Move one pool entry's weight; the rest of the pool is redistributed around it. */
export function zaicodeSetPoolWeight(id: string, soundId: string, weight: number): void {
  const current = readZaicodeSoundSettings();
  const row = current.events[id];
  if (!row) return;
  const pool = redistributeZaicodePool(row.pool, soundId, weight);
  writeZaicodeSoundSettings(normalizeZaicodeSoundSettings({ ...current, events: { ...current.events, [id]: { ...row, pool } } }));
}

export interface ZaicodeSoundSettings {
  /** 0..100 */
  masterVolume: number;
  muted: boolean;
  /** Also play while the ZAICODE window is focused. */
  whenFocused: boolean;
  /**
   * SRC-062: interface sounds (buttons, menus, sidebar, sessions, window) cut
   * each other instead of piling up: a new one fades the one still ringing.
   * Agent, engine and mail sounds always mix.
   */
  interfaceOneAtATime: boolean;
  /**
   * How a sound meets the ones still ringing: mix (at most `overlapLimit` at
   * once), queue (one after another, at most `overlapLimit` waiting) or cut
   * (the new one fades the rest). Previews, SAIPEGGLE and the background
   * (Problip, Ambience) keep their own rules.
   */
  overlap: ZaicodeSoundOverlap;
  overlapLimit: number;
  events: Record<string, ZaicodeSoundEventSetting>;
}

export function isZaicodeInterfaceSound(id: string): boolean {
  const group = EVENT_BY_ID.get(id)?.group;
  return group !== undefined && isZaicodeChokeGroup(group);
}

export const STORAGE_KEY = "zaicode-sound-events-v1";
export const LEGACY_CUES_KEY = "zaicode-cues-v1";
export const CHANGE_EVENT = "zaicode-sound-events-changed";

function normalizeStoredPool(raw: unknown): ZaicodePoolEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ZaicodePoolEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as { id?: unknown; weight?: unknown; locked?: unknown; missing?: unknown };
    if (typeof value.id !== "string" || !value.id || out.some((candidate) => candidate.id === value.id)) continue;
    out.push({ id: value.id.slice(0, 200), weight: clamp(value.weight, 0, 1000, 1), locked: value.locked === true, missing: value.missing === true });
  }
  return out;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function defaultZaicodeSoundSettings(): ZaicodeSoundSettings {
  const events: Record<string, ZaicodeSoundEventSetting> = {};
  for (const event of ZAICODE_SOUND_EVENTS) {
    events[event.id] = { enabled: event.enabled, sound: event.sound, gainDb: event.gainDb, normalizeDb: 0, mode: "overlay", soundMode: "single", pool: [] };
  }
  return {
    masterVolume: 60,
    muted: false,
    whenFocused: true,
    interfaceOneAtATime: false,
    overlap: "mix",
    overlapLimit: ZAICODE_SOUND_LIMIT_MAX,
    events,
  };
}

/** Old per-event cue table (0..100 volume) -> rows of the new table. */
function migrateLegacyCues(raw: unknown, into: ZaicodeSoundSettings): ZaicodeSoundSettings {
  const legacy = raw as { enabled?: unknown; whenFocused?: unknown; events?: Record<string, { enabled?: unknown; sound?: unknown; volume?: unknown }> } | null;
  if (!legacy || typeof legacy !== "object") return into;
  const next = { ...into, events: { ...into.events } };
  if (legacy.enabled === false) next.muted = true;
  if (typeof legacy.whenFocused === "boolean") next.whenFocused = legacy.whenFocused;
  for (const [cue, value] of Object.entries(legacy.events ?? {})) {
    const id = `agent.${cue}`;
    const current = next.events[id];
    if (!current || !value) continue;
    const volume = clamp(value.volume, 0, 100, 60);
    next.events[id] = {
      ...current,
      enabled: typeof value.enabled === "boolean" ? value.enabled : current.enabled,
      // "custom" was the file imported for this cue; it keeps playing as the row's own file.
      sound:
        value.sound === "custom"
          ? `custom:${id}`
          : typeof value.sound === "string" && value.sound
            ? value.sound
            : current.sound,
      gainDb: volume <= 0 ? ZAICODE_SOUND_GAIN_MIN : Math.round(20 * Math.log10(volume / 60)),
    };
  }
  return next;
}

export function normalizeZaicodeSoundSettings(raw: unknown): ZaicodeSoundSettings {
  const base = defaultZaicodeSoundSettings();
  if (!raw || typeof raw !== "object") return base;
  const record = raw as Partial<ZaicodeSoundSettings>;
  const events = { ...base.events };
  for (const [id, value] of Object.entries(record.events ?? {})) {
    const current = events[id];
    if (!current || !value || typeof value !== "object") continue;
    events[id] = {
      enabled: typeof value.enabled === "boolean" ? value.enabled : current.enabled,
      sound: typeof value.sound === "string" && value.sound ? value.sound : current.sound,
      gainDb: Math.round(clamp(value.gainDb, ZAICODE_SOUND_GAIN_MIN, ZAICODE_SOUND_GAIN_MAX, current.gainDb) * 2) / 2,
      normalizeDb: Math.round(clamp(value.normalizeDb, ZAICODE_SOUND_GAIN_MIN, ZAICODE_SOUND_GAIN_MAX, 0) * 2) / 2,
      mode: value.mode === "replace" ? "replace" : "overlay",
      soundMode: value.soundMode === "pool" ? "pool" : "single",
      pool: normalizeStoredPool(value.pool),
      ...normalizeZaicodeSoundConditions(value),
    };
  }
  return {
    masterVolume: Math.round(clamp(record.masterVolume, 0, 100, base.masterVolume)),
    muted: record.muted === true,
    whenFocused: record.whenFocused !== false,
    interfaceOneAtATime: record.interfaceOneAtATime === true,
    overlap: normalizeZaicodeSoundOverlap(record.overlap),
    overlapLimit: normalizeZaicodeSoundLimit(record.overlapLimit),
    events,
  };
}

let cached: ZaicodeSoundSettings | null = null;

export function readZaicodeSoundSettings(): ZaicodeSoundSettings {
  if (cached) return cached;
  const stored = readZaicodeSetting(STORAGE_KEY);
  if (stored) {
    try {
      cached = migrateProjectSwitchCue(normalizeZaicodeSoundSettings(JSON.parse(stored)));
      return cached;
    } catch {
      // fall through to defaults
    }
  }
  let legacy: unknown = null;
  try {
    legacy = JSON.parse(readZaicodeSetting(LEGACY_CUES_KEY) ?? "null");
  } catch {
    legacy = null;
  }
  cached = migrateLegacyCues(legacy, defaultZaicodeSoundSettings());
  return cached;
}

/** Reads the table from storage again (a preset wrote it) and tells every open view. */
export function reloadZaicodeSoundSettings(): void {
  cached = null;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function writeZaicodeSoundSettings(next: ZaicodeSoundSettings): void {
  cached = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // applies for this window anyway
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function setZaicodeSoundSettings(patch: Partial<Omit<ZaicodeSoundSettings, "events">>): void {
  writeZaicodeSoundSettings(normalizeZaicodeSoundSettings({ ...readZaicodeSoundSettings(), ...patch }));
}

export function setZaicodeSoundEvent(id: string, patch: Partial<ZaicodeSoundEventSetting>): void {
  const current = readZaicodeSoundSettings();
  const row = current.events[id];
  if (!row) return;
  writeZaicodeSoundSettings(normalizeZaicodeSoundSettings({ ...current, events: { ...current.events, [id]: { ...row, ...patch } } }));
}

export function setAllZaicodeSoundEvents(enabled: boolean): void {
  const current = readZaicodeSoundSettings();
  const events: Record<string, ZaicodeSoundEventSetting> = {};
  for (const [id, row] of Object.entries(current.events)) events[id] = { ...row, enabled };
  writeZaicodeSoundSettings({ ...current, events });
}

export function resetZaicodeSoundSettings(): void {
  writeZaicodeSoundSettings(defaultZaicodeSoundSettings());
}

// SRC-051: the project-switch cue shipped disabled by default, so "switch
// project" stayed silent unless the operator had found the sound table first.
// One-time migration: a stored table from before this change gets the cue on;
// anything the operator explicitly set afterwards is never touched again.
const PROJECT_SWITCH_MIGRATION_KEY = "zaicode-sound-project-switch-on";
export function migrateProjectSwitchCue(into: ZaicodeSoundSettings): ZaicodeSoundSettings {
  if (typeof localStorage === "undefined") return into;
  if (localStorage.getItem(PROJECT_SWITCH_MIGRATION_KEY) === "1") return into;
  try {
    localStorage.setItem(PROJECT_SWITCH_MIGRATION_KEY, "1");
  } catch {
    return into;
  }
  const row = into.events["sidebar.project"];
  if (!row || row.enabled) return into;
  return { ...into, events: { ...into.events, "sidebar.project": { ...row, enabled: true } } };
}

export function useZaicodeSoundSettings(): ZaicodeSoundSettings {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener(CHANGE_EVENT, listener);
      return () => window.removeEventListener(CHANGE_EVENT, listener);
    },
    readZaicodeSoundSettings,
    readZaicodeSoundSettings,
  );
}

export function zaicodeSoundEventDef(id: string): ZaicodeSoundEventDef | undefined {
  return EVENT_BY_ID.get(id);
}
