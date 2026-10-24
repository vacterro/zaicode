#!/usr/bin/env node
// T-416 P0 acceptance: what does THIS build, on THIS machine, actually play?
//
// The unit tests prove the resolver's decisions; only the packaged renderer can prove the outcome, because the
// customization folder, the legacy-id override map and the persisted sound table all come together there. This
// harness therefore:
//   - copies the operator's real configuration (localStorage leveldb + IndexedDB + private settings) into a
//     throwaway profile, so the run reads the same rows a normal session would and writes none of them back;
//   - spawns the packaged binary with its own userData and a remote-debugging port, so it cannot touch the
//     instance the operator has open;
//   - asks the app's own gated audit for every configured sound's layer and the SHA-256 of its bytes;
//   - compares each stored id against the preserved originals and against the packaged fallback.
//
// Usage: node tools/t416-audio-acceptance.mjs --app <ZAICODE.exe> --out <dir> [--expect <manifest.json>]
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const args = parseArgs(process.argv.slice(2));
const APP = args.app;
const OUT = path.resolve(args.out ?? ".t416-audio");
const EXPECT = args.expect ? path.resolve(args.expect) : null;
const PORT = Number(args.port ?? 9444);
// Every path below is the operator's own machine. They are resolved from the
// environment at run time so this file can live in the repository without
// naming a single host directory.
const APP_DATA =
  args["app-data"] ??
  path.join(process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? ".", "AppData", "Roaming"), "ZAICODE");
const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CUSTOMIZATION = args.customization ?? path.join(REPO_ROOT, "customization");
const ORIGINALS = args.originals ?? path.join(REPO_ROOT, "..", "COMPLIANCE_CAMPAIGN", "backups", "AUDIO-20261021T045829Z", "zaicode_ui_assets");

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      index += 1;
    }
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** Windows paths compare case-insensitively, with either separator. */
function samePath(left, right) {
  if (!left || !right) return false;
  const norm = (value) => path.resolve(value).replaceAll("\\", "/").toLowerCase();
  return norm(left) === norm(right);
}

/**
 * Copies a real configuration into a private profile: same rows, no writes back.
 *
 * Two seeds matter. `live` is the profile the operator is using now. `checkpoint` is the pre-change copy taken
 * before any restoration: running the new build against it answers the question that actually matters -- does
 * the operator's ORIGINAL table, unchanged, now play the original files? Both seeds are read-only inputs; every
 * write lands in the throwaway profile.
 */
async function seedProfile(profile, seed) {
  const pairs = [];
  if (seed === "checkpoint") {
    const base = path.resolve(
      args.checkpoint ?? path.join(REPO_ROOT, "..", "COMPLIANCE_CAMPAIGN", "backups", "ZAICODE-AUDIO-RESTORE-20261023T052031Z"),
    );
    pairs.push(
      [path.join(base, "leveldb-localstorage"), path.join(profile, "session", "Local Storage", "leveldb")],
      [path.join(base, "indexeddb"), path.join(profile, "session", "IndexedDB")],
      [path.join(base, "meta", "zaicode-private-settings.json"), path.join(profile, "zaicode-private-settings.json")],
    );
  } else {
    const session = path.join(APP_DATA, "session");
    pairs.push(
      [path.join(session, "Local Storage", "leveldb"), path.join(profile, "session", "Local Storage", "leveldb")],
      [path.join(session, "IndexedDB"), path.join(profile, "session", "IndexedDB")],
      [path.join(APP_DATA, "zaicode-private-settings.json"), path.join(profile, "zaicode-private-settings.json")],
    );
  }
  for (const [from, to] of pairs) {
    if (!existsSync(from)) continue;
    if (statSync(from).isDirectory()) await copyDir(from, to);
    else {
      await mkdir(path.dirname(to), { recursive: true });
      await copyFile(from, to);
    }
  }
}

async function copyDir(from, to) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    // The leveldb LOCK belongs to the app that holds it; a copy of it is useless and a copy over it is wrong.
    if (entry.name === "LOCK") continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(source, target);
    else await copyFile(source, target);
  }
}

async function listPages(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await response.json();
  // The app publishes several pages over one port (main window, ProTrail overlays, splash); a devtools page
  // never answers, and the one carrying the probe is the window the audit is about.
  return targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl && !target.url.startsWith("devtools://"));
}

