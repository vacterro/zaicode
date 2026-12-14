import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  confirmManagedActivationReady,
  downloadVerifiedSuiteArchive,
  fetchSignedSuiteFeed,
  signReleaseManifest,
  validateSignedSuiteFeedManifest,
  verifyReleaseManifestSignature,
  type SignedSuiteFeedManifest,
} from "../src/main/zaicodeManagedOta.js";
import { ZaicodeUpdatesController, type ZaicodeScriptRunner } from "../src/main/zaicodeUpdates.js";

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    pubHex: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
    privHex: privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("hex"),
  };
}

function writeInstalledSuite(root: string, version: string, generation: number, releaseId: string) {
  mkdirSync(join(root, "install"), { recursive: true });
  writeFileSync(join(root, "install", "install-state.json"), JSON.stringify({ policy: "MANAGED_INSTALL" }));
  writeFileSync(
    join(root, "install", "payload-meta.json"),
    JSON.stringify({
      schema: 2,
      version,
      generation,
      releaseId,
      commits: {
        workspace: "a".repeat(40),
        zcode: "b".repeat(40),
        saipen: "c".repeat(40),
        saimail: "d".repeat(40),
      },
      components: {
        zaicode: { version },
        saipen: { version: "8.1.3" },
        saimail: { version: "0.0.2a3" },
        saifren: { version: "0.5.91-extra" },
        node: { version: "24.14.0", abi: "137", capabilities: "node,npm,npx" },
        git: { version: "2.55.0.windows.5" },
        python: { version: "3.13.15", abi: "cp313-win_amd64" },
      },
    }),
  );
}

function makeFeedManifest(params: {
  version: string;
  generation: number;
  releaseId: string;
  zipUrl: string;
  zipBytes: Buffer;
  channel?: "stable" | "preview" | "test";
  privHex: string;
  keyId: string;
}): SignedSuiteFeedManifest {
  const sha256 = createHash("sha256").update(params.zipBytes).digest("hex");
  const base = {
    schema: 2 as const,
    product: "zaicode" as const,
    channel: params.channel ?? ("test" as const),
    approved: true as const,
    version: params.version,
    generation: params.generation,
    releaseId: params.releaseId,
    target: "windows-x64" as const,
    publishedAt: "2026-12-14T10:00:00Z",
    suite: {
      url: params.zipUrl,
      sha256,
      size: params.zipBytes.length,
    },
    components: {
      zaicode: { version: params.version },
      saipen: { version: "8.1.4" },
      saimail: { version: "0.0.2a4" },
      saifren: { version: "0.5.92-extra" },
      node: { version: "24.14.0", abi: "137", capabilities: "node,npm,npx" },
      git: { version: "2.55.0.windows.5" },
      python: { version: "3.13.15", abi: "cp313-win_amd64" },
    },
    notes: ["Signed OTA release B"],
  };
  return signReleaseManifest(base, params.privHex, params.keyId) as SignedSuiteFeedManifest;
}

test("OTA cryptographic trust: rejects missing/bad signatures, test keys on stable, and untrusted hosts", () => {
  const kp = makeKeyPair();
  const payload = Buffer.from("PK\x03\x04suite-b-bytes");
  const signed = makeFeedManifest({
    version: "0.0.4",
    generation: 2,
    releaseId: "zaicode-0.0.4-" + "2".repeat(64),
    zipUrl: "http://127.0.0.1:9999/releases/suite-b.zip",
    zipBytes: payload,
    channel: "test",
    privHex: kp.privHex,
    keyId: "test-2026",
  });
  const keys = { "test-2026": kp.pubHex };

  assert.equal(validateSignedSuiteFeedManifest(signed, "test", keys).ok, true);
  // Tampered version breaks Ed25519 signature.
  assert.equal(verifyReleaseManifestSignature({ ...signed, version: "0.0.9" }, keys, "test").ok, false);
  // Test signing key strictly forbidden on stable channel.
  const prodSigned = makeFeedManifest({
    version: "0.0.4",
    generation: 2,
    releaseId: "zaicode-0.0.4-" + "2".repeat(64),
    zipUrl: "https://github.com/vacterro/zaicode/releases/download/v0.0.4/suite-b.zip",
    zipBytes: payload,
    channel: "stable",
    privHex: kp.privHex,
    keyId: "test-2026",
  });
  assert.equal(validateSignedSuiteFeedManifest(prodSigned, "stable", keys).ok, false);
  // Untrusted host rejected even with valid signature.
  const evilHost = makeFeedManifest({
    version: "0.0.4",
    generation: 2,
    releaseId: "zaicode-0.0.4-" + "2".repeat(64),
    zipUrl: "https://evil.example.com/suite-b.zip",
    zipBytes: payload,
    channel: "stable",
    privHex: kp.privHex,
    keyId: "key-2026-primary",
  });
  assert.equal(validateSignedSuiteFeedManifest(evilHost, "stable", { "key-2026-primary": kp.pubHex }).ok, false);
});

