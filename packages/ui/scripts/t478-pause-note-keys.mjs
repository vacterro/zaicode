import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const dir = "packages/ui/src/i18n/locales";
const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "saiasui.ts");

// T-478: the old single note asserted an outstanding authorization for every
// paused goal, including one the runtime parked on a blocked verdict. Split by
// origin so the operator is told which one it is; keep the generic key as the
// fallback for rows written before the origin column existed (unknown = claim nothing).
const FALLBACK = "The session's goal is paused. Continuing the queue does not resume it — resume the goal to take it up again.";
const OPERATOR = "You stopped this session's goal. Continuing the queue does not resume it — resume the goal to take it up again.";
// One real translation exists today (et-EE); the rest of the catalog is English
// placeholders, so the new keys follow the same convention.
const OPERATOR_ET = "Sina peatad selle sessiooni eesmärgi. Järjekorra jätkamine ei taasta seda — jätkamiseks taasta eesmärk.";
const SYSTEM = "This session's goal was parked: its remaining work is blocked, not finished. Continuing the queue does not resume it — clear the blocker, then resume the goal.";
const SYSTEM_ET = "Selle sessiooni eesmärk pandi ootele: järelejäänud töö on blokeeritud, mitte lõpetatud. Järjekorra jätkamine ei taasta seda — kõrvalda takistus ja taasta siis eesmärk.";
const FALLBACK_ET = "Sessiooni eesmärk on peatatud. Järjekorra jätkamine ei taasta seda — jätkamiseks taasta eesmärk.";

const q = (s) => JSON.stringify(s);
let touched = 0;
for (const file of files) {
  const path = `${dir}/${file}`;
  const source = readFileSync(path, "utf8");
  const et = file === "et-EE.ts";
  const [fallback, operator, system] = et
    ? [FALLBACK_ET, OPERATOR_ET, SYSTEM_ET]
    : [FALLBACK, OPERATOR, SYSTEM];
  const line = /(\n\s*)"chat\.queue\.sessionPausedNote":\s*"[^"]*"/;
  const match = source.match(line);
  if (!match) {
    console.log("NO_KEY", file);
    continue;
  }
  const indent = match[1];
  const replacement =
    `${indent}"chat.queue.sessionPausedNote": ${q(fallback)},` +
    `${indent}"chat.queue.sessionPausedNote.operator": ${q(operator)},` +
    `${indent}"chat.queue.sessionPausedNote.system": ${q(system)}`;
  writeFileSync(path, source.replace(line, replacement));
  touched++;
}
console.log("updated", touched, "of", files.length);