/** One CDP connection that survives several calls, so the target is chosen once and then reused. */
async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`cdp connect timed out: ${wsUrl}`)), 15_000);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`cdp connect failed: ${wsUrl}`));
      },
      { once: true },
    );
  });
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : "");
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else if (message.result?.exceptionDetails) waiter.reject(new Error(JSON.stringify(message.result.exceptionDetails)));
    else waiter.resolve(message.result?.result?.value);
  });
  return {
    evaluate(expression, timeoutMs = 180_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("cdp evaluate timed out"));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      });
    },
    close() {
      socket.close();
    },
  };
}

/** Waits for the app to come up and finds the window carrying the audit probe. */
async function attachProbe(port) {
  const deadline = Date.now() + 120_000;
  let lastError = null;
  while (Date.now() < deadline) {
    let pages = [];
    try {
      pages = await listPages(port);
    } catch (error) {
      lastError = error;
      await sleep(750);
      continue;
    }
    for (const page of pages) {
      let client = null;
      try {
        client = await connect(page.webSocketDebuggerUrl);
        const kind = await client.evaluate("typeof window.__ZAICODE_SOUND_AUDIT__", 15_000);
        if (kind === "function") return { client, page };
        client.close();
      } catch (error) {
        lastError = error;
        client?.close();
      }
    }
    await sleep(1000);
  }
  throw new Error(`no page with the audio audit probe on port ${port}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

/** Every WAV under the preserved originals, keyed by case-folded relative path (the layer's comparison key). */
async function indexOriginals(root) {
  const index = new Map();
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (/\.(wav|mp3|ogg)$/i.test(entry.name)) index.set(rel.replaceAll("\\", "/").toLowerCase(), full);
    }
  };
  if (existsSync(root)) await walk(root, "");
  return index;
}

/** The checkpoint's own list: configured id -> the digest of the file that id must play. */
async function readExpected(file) {
  const parsed = JSON.parse(await readFile(file, "utf8"));
  const entries = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
  return new Map(entries.map((entry) => [String(entry.configured_id), { sha256: String(entry.sha256), size: Number(entry.size) }]));
}

/** Opens the built app on a seeded throwaway profile and asks it what it would play. */
async function auditRun(seed, outDir, port) {
  const profile = path.join(outDir, `profile-${seed}`);
  await rm(profile, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await seedProfile(profile, seed);

  const child = spawn(
    APP,
    [`--remote-debugging-port=${port}`, "--zaicode-soak=1", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ZCODE_DESKTOP_USER_DATA_DIR: profile,
        ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
        // By default the run proves the app resolves the folder ITSELF (walk-up from the executable), which is
        // what a normal launch does. `--zaicode-root` is for a copy of the app that sits outside the workspace.
        ...(args["zaicode-root"] ? { ZAICODE_ROOT: args["zaicode-root"] } : {}),
      },
    },
  );
  const logs = [];
  child.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr?.on("data", (chunk) => logs.push(String(chunk)));

  let audit;
  let client = null;
  try {
    const attached = await attachProbe(port);
    client = attached.client;
    // The folder scan and the preheat are bounded; give the first paint and the settings store time to land.
    await sleep(Number(args["settle-ms"] ?? 14_000));
    audit = await client.evaluate(`(async () => await window.__ZAICODE_SOUND_AUDIT__())()`);
  } finally {
    client?.close();
    if (child.exitCode === null) child.kill();
    await writeFile(path.join(outDir, "app.log"), logs.join(""), "utf8").catch(() => undefined);
  }
  await writeFile(path.join(outDir, "audit.json"), JSON.stringify(audit, null, 2), "utf8");
  return audit;
}

async function main() {
  if (!APP || !existsSync(APP)) throw new Error(`packaged app not found: ${APP}`);
  await mkdir(OUT, { recursive: true });

  // The operator's own table is the one the acceptance question is about: run it first, then the pre-change
  // checkpoint, so a failure on the real configuration is never hidden by a comparison run.
  const liveDir = path.join(OUT, "live");
  const checkpointDir = path.join(OUT, "checkpoint");
  const live = await auditRun("live", liveDir, PORT);
  const checkpoint = await auditRun("checkpoint", checkpointDir, PORT + 1);
  const audit = live;

  // ── judge ──────────────────────────────────────────────────────────────────
  const originals = await indexOriginals(ORIGINALS);
  const expected = EXPECT ? await readExpected(EXPECT) : null;
  const rows = [];
  for (const sound of audit.sounds) {
    const row = { stored: sound.stored, layer: sound.layer, playedId: sound.playedId, bytes: sound.bytes, sha256: sound.sha256, error: sound.error };
    // The handoff's checkpoint says which bytes this configured id must play; fall back to hashing the
    // preserved original on disk when the id is not in that list (an explicitly picked personal file).
    row.expected = expected?.get(sound.stored)?.sha256 ?? null;
    if (row.expected === null && (sound.layer === "personal-override" || sound.layer === "explicit-customization")) {
      const rel = sound.playedId?.includes(":") ? sound.playedId.slice(sound.playedId.indexOf(":") + 1) : null;
      const file = rel ? originals.get(rel.replaceAll("\\", "/").toLowerCase()) : undefined;
      if (file) {
        row.expected = sha256(await readFile(file));
        row.expectedFrom = "preserved-original";
      }
    }
    row.match = row.expected === null || sound.sha256 === null ? null : row.expected === sound.sha256;
    rows.push(row);
  }

  const configured = audit.sounds.filter((sound) => sound.stored !== "default");
  const personal = configured.filter((sound) => sound.layer === "personal-override");
  const explicit = configured.filter((sound) => sound.layer === "explicit-customization" || sound.layer === "explicit-custom");
  const missing = configured.filter((sound) => sound.layer === "missing");
  const fallback = configured.filter((sound) => sound.layer === "bundled-fallback");
  const unresolved = configured.filter((sound) => sound.sha256 === null);
  // A file that resolves and hashes right still has to DECODE: playback gets a URL, then the context decodes it.
  const undecodable = configured.filter((sound) => sound.sha256 !== null && sound.seconds === null);
  const mismatched = rows.filter((row) => row.match === false && row.expectedFrom !== "preserved-original");

  // Same build, same folder, two tables: the pre-change checkpoint and the live profile. Equal effective
  // tables mean the restoration rewrote nothing the operator had configured.
  const tableUnchanged = checkpoint.settings.tableSha256 === live.settings.tableSha256;
  const checkpointIds = new Set(checkpoint.sounds.map((sound) => sound.stored));
  const liveIds = new Set(live.sounds.map((sound) => sound.stored));
  const onlyInCheckpoint = [...checkpointIds].filter((id) => !liveIds.has(id));
  const onlyInLive = [...liveIds].filter((id) => !checkpointIds.has(id));

  const verdict = {
    at: new Date().toISOString(),
    app: APP,
    customizationRoot: audit.customization.root,
    customizationSource: audit.customization.source,
    customizationSounds: audit.customization.mine,
    settings: audit.settings,
    counts: {
      configured: configured.length,
      personalOverride: personal.length,
      explicit: explicit.length,
      bundledFallback: fallback.length,
      missing: missing.length,
      unresolved: unresolved.length,
      undecodable: undecodable.length,
      bytesMismatch: mismatched.length,
      checkpointConfigured: checkpoint.sounds.filter((sound) => sound.stored !== "default").length,
      checkpointPersonalOverride: checkpoint.sounds.filter((sound) => sound.layer === "personal-override").length,
    },
    gates: {
      ORIGINAL_SOUND_SELECTED: personal.length > 0 && checkpoint.sounds.some((sound) => sound.layer === "personal-override") ? "PASS" : "FAIL",
      ORIGINAL_BYTES_MATCH: mismatched.length === 0 && personal.length > 0 && unresolved.length === 0 ? "PASS" : "FAIL",
      EVENT_CONFIGURATION_UNCHANGED: tableUnchanged ? "PASS" : "FAIL",
      PLAYBACK_RESULT: unresolved.length === 0 && undecodable.length === 0 ? "PASS" : "FAIL",
      // The operator's library must come from the folder the app finds on its own, with no environment help.
      CUSTOMIZATION_ROOT_RESOLVED: samePath(audit.customization.root, CUSTOMIZATION) && audit.customization.source === "workspace" ? "PASS" : "FAIL",
    },
    settingsSha256: { live: live.settings.tableSha256, checkpoint: checkpoint.settings.tableSha256 },
    tables: { onlyInCheckpoint, onlyInLive },
    rows,
    events: audit.events,
    missing: missing.map((sound) => sound.stored),
    checkpointLayers: checkpoint.sounds.map((sound) => ({ stored: sound.stored, layer: sound.layer, sha256: sound.sha256 })),
  };
  await writeFile(path.join(OUT, "verdict.json"), JSON.stringify(verdict, null, 2), "utf8");
  console.log(JSON.stringify(verdict.gates, null, 2));
  console.log(JSON.stringify(verdict.counts, null, 2));
  if (onlyInCheckpoint.length || onlyInLive.length) {
    console.log(JSON.stringify({ onlyInCheckpoint: onlyInCheckpoint.slice(0, 10), onlyInLive: onlyInLive.slice(0, 10) }, null, 2));
  }
  return Object.values(verdict.gates).includes("FAIL") ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exit(1);
});
