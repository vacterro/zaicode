/* oxlint-disable eslint(max-lines) -- Signed OTA manifest crypto, host trust, resumable HTTP Range download, and activation markers share one cohesive trust boundary. */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, join } from "node:path";
import type {
  ZaicodeManagedSuiteComponentInfo,
  ZaicodeManagedSuiteDownloadProgress,
  ZaicodeManagedSuitePhase,
} from "@zcode/shared";

/**
 * Signed OTA release engine for ZAICODE MANAGED_INSTALL suites (§3).
 *
 * Uses Ed25519 signatures over JCS-canonicalized release manifests matching
 * release/ReleaseCrypto.cjs and release/ReleaseLib.ps1, enforces HTTPS + host
 * boundaries + monotonic generation anti-downgrade, supports HTTP Range
 * resumable downloads, verifies SHA-256 before staging, and confirms post-boot
 * activation.
 */

export const DEFAULT_MANAGED_RELEASE_FEEDS = [
  "https://github.com/vacterro/zaicode/releases/latest/download/stable.json",
  "https://releases.zaicode.org/stable.json",
] as const;

export const TRUSTED_RELEASE_KEYS: Readonly<Record<string, string>> = {
  "key-2026-suite": "5aa3476321fb266b0bf69175bae0ed51d5e29deb8e76e9fd4f6ce5285ffb60e6",
  "key-2026-primary": "0f283e314902a7c968e209dbf4f35c932c625bc51dd9798f0ec8307869430d96",
  "key-2026-secondary": "91dead8fcd7d9ab918f801a1dc00cadd96660a3e5ccd965545b2011254ed71c3",
  "test-2026": "c8de7a61961bba990574c47b8b4238e928d269857c990fa0630ebce9e865edee",
};

const ALLOWED_RELEASE_HOSTS = [
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "releases.zaicode.org",
  "release.zaicode.local",
] as const;

const REQUIRED_SUITE_COMPONENTS = ["zaicode", "saipen", "saimail", "saifren", "node", "git", "python"] as const;
type SuiteComponentKey = (typeof REQUIRED_SUITE_COMPONENTS)[number];

const COMPONENT_TITLES: Record<SuiteComponentKey, string> = {
  zaicode: "ZAICODE App",
  saipen: "SAIPEN Protocol",
  saimail: "SAIMAIL",
  saifren: "SAIFREN Router (9router)",
  node: "Private Node.js + npm",
  git: "Private Git",
  python: "Private Python + pip",
};

export interface InstalledSuiteIdentity {
  version: string;
  releaseId: string | null;
  generation: number;
  commits: Record<string, string>;
  components: Record<string, { version: string; abi?: string | null; capabilities?: string | null }>;
}

export interface SignedSuiteFeedManifest {
  schema: 2;
  product: "zaicode";
  channel: "stable" | "preview" | "test";
  approved: true;
  version: string;
  generation: number;
  releaseId: string;
  target: "windows-x64";
  publishedAt?: string;
  suite: {
    url: string;
    mirrors?: string[];
    sha256: string;
    size: number;
  };
  components: Record<SuiteComponentKey, { version: string; abi?: string; capabilities?: string }>;
  notes?: string[];
  signingKeyId: string;
  signature: string;
}

export interface ReleaseFeedConfig {
  feeds: string[];
  channel: "stable" | "preview" | "test";
  trustedKeys: Record<string, string>;
}

export interface FeedFetchResult {
  ok: true;
  manifest: SignedSuiteFeedManifest;
  feedUrl: string;
}

export interface FeedFetchFailure {
  ok: false;
  phase: "offline" | "service-unavailable" | "failed";
  error: string;
  feedUrl: string | null;
}

export type FeedCheckOutcome = FeedFetchResult | FeedFetchFailure;

/** JCS-compatible canonical JSON matching release/ReleaseCrypto.cjs (omits `signature`). */
export function canonicalizeReleaseManifest(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeReleaseManifest).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => key !== "signature")
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeReleaseManifest(record[key])}`).join(",")}}`;
}

function publicKeyFromHex(pubHex: string) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pubHex, "hex")]);
  return createPublicKey({ key: spki, format: "der", type: "spki" });
}

function privateKeyFromHex(privHex: string) {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(privHex, "hex")]);
  return createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
}