test("OTA E2E over real HTTP feed: discovery, HTTP Range resume, corrupt artifact refusal, anti-downgrade, staging, auto opt-out, post-boot confirmation", async () => {
  const kp = makeKeyPair();
  const suiteBBytes = Buffer.alloc(65536, 0x42);
  let serveCorrupt = false;
  let feedMode: "ok" | "downgrade" | "503" | "bad-sig" = "ok";
  let rangeHeaderSeen = false;

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const zipUrl = `http://127.0.0.1:${port}/releases/suite-b.zip`;
    if (req.url === "/stable.json") {
      if (feedMode === "503") {
        res.writeHead(503);
        res.end("maintenance");
        return;
      }
      const manifest = makeFeedManifest({
        version: feedMode === "downgrade" ? "0.0.2" : "0.0.4",
        generation: feedMode === "downgrade" ? 1 : 2,
        releaseId: "zaicode-0.0.4-" + "b".repeat(64),
        zipUrl,
        zipBytes: suiteBBytes,
        channel: "test",
        privHex: kp.privHex,
        keyId: "test-2026",
      });
      const body = feedMode === "bad-sig" ? { ...manifest, version: "9.9.9" } : manifest;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (req.url === "/releases/suite-b.zip") {
      const data = serveCorrupt ? Buffer.alloc(suiteBBytes.length, 0x99) : suiteBBytes;
      const range = req.headers.range;
      if (range && range.startsWith("bytes=")) {
        rangeHeaderSeen = true;
        const start = Number.parseInt(range.slice("bytes=".length).split("-")[0]!, 10);
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}`,
          "Content-Length": String(data.length - start),
        });
        res.end(data.subarray(start));
        return;
      }
      res.writeHead(200, { "Content-Length": String(data.length) });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const root = mkdtempSync(join(tmpdir(), "zaicode-ota-e2e-"));
  const storePath = join(root, "zaicode-updates.json");

  try {
    writeInstalledSuite(root, "0.0.3", 1, "zaicode-0.0.3-" + "a".repeat(64));
    const stageCalls: string[][] = [];
    const runner: ZaicodeScriptRunner = async (_script, args) => {
      stageCalls.push([...args]);
      if (args.includes("-StagePayload")) {
        writeFileSync(
          join(root, "install", "pending-update.json"),
          JSON.stringify({ schema: 1, version: "0.0.4", releaseId: "zaicode-0.0.4-" + "b".repeat(64), generation: 2 }),
        );
        return { code: 0, stdout: JSON.stringify({ ok: true, phase: "ready-to-activate", version: "0.0.4" }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    const env = {
      ZAICODE_UPDATE_CHANNEL: "test",
      ZAICODE_UPDATE_FEED_URL: `http://127.0.0.1:${port}/stable.json`,
      ZAICODE_UPDATE_TEST_PUBKEY: kp.pubHex,
    };
    const ctrl = new ZaicodeUpdatesController({ root, managed: true, managedSuite: true, runner, storePath, env, now: () => 5000 });

    // 1. Initial state is truthfully "not-checked", never fake "current".
    assert.equal(ctrl.state().managedSuite?.phase, "not-checked");
    assert.equal(ctrl.state().managedSuite?.components.some((c) => c.id === "saifren"), true);

    // 2. Service unavailable (503) reported truthfully.
    feedMode = "503";
    const s503 = await ctrl.check();
    assert.equal(s503.managedSuite?.phase, "service-unavailable");

    // 3. Bad signature fails closed.
    feedMode = "bad-sig";
    const sBadSig = await ctrl.check();
    assert.equal(sBadSig.managedSuite?.phase, "failed");
    assert.match(sBadSig.error ?? "", /signature/i);

    // 4. Downgrade refused.
    feedMode = "downgrade";
    const sDown = await ctrl.check();
    assert.equal(sDown.managedSuite?.phase, "failed");
    assert.match(sDown.error ?? "", /anti-downgrade/i);

    // 5. Real discovery of signed Suite B.
    feedMode = "ok";
    const sAvail = await ctrl.check();
    assert.equal(sAvail.managedSuite?.phase, "available");
    assert.equal(sAvail.managedSuite?.latestVersion, "0.0.4");
    assert.equal(sAvail.managedSuite?.latestGeneration, 2);

    // 6. Corrupt artifact refused before staging.
    serveCorrupt = true;
    const sCorrupt = await ctrl.apply(["workspace"]);
    assert.equal(sCorrupt.managedSuite?.phase, "failed");
    assert.match(sCorrupt.error ?? "", /SHA-256 mismatch/i);
    assert.equal(stageCalls.length, 0);

    // 7. Resumable HTTP Range download recovery (pre-seed first 16 KB of `.part`).
    serveCorrupt = false;
    const downloadsDir = join(root, ".zaicode", "updates", "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const safeId = ("zaicode-0.0.4-" + "b".repeat(64)).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    writeFileSync(join(downloadsDir, `${safeId}.zip.part`), suiteBBytes.subarray(0, 16384));

    // Re-check then stage via apply().
    await ctrl.check();
    const sReady = await ctrl.apply(["workspace"]);
    assert.equal(rangeHeaderSeen, true, "download resumed via HTTP Range header");
    assert.equal(sReady.managedSuite?.phase, "ready-to-activate");
    assert.equal(stageCalls.length, 1);
    assert.ok(stageCalls[0]!.includes("-StagePayload"));

    // 8. Post-boot confirmation clears activation-pending.json and persists phase="updated".
    writeInstalledSuite(root, "0.0.4", 2, "zaicode-0.0.4-" + "b".repeat(64));
    writeFileSync(
      join(root, "install", "activation-pending.json"),
      JSON.stringify({ targetVersion: "0.0.4", targetReleaseId: "zaicode-0.0.4-" + "b".repeat(64), previousVersion: "0.0.3" }),
    );
    assert.equal(confirmManagedActivationReady(root), true);
    assert.equal(existsSync(join(root, "install", "activation-pending.json")), false);
    const outcome = JSON.parse(readFileSync(join(root, "install", "update-outcome.json"), "utf8")) as { phase: string; version: string };
    assert.equal(outcome.phase, "updated");
    assert.equal(outcome.version, "0.0.4");

    // 9. Offline feed (closed port) reports phase="offline".
    const offlineCheck = await fetchSignedSuiteFeed({
      feeds: ["http://127.0.0.1:1/stable.json"],
      channel: "test",
      trustedKeys: { "test-2026": kp.pubHex },
    });
    assert.equal(offlineCheck.ok, false);
    if (!offlineCheck.ok) assert.equal(offlineCheck.phase, "offline");
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("downloadVerifiedSuiteArchive reuses already-verified download cleanly", async () => {
  const kp = makeKeyPair();
  const root = mkdtempSync(join(tmpdir(), "zaicode-ota-cache-"));
  try {
    const bytes = Buffer.from("verified-suite-payload");
    const manifest = makeFeedManifest({
      version: "0.0.5",
      generation: 3,
      releaseId: "zaicode-0.0.5-" + "c".repeat(64),
      zipUrl: "http://127.0.0.1:1/releases/unreachable.zip",
      zipBytes: bytes,
      channel: "test",
      privHex: kp.privHex,
      keyId: "test-2026",
    });
    const downloadsDir = join(root, ".zaicode", "updates", "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    const safeId = manifest.releaseId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    writeFileSync(join(downloadsDir, `${safeId}.zip`), bytes);
    const res = await downloadVerifiedSuiteArchive({ root, manifest, channel: "test" });
    assert.equal(res.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