export function signReleaseManifest<T extends Record<string, unknown>>(
  manifest: T,
  privateKeyHex: string,
  keyId: string,
): T & { signingKeyId: string; signature: string } {
  const withKey = { ...manifest, signingKeyId: keyId };
  const canonical = canonicalizeReleaseManifest(withKey);
  const sig = cryptoSign(null, Buffer.from(canonical, "utf8"), privateKeyFromHex(privateKeyHex)).toString("hex");
  return { ...withKey, signature: sig };
}

export function verifyReleaseManifestSignature(
  manifest: Record<string, unknown>,
  trustedKeys: Readonly<Record<string, string>> = TRUSTED_RELEASE_KEYS,
  expectedChannel: "stable" | "preview" | "test" = "stable",
): { ok: true } | { ok: false; error: string } {
  const keyId = typeof manifest.signingKeyId === "string" ? manifest.signingKeyId : "";
  const sigHex = typeof manifest.signature === "string" ? manifest.signature : "";
  if (!keyId || !sigHex || !/^[0-9a-f]{128}$/i.test(sigHex)) {
    return { ok: false, error: "Release manifest cryptographic signature or signingKeyId is missing or malformed." };
  }
  if (expectedChannel !== "test" && keyId === "test-2026") {
    return { ok: false, error: "Test signing key is not permitted on production release channels." };
  }
  const pubHex = trustedKeys[keyId];
  if (!pubHex || !/^[0-9a-f]{64}$/i.test(pubHex)) {
    return { ok: false, error: `Unknown or untrusted release signing key ID: ${keyId}` };
  }
  try {
    const canonical = canonicalizeReleaseManifest(manifest);
    const valid = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKeyFromHex(pubHex), Buffer.from(sigHex, "hex"));
    return valid ? { ok: true } : { ok: false, error: "Release manifest Ed25519 signature verification failed." };
  } catch (error) {
    return { ok: false, error: `Release signature check failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function compareSemver(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .replace(/-.*$/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

export function isAllowedReleaseUrl(rawUrl: string, channel: "stable" | "preview" | "test", requireZip = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.pathname.includes("..")) return false;
  if (requireZip && !parsed.pathname.toLowerCase().endsWith(".zip")) return false;
  if (channel === "test" && parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
    return true;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.search && !parsed.hostname.endsWith("githubusercontent.com")) return false;
  const host = parsed.hostname.toLowerCase();
  if ((ALLOWED_RELEASE_HOSTS as readonly string[]).includes(host)) return true;
  if (host.endsWith(".zaicode.org")) return true;
  return false;
}

export function validateSignedSuiteFeedManifest(
  raw: unknown,
  expectedChannel: "stable" | "preview" | "test",
  trustedKeys: Readonly<Record<string, string>> = TRUSTED_RELEASE_KEYS,
): { ok: true; manifest: SignedSuiteFeedManifest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Release feed returned non-object JSON." };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 2 || obj.product !== "zaicode" || obj.target !== "windows-x64" || obj.approved !== true) {
    return { ok: false, error: "Release manifest schema, product, target, or approval check failed." };
  }
  if (obj.channel !== expectedChannel) {
    return { ok: false, error: `Release channel mismatch: expected ${expectedChannel}, got ${String(obj.channel)}.` };
  }
  if (typeof obj.version !== "string" || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(obj.version)) {
    return { ok: false, error: "Invalid release version in manifest." };
  }
  if (typeof obj.generation !== "number" || !Number.isSafeInteger(obj.generation) || obj.generation < 1) {
    return { ok: false, error: "Invalid monotonic generation in release manifest." };
  }
  if (typeof obj.releaseId !== "string" || !obj.releaseId.startsWith("zaicode-")) {
    return { ok: false, error: "Invalid releaseId in release manifest." };
  }

  const sigCheck = verifyReleaseManifestSignature(obj, trustedKeys, expectedChannel);
  if (!sigCheck.ok) return sigCheck;

  const suite = obj.suite as Record<string, unknown> | undefined;
  if (
    !suite ||
    typeof suite !== "object" ||
    typeof suite.url !== "string" ||
    typeof suite.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(suite.sha256) ||
    typeof suite.size !== "number" ||
    !Number.isFinite(suite.size) ||
    suite.size <= 0 ||
    suite.size > 8 * 1024 * 1024 * 1024
  ) {
    return { ok: false, error: "Invalid suite artifact descriptor in release manifest." };
  }
  if (!isAllowedReleaseUrl(suite.url, expectedChannel, true)) {
    return { ok: false, error: `Untrusted suite artifact URL: ${suite.url}` };
  }
  if (Array.isArray(suite.mirrors)) {
    for (const mirror of suite.mirrors) {
      if (typeof mirror !== "string" || !isAllowedReleaseUrl(mirror, expectedChannel, true)) {
        return { ok: false, error: `Untrusted mirror artifact URL: ${String(mirror)}` };
      }
    }
  }

  const components = obj.components as Record<string, unknown> | undefined;
  if (!components || typeof components !== "object") {
    return { ok: false, error: "Release manifest is missing required compatibility components." };
  }
  for (const id of REQUIRED_SUITE_COMPONENTS) {
    const entry = components[id] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object" || typeof entry.version !== "string" || !entry.version) {
      return { ok: false, error: `Release manifest is missing required component: ${id}` };
    }
  }

  return { ok: true, manifest: obj as unknown as SignedSuiteFeedManifest };
}

export function readInstalledSuiteIdentity(root: string): InstalledSuiteIdentity | null {
  const metaPath = join(root, "install", "payload-meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    const version = typeof parsed.version === "string" && parsed.version ? parsed.version : "unknown";
    const releaseId = typeof parsed.releaseId === "string" && parsed.releaseId ? parsed.releaseId : null;
    const generation =
      typeof parsed.generation === "number" && Number.isSafeInteger(parsed.generation) && parsed.generation >= 1
        ? parsed.generation
        : 1;
    const rawCommits = (parsed.commits && typeof parsed.commits === "object" ? parsed.commits : {}) as Record<string, unknown>;
    const commits: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawCommits)) {
      if (typeof v === "string" && v) commits[k] = v;
    }
    const rawComponents = (parsed.components && typeof parsed.components === "object" ? parsed.components : {}) as Record<
      string,
      Record<string, unknown>
    >;
    const components: InstalledSuiteIdentity["components"] = {};
    for (const [k, v] of Object.entries(rawComponents)) {
      if (v && typeof v === "object") {
        components[k] = {
          version: typeof v.version === "string" && v.version ? v.version : "unknown",
          abi: typeof v.abi === "string" ? v.abi : null,
          capabilities: typeof v.capabilities === "string" ? v.capabilities : null,
        };
      }
    }
    return { version, releaseId, generation, commits, components };
  } catch {
    return null;
  }
}

export function resolveReleaseFeedConfig(root: string, env: NodeJS.ProcessEnv = process.env): ReleaseFeedConfig {
  const trustedKeys: Record<string, string> = { ...TRUSTED_RELEASE_KEYS };
  let channel: "stable" | "preview" | "test" = "stable";
  let feeds: string[] = [...DEFAULT_MANAGED_RELEASE_FEEDS];

  const configPath = join(root, "install", "release-config.json");
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (cfg.channel === "stable" || cfg.channel === "preview" || cfg.channel === "test") {
        channel = cfg.channel;
      }
      if (Array.isArray(cfg.feeds)) {
        const list = cfg.feeds.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
        if (list.length > 0) feeds = list;
      }
      if (channel === "test" && cfg.trustedKeys && typeof cfg.trustedKeys === "object") {
        for (const [k, v] of Object.entries(cfg.trustedKeys as Record<string, unknown>)) {
          if (typeof v === "string" && /^[0-9a-f]{64}$/i.test(v)) trustedKeys[k] = v;
        }
      }
    } catch {
      // Malformed optional config falls back to defaults.
    }
  }

  const envChannel = env.ZAICODE_UPDATE_CHANNEL?.trim();
  if (envChannel === "stable" || envChannel === "preview" || envChannel === "test") {
    channel = envChannel;
  }
  const envFeed = env.ZAICODE_UPDATE_FEED_URL?.trim();
  if (envFeed) {
    feeds = envFeed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const envTestKey = env.ZAICODE_UPDATE_TEST_PUBKEY?.trim();
  if (channel === "test" && envTestKey && /^[0-9a-f]{64}$/i.test(envTestKey)) {
    trustedKeys["test-2026"] = envTestKey;
  }
  return { feeds, channel, trustedKeys };
}

export function buildManagedSuiteComponentsList(
  installed: InstalledSuiteIdentity | null,
  available: SignedSuiteFeedManifest | null,
): ZaicodeManagedSuiteComponentInfo[] {
  return REQUIRED_SUITE_COMPONENTS.map((id) => ({
    id,
    title: COMPONENT_TITLES[id],
    installedVersion: installed?.components[id]?.version ?? (id === "zaicode" ? (installed?.version ?? "unknown") : "unknown"),
    availableVersion: available?.components[id]?.version ?? null,
    abi: installed?.components[id]?.abi ?? available?.components[id]?.abi ?? null,
    capabilities: installed?.components[id]?.capabilities ?? available?.components[id]?.capabilities ?? null,
  }));
}

export function hasVerifiedRollbackArchive(root: string): { available: boolean; version: string | null } {
  const prevZip = join(root, ".zaicode", "recovery", "previous-suite.zip");
  const prevSha = `${prevZip}.sha256`;
  if (!existsSync(prevZip) || !existsSync(prevSha)) return { available: false, version: null };
  let version: string | null = null;
  const outcomePath = join(root, "install", "update-outcome.json");
  if (existsSync(outcomePath)) {
    try {
      const outcome = JSON.parse(readFileSync(outcomePath, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (typeof outcome.previousVersion === "string" && outcome.previousVersion) version = outcome.previousVersion;
    } catch {
      // ignore
    }
  }
  return { available: true, version };
}

function classifyNetworkError(error: unknown): "offline" | "service-unavailable" {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "ECONNRESET", "ENETDOWN"].includes(code)) {
    return "offline";
  }
  return "service-unavailable";
}

function requestStream(
  rawUrl: string,
  channel: "stable" | "preview" | "test",
  headers: Record<string, string>,
  timeoutMs: number,
  requireZip: boolean,
  redirectsLeft = 8,
): Promise<{ res: http.IncomingMessage; finalUrl: string }> {
  return new Promise((resolve, reject) => {
    if (!isAllowedReleaseUrl(rawUrl, channel, requireZip)) {
      reject(new Error(`Untrusted release URL refused: ${rawUrl}`));
      return;
    }
    const parsed = new URL(rawUrl);
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.get(
      parsed,
      {
        headers: { "User-Agent": "ZAICODE-ManagedOTA/2", ...headers },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error("Too many redirects while contacting update service."));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          void requestStream(nextUrl, channel, headers, timeoutMs, requireZip, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        resolve({ res, finalUrl: rawUrl });
      },
    );
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("Update request timed out."), { code: "ETIMEDOUT" }));
    });
    req.on("error", reject);
  });
}

export async function fetchSignedSuiteFeed(config: ReleaseFeedConfig, timeoutMs = 15_000): Promise<FeedCheckOutcome> {
  let lastError = "No release feeds configured.";
  let lastPhase: "offline" | "service-unavailable" | "failed" = "service-unavailable";
  let lastUrl: string | null = null;

  for (const feedUrl of config.feeds) {
    lastUrl = feedUrl;
    if (!isAllowedReleaseUrl(feedUrl, config.channel, false)) {
      lastPhase = "failed";
      lastError = `Untrusted release feed URL: ${feedUrl}`;
      continue;
    }
    try {
      const { res } = await requestStream(feedUrl, config.channel, { Accept: "application/json" }, timeoutMs, false);
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.resume();
        lastPhase = "service-unavailable";
        lastError = `Update feed returned HTTP ${status} (${feedUrl}).`;
        continue;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 2 * 1024 * 1024) {
          res.destroy();
          throw new Error("Release feed manifest exceeded 2 MB safety cap.");
        }
        chunks.push(buf);
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const validation = validateSignedSuiteFeedManifest(parsed, config.channel, config.trustedKeys);
      if (!validation.ok) {
        // Cryptographic or schema failure fails closed immediately — do NOT mask bad signatures as offline.
        return { ok: false, phase: "failed", error: validation.error, feedUrl };
      }
      return { ok: true, manifest: validation.manifest, feedUrl };
    } catch (error) {
      if (error instanceof SyntaxError) {
        lastPhase = "service-unavailable";
        lastError = `Invalid JSON from update feed: ${error.message}`;
      } else if (error instanceof Error && error.message.startsWith("Untrusted")) {
        lastPhase = "failed";
        lastError = error.message;
      } else {
        lastPhase = classifyNetworkError(error);
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }
  return { ok: false, phase: lastPhase, error: lastError, feedUrl: lastUrl };
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Downloads a verified suite archive with HTTP Range resume support and mirror failover.
 * Verifies exact byte size and SHA-256 before moving `.part` into final `.zip`.
 */
export async function downloadVerifiedSuiteArchive(input: {
  root: string;
  manifest: SignedSuiteFeedManifest;
  channel: "stable" | "preview" | "test";
  onProgress?: (progress: ZaicodeManagedSuiteDownloadProgress) => void;
  timeoutMs?: number;
}): Promise<{ ok: true; zipPath: string; sha256: string; resumed: boolean } | { ok: false; phase: "offline" | "service-unavailable" | "failed"; error: string }> {
  const { root, manifest, channel, onProgress, timeoutMs = 120_000 } = input;
  const downloadsDir = join(root, ".zaicode", "updates", "downloads");
  mkdirSync(downloadsDir, { recursive: true });
  const safeId = manifest.releaseId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const finalPath = join(downloadsDir, `${safeId}.zip`);
  const partPath = `${finalPath}.part`;
  const expectedSha = manifest.suite.sha256.toLowerCase();
  const expectedSize = manifest.suite.size;

  // Already downloaded & verified? Reuse immediately!
  if (existsSync(finalPath)) {
    try {
      const info = statSync(finalPath);
      if (info.size === expectedSize && (await sha256File(finalPath)) === expectedSha) {
        onProgress?.({ downloadedBytes: expectedSize, totalBytes: expectedSize, percent: 100, resumed: true });
        return { ok: true, zipPath: finalPath, sha256: expectedSha, resumed: true };
      }
      unlinkSync(finalPath);
    } catch {
      // Redownload cleanly.
    }
  }

  const urls = [manifest.suite.url, ...(manifest.suite.mirrors ?? [])];
  let lastError = "Failed to download suite archive.";
  let lastPhase: "offline" | "service-unavailable" | "failed" = "service-unavailable";

  for (const url of urls) {
    let existingBytes = 0;
    if (existsSync(partPath)) {
      try {
        const st = statSync(partPath);
        if (st.size > 0 && st.size < expectedSize) existingBytes = st.size;
        else if (st.size >= expectedSize) unlinkSync(partPath);
      } catch {
        existingBytes = 0;
      }
    }
    const headers: Record<string, string> = existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {};
    try {
      const { res } = await requestStream(url, channel, headers, timeoutMs, true);
      const status = res.statusCode ?? 0;
      if (status === 416 && existingBytes > 0) {
        res.resume();
        if (existsSync(partPath)) unlinkSync(partPath);
        continue;
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        lastPhase = "service-unavailable";
        lastError = `Suite download returned HTTP ${status}.`;
        continue;
      }
      const resumed = status === 206 && existingBytes > 0;
      let downloadedBytes = resumed ? existingBytes : 0;
      const writer = createWriteStream(partPath, { flags: resumed ? "a" : "w" });
      await new Promise<void>((resolve, reject) => {
        res.on("data", (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          if (downloadedBytes > expectedSize) {
            res.destroy();
            writer.destroy();
            reject(new Error("Downloaded suite exceeded declared manifest byte size."));
            return;
          }
          onProgress?.({
            downloadedBytes,
            totalBytes: expectedSize,
            percent: Math.min(100, Math.round((downloadedBytes / expectedSize) * 100)),
            resumed,
          });
        });
        res.on("error", reject);
        writer.on("error", reject);
        writer.on("finish", resolve);
        res.pipe(writer);
      });

      const finalSize = statSync(partPath).size;
      if (finalSize !== expectedSize) {
        if (finalSize > expectedSize) rmSync(partPath, { force: true });
        lastPhase = "service-unavailable";
        lastError = `Interrupted download (${finalSize}/${expectedSize} bytes); partial file kept for resume.`;
        continue;
      }
      const actualSha = await sha256File(partPath);
      if (actualSha !== expectedSha) {
        rmSync(partPath, { force: true });
        return {
          ok: false,
          phase: "failed",
          error: `Corrupt suite artifact refused: SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`,
        };
      }
      renameSync(partPath, finalPath);
      return { ok: true, zipPath: finalPath, sha256: expectedSha, resumed };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Downloaded suite exceeded")) {
        rmSync(partPath, { force: true });
        return { ok: false, phase: "failed", error: error.message };
      }
      lastPhase = classifyNetworkError(error);
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, phase: lastPhase, error: lastError };
}

export interface PersistedManagedSuiteMarkers {
  pendingUpdate: { version: string; releaseId: string; generation: number; isRollback?: boolean } | null;
  activationPending: { targetVersion: string; targetReleaseId: string; targetGeneration: number; previousVersion?: string } | null;
  lastOutcome: { phase: ZaicodeManagedSuitePhase; version?: string; releaseId?: string; previousVersion?: string; reason?: string; error?: string; at?: string } | null;
}

function readJsonFileSafe(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function readManagedSuiteMarkers(root: string): PersistedManagedSuiteMarkers {
  const pendingRaw = readJsonFileSafe(join(root, "install", "pending-update.json"));
  const activationRaw = readJsonFileSafe(join(root, "install", "activation-pending.json"));
  const outcomeRaw = readJsonFileSafe(join(root, "install", "update-outcome.json"));
  return {
    pendingUpdate:
      pendingRaw && typeof pendingRaw.version === "string" && typeof pendingRaw.releaseId === "string"
        ? {
            version: pendingRaw.version,
            releaseId: pendingRaw.releaseId,
            generation: typeof pendingRaw.generation === "number" ? pendingRaw.generation : 1,
            isRollback: pendingRaw.isRollback === true,
          }
        : null,
    activationPending:
      activationRaw && typeof activationRaw.targetVersion === "string" && typeof activationRaw.targetReleaseId === "string"
        ? {
            targetVersion: activationRaw.targetVersion,
            targetReleaseId: activationRaw.targetReleaseId,
            targetGeneration: typeof activationRaw.targetGeneration === "number" ? activationRaw.targetGeneration : 1,
            previousVersion: typeof activationRaw.previousVersion === "string" ? activationRaw.previousVersion : undefined,
          }
        : null,
    lastOutcome:
      outcomeRaw && typeof outcomeRaw.phase === "string"
        ? {
            phase: outcomeRaw.phase as ZaicodeManagedSuitePhase,
            version: typeof outcomeRaw.version === "string" ? outcomeRaw.version : undefined,
            releaseId: typeof outcomeRaw.releaseId === "string" ? outcomeRaw.releaseId : undefined,
            previousVersion: typeof outcomeRaw.previousVersion === "string" ? outcomeRaw.previousVersion : undefined,
            reason: typeof outcomeRaw.reason === "string" ? outcomeRaw.reason : undefined,
            error: typeof outcomeRaw.error === "string" ? outcomeRaw.error : undefined,
            at: typeof outcomeRaw.at === "string" ? outcomeRaw.at : undefined,
          }
        : null,
  };
}

/**
 * Confirms a pending post-update activation once the managed desktop app boots cleanly.
 * Clears install/activation-pending.json and persists truthful phase="updated" outcome.
 */
export function confirmManagedActivationReady(root: string): boolean {
  const activationPath = join(root, "install", "activation-pending.json");
  const activation = readJsonFileSafe(activationPath);
  if (!activation) return false;
  const installed = readInstalledSuiteIdentity(root);
  if (!installed) return false;
  if (typeof activation.targetReleaseId === "string" && installed.releaseId && activation.targetReleaseId !== installed.releaseId) {
    return false;
  }
  const outcomePath = join(root, "install", "update-outcome.json");
  mkdirSync(dirname(outcomePath), { recursive: true });
  const isRollback = activation.isRollback === true;
  writeFileSync(
    outcomePath,
    JSON.stringify(
      {
        schema: 1,
        phase: isRollback ? "rollback-completed" : "updated",
        version: installed.version,
        releaseId: installed.releaseId,
        generation: installed.generation,
        previousVersion: typeof activation.previousVersion === "string" ? activation.previousVersion : undefined,
        previousReleaseId: typeof activation.previousReleaseId === "string" ? activation.previousReleaseId : undefined,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
  rmSync(activationPath, { force: true });
  return true;
}
