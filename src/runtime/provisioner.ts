#!/usr/bin/env node
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname, posix, relative, isAbsolute } from "node:path";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, cpSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, chmodSync, createWriteStream, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { platform, arch } from "node:process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import {
  assertChecksumDownloadPolicy,
  buildSafeChildEnv,
  resolvePinnedExpectedSha256,
  resolvePinnedReleaseTag
} from "../utils/sclangSecurity.js";

function getPlatform(): string {
  return platform;
}

function getArch(): string {
  return arch;
}

export interface RuntimeInfo {
  sclangPath: string;
  scsynthPath: string;
  supernovaPath?: string;
  scDir: string;
  version: string;
  isManaged: boolean;
  sha256?: string;
  checksumVerified?: boolean;
  integrityWarning?: string;
}

export interface ProvisionOptions {
  releaseTag?: string;
  expectedSha256?: string;
  requireChecksum?: boolean;
  allowedRepoPrefix?: string;
  expectedShaEnvVar?: string;
}

const RUNTIME_BASE = join(homedir(), ".supercollider-mcp", "runtime");
const GITHUB_RELEASES_BASE = "https://api.github.com/repos/supercollider/supercollider/releases";
const ALLOWED_GITHUB_ASSET_HOSTS = new Set([
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com"
]);
const MAX_REDIRECT_HOPS = 5;
const MAX_SYMLINK_CHAIN_DEPTH = 32;
export const MAX_ARCHIVE_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const MAX_CHECKSUM_ASSET_BYTES = 1024 * 1024;
export const MAX_GITHUB_API_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

export function getPlatformInfo(): { platform: string; ext: string; extractor: string } {
  const p = getPlatform();
  switch (p) {
    case "win32":
      return { platform: "windows", ext: ".zip", extractor: "powershell" };
    case "darwin":
      return { platform: "macos", ext: ".dmg", extractor: "hdiutil" };
    case "linux":
      return { platform: "linux", ext: ".tar.xz", extractor: "tar" };
    default:
      throw new Error(`Unsupported platform: ${p}`);
  }
}

export function getArchName(): string {
  const a = getArch();
  return a === "x64" ? "x86_64" : a === "arm64" ? "aarch64" : a;
}

export function validateGitHubAssetUrl(
  rawUrl: string,
  allowedRepoPrefix: string = "/supercollider/supercollider/"
): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS release asset URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "github.com") {
    if (!parsed.pathname.toLowerCase().startsWith(allowedRepoPrefix.toLowerCase())) {
      const repoDisplay = allowedRepoPrefix.replace(/^\/+|\/+$/g, "");
      throw new Error(`Refusing github.com URL outside ${repoDisplay} repository: ${parsed.pathname}`);
    }
    return parsed;
  }
  if (!ALLOWED_GITHUB_ASSET_HOSTS.has(host)) {
    throw new Error(`Refusing release asset URL from unexpected host: ${host}`);
  }
  return parsed;
}

export async function fetchGitHubAssetWithValidatedRedirects(
  url: string,
  timeoutMs: number,
  headers?: Record<string, string>,
  allowedRepoPrefix: string = "/supercollider/supercollider/"
): Promise<Response> {
  let currentUrl = validateGitHubAssetUrl(url, allowedRepoPrefix).toString();
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const response = await fetch(currentUrl, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response (${response.status}) missing Location header`);
      }
      currentUrl = validateGitHubAssetUrl(new URL(location, currentUrl).toString(), allowedRepoPrefix).toString();
      continue;
    }
    return response;
  }
  throw new Error(`Too many redirects while fetching ${url}`);
}

export function extractSafeArchiveName(
  assetUrl: string,
  plt: string,
  options?: {
    allowedRepoPrefix?: string;
    allowedExtensionsByPlatform?: Record<string, RegExp>;
  }
): string {
  const parsed = validateGitHubAssetUrl(assetUrl, options?.allowedRepoPrefix);
  const name = posix.basename(parsed.pathname);
  if (!name || name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`Unsafe archive filename in release URL: ${name}`);
  }
  const extPattern =
    options?.allowedExtensionsByPlatform?.[plt] ??
    (plt === "windows"
      ? /\.zip$/i
      : plt === "macos"
        ? /\.dmg$/i
        : plt === "linux"
          ? /\.tar\.(xz|gz)$/i
          : undefined);
  if (!extPattern || !extPattern.test(name)) {
    throw new Error(`Unexpected archive extension for ${plt}: ${name}`);
  }
  return name;
}

function isWithinDir(resolvedRoot: string, candidate: string): boolean {
  const rel = relative(resolvedRoot, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== "..";
}

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function resolveContainedSymlinkTarget(
  resolvedRoot: string,
  startDir: string,
  target: string,
  symlinkPath: string,
  depth: number = 0
): string {
  if (depth > MAX_SYMLINK_CHAIN_DEPTH) {
    throw new Error(`Refusing symlink chain exceeding depth limit (${MAX_SYMLINK_CHAIN_DEPTH}): ${symlinkPath}`);
  }
  if (!target || isAbsolute(target) || target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:/.test(target)) {
    throw new Error(`Refusing symlink escaping runtime directory: ${symlinkPath} -> ${target}`);
  }

  let current = resolve(startDir);
  if (!isWithinDir(resolvedRoot, current)) {
    throw new Error(`Refusing symlink escaping runtime directory: ${symlinkPath} -> ${target}`);
  }

  for (const seg of target.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (current === resolvedRoot) {
        throw new Error(`Refusing symlink escaping runtime directory: ${symlinkPath} -> ${target}`);
      }
      current = dirname(current);
      if (!isWithinDir(resolvedRoot, current)) {
        throw new Error(`Refusing symlink escaping runtime directory: ${symlinkPath} -> ${target}`);
      }
      continue;
    }

    current = join(current, seg);
    const st = lstatIfExists(current);
    if (st?.isSymbolicLink()) {
      const nestedTarget = readlinkSync(current);
      current = resolveContainedSymlinkTarget(resolvedRoot, dirname(current), nestedTarget, symlinkPath, depth + 1);
    }
  }

  return current;
}

export function assertNoEscapingSymlinks(rootDir: string, currentDir: string = rootDir, resolvedRoot: string = resolve(rootDir)): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(fullPath);
      resolveContainedSymlinkTarget(resolvedRoot, dirname(fullPath), target, fullPath, 0);
    } else if (entry.isDirectory()) {
      assertNoEscapingSymlinks(resolvedRoot, fullPath, resolvedRoot);
    }
  }
}

const TAG_OR_NAME_REGEX = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export async function fetchGitHubApiJson<T>(apiUrl: string, timeoutMs: number = 30_000): Promise<T> {
  let currentUrl = apiUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "api.github.com") {
      throw new Error(`Refusing unexpected GitHub API URL: ${currentUrl}`);
    }
    const response = await fetch(currentUrl, {
      headers: { "User-Agent": "supercollider-headless-mcp", "Accept": "application/vnd.github.v3+json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`GitHub API redirect (${response.status}) missing Location header`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!response.ok) throw new Error(`GitHub API error: ${response.status}`);
    const body = await readResponseBufferWithLimit(response, MAX_GITHUB_API_RESPONSE_BYTES, "GitHub API response");
    return JSON.parse(body.toString("utf-8")) as T;
  }
  throw new Error(`Too many redirects while fetching ${apiUrl}`);
}

async function fetchRelease(releaseTag?: string): Promise<{ tag_name: string; assets: Array<{ name: string; browser_download_url: string }> }> {
  const tag = resolvePinnedReleaseTag(releaseTag, "SUPERCOLLIDER_RELEASE_TAG", "provision_runtime");
  let apiUrl = `${GITHUB_RELEASES_BASE}/latest`;
  if (tag) {
    apiUrl = `${GITHUB_RELEASES_BASE}/tags/${encodeURIComponent(tag)}`;
  }
  return await fetchGitHubApiJson<{ tag_name: string; assets: Array<{ name: string; browser_download_url: string }> }>(apiUrl);
}

function findAssetUrl(assets: Array<{ name: string; browser_download_url: string }>, plt: string, archName: string): string | null {
  const patterns: Record<string, RegExp> = {
    windows: new RegExp(`SuperCollider-.*-win64.*\\.zip$`, "i"),
    macos: new RegExp(`SuperCollider-.*-${archName}.*\\.dmg$`, "i"),
    linux: new RegExp(`SuperCollider-.*-${archName}.*\\.tar\\.(xz|gz)$`, "i"),
  };
  const pattern = patterns[plt];
  if (!pattern) return null;
  const asset = assets.find(a => pattern.test(a.name));
  if (!asset?.browser_download_url) return null;
  validateGitHubAssetUrl(asset.browser_download_url);
  return asset.browser_download_url;
}

export async function readResponseBufferWithLimit(
  response: Response,
  maxBytes: number,
  label: string = "download"
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new Error(`Refusing ${label} exceeding size limit (${declaredBytes} > ${maxBytes} bytes).`);
    }
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Refusing ${label} exceeding size limit (${buf.length} > ${maxBytes} bytes).`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Refusing ${label} exceeding size limit (> ${maxBytes} bytes).`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks, totalBytes);
}

export async function downloadGitHubAssetBuffer(
  url: string,
  timeoutMs: number = 300_000,
  allowedRepoPrefix: string = "/supercollider/supercollider/",
  maxBytes: number = MAX_ARCHIVE_DOWNLOAD_BYTES
): Promise<Buffer> {
  const response = await fetchGitHubAssetWithValidatedRedirects(url, timeoutMs, undefined, allowedRepoPrefix);
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  return await readResponseBufferWithLimit(response, maxBytes, "archive download");
}

export function resolveArchiveChecksumPlan(
  assets: Array<{ name: string; browser_download_url: string }>,
  archiveName: string,
  options: ProvisionOptions = {},
  contextLabel: string = `verify_archive (${archiveName})`
): {
  configuredSha?: string;
  checksumAsset?: { name: string; browser_download_url: string };
  requireChecksum: boolean;
} {
  assertChecksumDownloadPolicy(options, contextLabel);

  const configuredSha = resolvePinnedExpectedSha256(options, contextLabel);
  if (configuredSha) {
    return { configuredSha, requireChecksum: true };
  }

  const lowerArchive = archiveName.toLowerCase();
  const checksumAsset = assets.find(a => {
    const lower = a.name.toLowerCase();
    return lower === `${lowerArchive}.sha256` || /^sha256sums(\.txt)?$/.test(lower);
  });

  const requireChecksumEnv = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"]?.trim().toLowerCase();
  const envEnforcesChecksum = requireChecksumEnv === "1" || requireChecksumEnv === "true";
  const envAllowsUnverified = requireChecksumEnv === "0" || requireChecksumEnv === "false";
  const requireChecksum = envEnforcesChecksum
    ? true
    : options.requireChecksum !== undefined
      ? options.requireChecksum
      : !envAllowsUnverified;

  if (!checksumAsset?.browser_download_url && requireChecksum) {
    throw new Error(
      `Checksum verification required, but no SHA-256 asset was found for ${archiveName} and no expectedSha256 was configured. Provide expectedSha256, install SuperCollider locally, or set SUPERCOLLIDER_REQUIRE_CHECKSUM=false to permit unverified HTTPS download.`
    );
  }

  return { checksumAsset, requireChecksum };
}

export function parseSha256FromText(
  text: string,
  archiveName: string,
  allowBareHash: boolean = true
): string | null {
  const lowerArchive = archiveName.toLowerCase();
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (!match) continue;
    const hex = match[1]!.toLowerCase();
    const fileRef = match[2]?.trim();
    if (!fileRef) {
      if (allowBareHash) {
        return hex;
      }
      continue;
    }
    if (posix.basename(fileRef.replace(/\\/g, "/")).toLowerCase() === lowerArchive) {
      return hex;
    }
  }
  return null;
}

export async function verifyArchiveIntegrity(
  assets: Array<{ name: string; browser_download_url: string }>,
  archiveName: string,
  archiveBuffer: Buffer,
  options: ProvisionOptions = {}
): Promise<{ sha256: string; checksumVerified: boolean; integrityWarning?: string }> {
  const plan = resolveArchiveChecksumPlan(assets, archiveName, options, `verify_archive (${archiveName})`);
  const actualHex = createHash("sha256").update(archiveBuffer).digest("hex").toLowerCase();

  if (plan.configuredSha) {
    if (actualHex !== plan.configuredSha) {
      throw new Error(`SHA-256 checksum mismatch for ${archiveName}: expected ${plan.configuredSha}, got ${actualHex}`);
    }
    return { sha256: actualHex, checksumVerified: true };
  }

  if (!plan.checksumAsset?.browser_download_url) {
    return {
      sha256: actualHex,
      checksumVerified: false,
      integrityWarning: `Upstream release did not publish a SHA-256 checksum asset for ${archiveName}; downloaded over HTTPS without independent digest verification.`
    };
  }

  const res = await fetchGitHubAssetWithValidatedRedirects(
    plan.checksumAsset.browser_download_url,
    15_000,
    undefined,
    options.allowedRepoPrefix
  );
  if (!res.ok) {
    throw new Error(`Failed to download SHA-256 checksum asset ${plan.checksumAsset.name}: HTTP ${res.status}`);
  }

  const checksumBytes = await readResponseBufferWithLimit(
    res,
    MAX_CHECKSUM_ASSET_BYTES,
    `checksum asset ${plan.checksumAsset.name}`
  );
  const text = checksumBytes.toString("utf-8");
  const allowBareHash = plan.checksumAsset.name.toLowerCase() === `${archiveName.toLowerCase()}.sha256`;
  const expectedHex = parseSha256FromText(text, archiveName, allowBareHash);
  if (!expectedHex) {
    throw new Error(`Checksum asset ${plan.checksumAsset.name} did not contain a valid SHA-256 entry for ${archiveName}`);
  }

  if (actualHex !== expectedHex) {
    throw new Error(`SHA-256 checksum mismatch for ${archiveName}: expected ${expectedHex}, got ${actualHex}`);
  }

  return { sha256: actualHex, checksumVerified: true };
}

export function validateTarEntries(listingOutput: string): void {
  const entries = listingOutput.split(/\r?\n/).map(e => e.trim()).filter(Boolean);
  for (const entry of entries) {
    if (/[\x00-\x1f\x7f]/.test(entry)) {
      throw new Error(`Refusing tar archive entry with control characters: ${entry}`);
    }
    if (entry.startsWith("/") || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`Refusing tar archive entry with absolute path: ${entry}`);
    }
    const segments = entry.split(/[\\/]/).filter(Boolean);
    if (segments.includes("..")) {
      throw new Error(`Refusing tar archive entry with path traversal: ${entry}`);
    }
  }
}

const TAR_VERBOSE_LEFT_REGEX =
  /^([-dl][rwxsStT-]{9}[+@.]?)\s+(\d+\/\d+)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)\s+(.+)$/;

function parseTarVerboseLeft(left: string): { sizeBytes: number; entryPath: string } {
  const match = TAR_VERBOSE_LEFT_REGEX.exec(left.trim());
  if (!match) {
    throw new Error(`Refusing malformed or unsupported tar entry: ${left}`);
  }
  const sizeBytes = Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new Error(`Invalid tar entry size in verbose listing: ${left}`);
  }
  return { sizeBytes, entryPath: match[6]!.trim() };
}

function assertNoSymlinkAncestor(entryPath: string, symlinkEntries: Map<string, string>): void {
  const normalized = posix.normalize(entryPath.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") return;
  const segments = normalized.split("/").filter(Boolean);
  let prefix = "";
  for (let i = 0; i < segments.length - 1; i++) {
    prefix = prefix ? `${prefix}/${segments[i]}` : segments[i]!;
    if (symlinkEntries.has(prefix)) {
      throw new Error(`Refusing tar archive entry traversing symlink '${prefix}': ${entryPath}`);
    }
  }
}

function resolveTarTargetWithSymlinkMap(
  entryPath: string,
  startDir: string,
  target: string,
  symlinkMap: Map<string, string>,
  depth: number = 0
): string {
  if (depth > MAX_SYMLINK_CHAIN_DEPTH) {
    throw new Error(`Refusing tar archive symlink chain exceeding depth limit: ${entryPath} -> ${target}`);
  }
  const normalizedTarget = target.replace(/\\/g, "/");
  if (!normalizedTarget || normalizedTarget.startsWith("/") || /^[A-Za-z]:/.test(normalizedTarget)) {
    throw new Error(`Refusing tar archive symlink with absolute target: ${entryPath} -> ${target}`);
  }

  let parts = startDir && startDir !== "." ? startDir.split("/").filter(Boolean) : [];
  for (const seg of normalizedTarget.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) {
        throw new Error(`Refusing tar archive symlink escaping archive root: ${entryPath} -> ${target}`);
      }
      parts.pop();
      continue;
    }
    parts.push(seg);
    const prefix = parts.join("/");
    const nestedTarget = symlinkMap.get(prefix);
    if (nestedTarget !== undefined) {
      const resolvedPrefix = resolveTarTargetWithSymlinkMap(
        entryPath,
        posix.dirname(prefix),
        nestedTarget,
        symlinkMap,
        depth + 1
      );
      parts = resolvedPrefix && resolvedPrefix !== "." ? resolvedPrefix.split("/").filter(Boolean) : [];
    }
  }
  return parts.join("/");
}

export function validateTarVerboseEntries(
  verboseOutput: string,
  maxUncompressedBytes: number = MAX_ZIP_UNCOMPRESSED_BYTES
): number {
  const lines = verboseOutput.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const symlinkEntries = new Map<string, string>();
  const allEntryPaths: string[] = [];
  let totalBytes = 0;

  for (const line of lines) {
    if (line.startsWith("h")) {
      throw new Error(`Refusing tar archive entry with hardlink: ${line}`);
    }
    if (line.startsWith("l")) {
      const firstArrow = line.indexOf(" -> ");
      const lastArrow = line.lastIndexOf(" -> ");
      if (firstArrow === -1 || firstArrow !== lastArrow) {
        throw new Error(`Refusing malformed or ambiguous tar symlink entry: ${line}`);
      }
      const left = line.slice(0, firstArrow).trim();
      const target = line.slice(firstArrow + 4).trim();
      const { sizeBytes, entryPath } = parseTarVerboseLeft(left);
      totalBytes += sizeBytes;
      if (totalBytes > maxUncompressedBytes) {
        throw new Error(`Refusing tar archive exceeding uncompressed size limit (> ${maxUncompressedBytes} bytes).`);
      }
      if (!entryPath || !target || target.startsWith("/") || target.startsWith("\\") || /^[A-Za-z]:/.test(target)) {
        throw new Error(`Refusing tar archive symlink with absolute target: ${entryPath} -> ${target}`);
      }
      const normalizedEntry = posix.normalize(entryPath.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, "");
      const joined = posix.normalize(posix.join(posix.dirname(normalizedEntry), target.replace(/\\/g, "/")));
      if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) {
        throw new Error(`Refusing tar archive symlink escaping archive root: ${entryPath} -> ${target}`);
      }
      symlinkEntries.set(normalizedEntry, target);
      allEntryPaths.push(normalizedEntry);
    } else {
      const { sizeBytes, entryPath } = parseTarVerboseLeft(line);
      totalBytes += sizeBytes;
      if (totalBytes > maxUncompressedBytes) {
        throw new Error(`Refusing tar archive exceeding uncompressed size limit (> ${maxUncompressedBytes} bytes).`);
      }
      allEntryPaths.push(entryPath);
    }
  }

  for (const entryPath of allEntryPaths) {
    assertNoSymlinkAncestor(entryPath, symlinkEntries);
  }
  for (const [entryPath, target] of symlinkEntries) {
    resolveTarTargetWithSymlinkMap(entryPath, posix.dirname(entryPath), target, symlinkEntries, 0);
  }
  return totalBytes;
}

async function extractArchiveDirect(
  archivePath: string,
  destDir: string,
  plt: string,
  maxUncompressedBytes: number = MAX_ZIP_UNCOMPRESSED_BYTES
): Promise<void> {
  switch (plt) {
    case "macos": {
      const mountPoint = mkdtempSync(join(tmpdir(), "supercollider-dmg-"));
      try {
        execFileSync("hdiutil", ["attach", archivePath, "-mountpoint", mountPoint, "-nobrowse", "-quiet"], { stdio: "ignore" });
        try {
          const appPath = join(mountPoint, "SuperCollider.app");
          const appStat = lstatIfExists(appPath);
          if (appStat?.isDirectory()) {
            assertDirectorySizeWithinLimit(appPath, maxUncompressedBytes);
            cpSync(appPath, join(destDir, "SuperCollider.app"), { recursive: true, verbatimSymlinks: true });
          } else {
            assertDirectorySizeWithinLimit(mountPoint, maxUncompressedBytes);
            const items = readdirSync(mountPoint);
            for (const item of items) {
              cpSync(join(mountPoint, item), join(destDir, item), { recursive: true, verbatimSymlinks: true });
            }
          }
        } finally {
          try {
            execFileSync("hdiutil", ["detach", mountPoint, "-quiet"], { stdio: "ignore" });
          } catch {
            // ignore detach failure if already unmounted
          }
        }
      } finally {
        rmSync(mountPoint, { recursive: true, force: true });
      }
      break;
    }
    case "linux": {
      const listing = execFileSync("tar", ["-tf", archivePath, "--quoting-style=literal"], { encoding: "utf-8" });
      validateTarEntries(listing);
      const verboseListing = execFileSync(
        "tar",
        ["-tvf", archivePath, "--numeric-owner", "--quoting-style=literal"],
        { encoding: "utf-8" }
      );
      validateTarVerboseEntries(verboseListing, maxUncompressedBytes);
      execFileSync("tar", ["-xf", archivePath, "-C", destDir, "--no-same-owner"], { stdio: "ignore" });
      break;
    }
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1) >>> 0;
    }
    table[i] = c;
  }
  return table;
})();

function crc32Update(buf: Uint8Array, previousCrc: number = 0): number {
  let crc = (previousCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    crc = (CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ValidatedZipEntry {
  entryName: string;
  hostOs: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttrs: number;
  dataStart: number;
}

function parseValidatedZipEntries(
  zipBuffer: Buffer,
  maxUncompressedBytes: number = MAX_ZIP_UNCOMPRESSED_BYTES
): ValidatedZipEntry[] {
  if (zipBuffer.length < 22) {
    throw new Error("Refusing invalid or truncated zip archive.");
  }

  const minOffset = Math.max(0, zipBuffer.length - (65535 + 22));
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error("Refusing zip archive without a valid End of Central Directory header.");
  }

  const diskEntries = zipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || diskEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Refusing unsupported Zip64 archive during pre-extraction validation.");
  }

  if (diskEntries !== totalEntries) {
    throw new Error("Refusing malformed zip archive with mismatched Central Directory entry counts.");
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Refusing malformed zip archive with out-of-bounds Central Directory.");
  }

  const entries: ValidatedZipEntry[] = [];
  let totalUncompressedBytes = 0;
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new Error("Refusing truncated zip Central Directory entry.");
    }
    const sig = zipBuffer.readUInt32LE(pos);
    if (sig !== 0x02014b50) {
      throw new Error("Refusing malformed zip Central Directory signature.");
    }

    const hostOs = zipBuffer.readUInt8(pos + 5);
    const flags = zipBuffer.readUInt16LE(pos + 8);
    const compressionMethod = zipBuffer.readUInt16LE(pos + 10);
    const crc32 = zipBuffer.readUInt32LE(pos + 16);
    const compressedSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(pos + 24);
    const fileNameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const externalAttrs = zipBuffer.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(pos + 42);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error("Refusing unsupported Zip64 Central Directory entry during pre-extraction validation.");
    }

    if ((flags & 0x0001) !== 0) {
      throw new Error("Refusing unsupported encrypted zip archive entry.");
    }

    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new Error(`Refusing unsupported zip compression method (${compressionMethod}).`);
    }

    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > maxUncompressedBytes) {
      throw new Error(`Refusing zip archive exceeding uncompressed size limit (${maxUncompressedBytes} bytes).`);
    }

    const nameStart = pos + 46;
    const extraStart = nameStart + fileNameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdOffset + cdSize) {
      throw new Error("Refusing zip Central Directory entry extending past directory bounds.");
    }

    let extraPos = extraStart;
    while (extraPos + 4 <= extraStart + extraLen) {
      const headerId = zipBuffer.readUInt16LE(extraPos);
      const dataSize = zipBuffer.readUInt16LE(extraPos + 2);
      if (headerId === 0x0001) {
        throw new Error("Refusing unsupported Zip64 extra field during pre-extraction validation.");
      }
      extraPos += 4 + dataSize;
    }

    const entryName = zipBuffer.subarray(nameStart, nameStart + fileNameLen).toString("utf-8");
    if (!entryName) {
      throw new Error("Refusing zip archive entry with empty filename.");
    }
    if (entryName.includes("\0")) {
      throw new Error("Refusing zip archive entry containing null byte.");
    }
    if (entryName.startsWith("/") || entryName.startsWith("\\") || /^[A-Za-z]:/.test(entryName)) {
      throw new Error(`Refusing zip archive entry with absolute path: ${entryName}`);
    }
    if (entryName.includes(":")) {
      throw new Error(`Refusing zip archive entry containing disallowed colon: ${entryName}`);
    }
    if (entryName.split(/[\\/]/).includes("..")) {
      throw new Error(`Refusing zip archive entry with path traversal: ${entryName}`);
    }
    if (((externalAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`Refusing zip archive symlink entry: ${entryName}`);
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Refusing zip archive with out-of-bounds Local File Header offset for entry: ${entryName}`);
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Refusing malformed zip Local File Header signature for entry: ${entryName}`);
    }
    const lfhFlags = zipBuffer.readUInt16LE(localHeaderOffset + 6);
    if ((lfhFlags & 0x0001) !== 0) {
      throw new Error(`Refusing encrypted zip Local File Header entry: ${entryName}`);
    }
    const lfhMethod = zipBuffer.readUInt16LE(localHeaderOffset + 8);
    if (lfhMethod !== compressionMethod) {
      throw new Error(`Refusing zip archive with mismatched compression method for entry: ${entryName}`);
    }
    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (localHeaderOffset + 30 + lfhNameLen > cdOffset || dataStart > cdOffset) {
      throw new Error(`Refusing truncated zip Local File Header for entry: ${entryName}`);
    }
    if (dataStart + compressedSize > cdOffset) {
      throw new Error(`Refusing zip archive with out-of-bounds compressed payload for entry: ${entryName}`);
    }
    const lfhName = zipBuffer
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfhNameLen)
      .toString("utf-8");
    if (lfhName !== entryName) {
      throw new Error(`Refusing zip archive with Local File Header mismatch: '${lfhName}' vs '${entryName}'.`);
    }

    entries.push({
      entryName,
      hostOs,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      externalAttrs,
      dataStart
    });

    pos = nextPos;
  }

  if (pos !== cdOffset + cdSize) {
    throw new Error("Refusing malformed zip archive with trailing Central Directory bytes.");
  }

  return entries;
}

export function validateZipEntries(zipBuffer: Buffer): void {
  parseValidatedZipEntries(zipBuffer, MAX_ZIP_UNCOMPRESSED_BYTES);
}

function assertNoSymlinkInRelativePath(resolvedDest: string, relUnixPath: string): void {
  const segments = relUnixPath.split("/").filter(Boolean);
  let current = resolvedDest;
  for (const seg of segments) {
    current = join(current, seg);
    const st = lstatIfExists(current);
    if (st?.isSymbolicLink()) {
      throw new Error(`Refusing zip extraction across existing symlink: ${relUnixPath}`);
    }
  }
}

export async function extractZipArchive(
  archivePath: string,
  destDir: string,
  maxUncompressedBytes: number = MAX_ZIP_UNCOMPRESSED_BYTES
): Promise<void> {
  const zipBuffer = readFileSync(archivePath);
  const entries = parseValidatedZipEntries(zipBuffer, maxUncompressedBytes);
  const resolvedDest = resolve(destDir);
  let totalDecompressedBytes = 0;

  for (const entry of entries) {
    const normalizedRel = entry.entryName.replace(/\\/g, "/");
    const isDirectory = normalizedRel.endsWith("/");
    const cleanRel = normalizedRel.replace(/\/+$/, "");

    if (!cleanRel || cleanRel === ".") {
      if (isDirectory) continue;
      throw new Error(`Refusing invalid zip entry path: ${entry.entryName}`);
    }

    const targetPath = resolve(resolvedDest, cleanRel);
    if (!isWithinDir(resolvedDest, targetPath) || targetPath === resolvedDest) {
      throw new Error(`Refusing zip entry escaping destination directory: ${entry.entryName}`);
    }

    if (isDirectory) {
      if (entry.compressedSize !== 0 || entry.uncompressedSize !== 0) {
        throw new Error(`Refusing directory zip entry with non-zero payload: ${entry.entryName}`);
      }
      assertNoSymlinkInRelativePath(resolvedDest, cleanRel);
      mkdirSync(targetPath, { recursive: true });
      continue;
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    assertNoSymlinkInRelativePath(resolvedDest, cleanRel);

    const compressedSlice = zipBuffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);

    if (entry.compressionMethod === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw new Error(`Refusing zip entry with mismatched stored size: ${entry.entryName}`);
      }
      totalDecompressedBytes += compressedSlice.length;
      if (totalDecompressedBytes > maxUncompressedBytes) {
        throw new Error(`Refusing extracted zip exceeding uncompressed size limit (> ${maxUncompressedBytes} bytes).`);
      }
      if (crc32Update(compressedSlice) !== entry.crc32) {
        throw new Error(`Refusing zip entry with CRC-32 mismatch: ${entry.entryName}`);
      }
      writeFileSync(targetPath, compressedSlice);
    } else {
      let entryActualBytes = 0;
      let runningCrc = 0;

      const chunkedInput = Readable.from(
        (async function* () {
          const chunkSize = 64 * 1024;
          for (let offset = 0; offset < compressedSlice.length; offset += chunkSize) {
            yield compressedSlice.subarray(offset, Math.min(offset + chunkSize, compressedSlice.length));
          }
        })()
      );

      const byteLimiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          entryActualBytes += chunk.length;
          totalDecompressedBytes += chunk.length;
          if (totalDecompressedBytes > maxUncompressedBytes) {
            callback(
              new Error(`Refusing extracted zip exceeding uncompressed size limit (> ${maxUncompressedBytes} bytes).`)
            );
            return;
          }
          runningCrc = crc32Update(chunk, runningCrc);
          callback(null, chunk);
        }
      });

      await pipeline(chunkedInput, createInflateRaw(), byteLimiter, createWriteStream(targetPath, { flags: "w" }));

      if (entryActualBytes !== entry.uncompressedSize) {
        throw new Error(
          `Refusing zip entry with decompressed size mismatch for ${entry.entryName}: expected ${entry.uncompressedSize}, got ${entryActualBytes}.`
        );
      }
      if (runningCrc !== entry.crc32) {
        throw new Error(`Refusing zip entry with CRC-32 mismatch: ${entry.entryName}`);
      }
    }

    if (process.platform !== "win32" && (entry.hostOs === 3 || entry.hostOs === 19)) {
      const unixMode = (entry.externalAttrs >>> 16) & 0o777;
      if ((unixMode & 0o111) !== 0) {
        chmodSync(targetPath, (unixMode & 0o755) | 0o600);
      }
    }
  }
}

export function assertDirectorySizeWithinLimit(
  rootDir: string,
  maxBytes: number = MAX_ZIP_UNCOMPRESSED_BYTES
): number {
  let totalBytes = 0;
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        totalBytes += lstatSync(fullPath).size;
        if (totalBytes > maxBytes) {
          throw new Error(`Refusing extracted archive exceeding uncompressed size limit (> ${maxBytes} bytes).`);
        }
      }
    }
  }
  walk(rootDir);
  return totalBytes;
}

export async function extractArchive(archivePath: string, destDir: string, plt: string): Promise<void> {
  const stagingDir = mkdtempSync(join(dirname(destDir), ".sc-extract-"));
  try {
    if (/\.zip$/i.test(archivePath)) {
      await extractZipArchive(archivePath, stagingDir, MAX_ZIP_UNCOMPRESSED_BYTES);
    } else {
      await extractArchiveDirect(archivePath, stagingDir, plt, MAX_ZIP_UNCOMPRESSED_BYTES);
    }
    assertNoEscapingSymlinks(stagingDir);
    assertDirectorySizeWithinLimit(stagingDir, MAX_ZIP_UNCOMPRESSED_BYTES);
    for (const entry of readdirSync(stagingDir)) {
      const src = join(stagingDir, entry);
      const dst = join(destDir, entry);
      if (existsSync(dst)) {
        rmSync(dst, { recursive: true, force: true });
      }
      renameSync(src, dst);
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function matchPattern(name: string, pattern: string): boolean {
  const regex = pattern.replace(/\./g, "\\.").replace(/\*/g, ".*");
  return new RegExp(`^${regex}$`).test(name);
}

function pruneBloat(scDir: string): void {
  const toRemove = [
    "scide*", "translations", "qt-*", "qml*",
    "designer", "linguist", "assistant",
    "SuperCollider.app/Contents/Resources/translations",
    "SuperCollider.app/Contents/Resources/sclang.app/Contents/Resources/translations"
  ];
  // NOTE: HelpSource/ is PRESERVED for SCDoc documentation lookups (.schelp files)
  for (const pattern of toRemove) {
    try {
      if (pattern.includes("/")) {
        const fullPath = join(scDir, ...pattern.split("/"));
        if (existsSync(fullPath)) rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      const items = readdirSync(scDir);
      for (const item of items) {
        if (matchPattern(item, pattern)) {
          const fullPath = join(scDir, item);
          if (existsSync(fullPath)) rmSync(fullPath, { recursive: true, force: true });
        }
      }
    } catch {
      // ignore
    }
  }
}

function findSCLangAndSCSynth(scDir: string): { sclang: string; scsynth: string; supernova?: string; resolvedDir: string } | null {
  const plt = process.platform;
  const candidateDirs: string[] = [];

  if (plt === "win32") {
    candidateDirs.push(scDir, join(scDir, "bin"));
    // Also check one level deep if archive extracted into SuperCollider-* subfolder
    try {
      for (const entry of readdirSync(scDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^SuperCollider/i.test(entry.name)) {
          candidateDirs.push(join(scDir, entry.name), join(scDir, entry.name, "bin"));
        }
      }
    } catch {
      // ignore
    }
    for (const dir of candidateDirs) {
      const sclangPath = join(dir, "sclang.exe");
      const scsynthPath = join(dir, "scsynth.exe");
      const supernovaPath = join(dir, "supernova.exe");
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return {
          sclang: sclangPath,
          scsynth: scsynthPath,
          supernova: existsSync(supernovaPath) ? supernovaPath : undefined,
          resolvedDir: dir === join(scDir, "bin") ? scDir : dir
        };
      }
    }
  } else if (plt === "darwin") {
    candidateDirs.push(
      join(scDir, "SuperCollider.app", "Contents", "MacOS"),
      join(scDir, "Contents", "MacOS"),
      scDir
    );
    for (const dir of candidateDirs) {
      const sclangPath = join(dir, "sclang");
      const scsynthPath = join(dir, "scsynth");
      const supernovaPath = join(dir, "supernova");
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return {
          sclang: sclangPath,
          scsynth: scsynthPath,
          supernova: existsSync(supernovaPath) ? supernovaPath : undefined,
          resolvedDir: scDir
        };
      }
    }
  } else {
    candidateDirs.push(join(scDir, "bin"), scDir);
    for (const dir of candidateDirs) {
      const sclangPath = join(dir, "sclang");
      const scsynthPath = join(dir, "scsynth");
      const supernovaPath = join(dir, "supernova");
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return {
          sclang: sclangPath,
          scsynth: scsynthPath,
          supernova: existsSync(supernovaPath) ? supernovaPath : undefined,
          resolvedDir: dir === join(scDir, "bin") ? scDir : dir
        };
      }
    }
  }

  return null;
}

function getVersion(sclangPath: string): string {
  try {
    const output = execFileSync(sclangPath, ["-v"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env: buildSafeChildEnv()
    });
    return output.trim();
  } catch {
    return "unknown";
  }
}

function resolveEnvRuntime(envPath: string): RuntimeInfo | null {
  if (!existsSync(envPath)) return null;
  const stat = statSync(envPath);
  const candidates = stat.isDirectory()
    ? [envPath]
    : [dirname(envPath), dirname(dirname(envPath))];

  for (const dir of candidates) {
    const found = findSCLangAndSCSynth(dir);
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
        supernovaPath: found.supernova,
        scDir: found.resolvedDir,
        version: getVersion(found.sclang),
        isManaged: false
      };
    }
  }
  return null;
}

function checkSystemInstallations(): RuntimeInfo | null {
  const plt = process.platform;
  const candidateDirs: string[] = [];

  if (plt === "win32") {
    const roots = [
      process.env["ProgramFiles"] || "C:\\Program Files",
      process.env["ProgramFiles(x86)"],
      process.env["LOCALAPPDATA"]
    ].filter((r): r is string => Boolean(r));

    for (const root of roots) {
      if (!existsSync(root)) continue;
      candidateDirs.push(join(root, "SuperCollider"));
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && /^SuperCollider/i.test(entry.name)) {
            candidateDirs.push(join(root, entry.name));
          }
        }
      } catch {
        // ignore
      }
    }
  } else if (plt === "darwin") {
    candidateDirs.push("/Applications");
    try {
      for (const entry of readdirSync("/Applications", { withFileTypes: true })) {
        if (entry.isDirectory() && /^SuperCollider.*\.app$/i.test(entry.name)) {
          candidateDirs.push(join("/Applications", entry.name));
        }
      }
    } catch {
      // ignore
    }
  } else {
    candidateDirs.push("/usr", "/usr/local", "/opt/supercollider");
  }

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    const found = findSCLangAndSCSynth(dir);
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
        supernovaPath: found.supernova,
        scDir: found.resolvedDir,
        version: getVersion(found.sclang),
        isManaged: false
      };
    }
  }

  return null;
}

export async function provisionRuntime(force = false, options: ProvisionOptions = {}): Promise<RuntimeInfo> {
  const { platform: plt } = getPlatformInfo();
  const archName = getArchName();
  const runtimeDir = join(RUNTIME_BASE, `supercollider-${plt}-${archName}`);

  if (!force && existsSync(runtimeDir)) {
    const found = findSCLangAndSCSynth(runtimeDir);
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
        supernovaPath: found.supernova,
        scDir: found.resolvedDir,
        version: getVersion(found.sclang),
        isManaged: true
      };
    }
  }

  const envPath = process.env["SUPERCOLLIDER_PATH"];
  if (envPath && !force) {
    const envRuntime = resolveEnvRuntime(envPath);
    if (envRuntime) return envRuntime;
  }

  const system = checkSystemInstallations();
  if (system && !force) return system;

  assertChecksumDownloadPolicy(options, "provision_runtime");
  resolvePinnedReleaseTag(options.releaseTag, "SUPERCOLLIDER_RELEASE_TAG", "provision_runtime");

  mkdirSync(RUNTIME_BASE, { recursive: true });
  const stageDir = mkdtempSync(join(RUNTIME_BASE, ".sc-stage-"));

  let integrity: { sha256: string; checksumVerified: boolean; integrityWarning?: string };
  let found: { sclang: string; scsynth: string; supernova?: string; resolvedDir: string } | null = null;

  try {
    const release = await fetchRelease(options.releaseTag);
    const assetUrl = findAssetUrl(release.assets, plt, archName);
    if (!assetUrl) throw new Error(`No suitable release asset found for ${plt}/${archName}`);

    const archiveName = extractSafeArchiveName(assetUrl, plt);
    const archivePath = join(stageDir, archiveName);

    resolveArchiveChecksumPlan(release.assets, archiveName, options, `provision_runtime (${archiveName})`);
    const archiveBuffer = await downloadGitHubAssetBuffer(assetUrl);
    integrity = await verifyArchiveIntegrity(release.assets, archiveName, archiveBuffer, options);
    if (integrity.integrityWarning) {
      console.error(`[supercollider-headless-mcp] WARNING: ${integrity.integrityWarning}`);
    }
    const fsPromises = await import("node:fs/promises");
    await fsPromises.writeFile(archivePath, archiveBuffer);
    await extractArchive(archivePath, stageDir, plt);
    rmSync(archivePath, { force: true });
    assertNoEscapingSymlinks(stageDir);

    const stageFound = findSCLangAndSCSynth(stageDir);
    if (!stageFound) throw new Error("Failed to locate sclang/scsynth after extraction");

    pruneBloat(stageFound.resolvedDir);
    if (stageFound.resolvedDir !== stageDir) {
      pruneBloat(stageDir);
    }

    if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true });
    renameSync(stageDir, runtimeDir);

    found = findSCLangAndSCSynth(runtimeDir);
    if (!found) throw new Error("Failed to locate sclang/scsynth after runtime staging");
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  return {
    sclangPath: found.sclang,
    scsynthPath: found.scsynth,
    supernovaPath: found.supernova,
    scDir: found.resolvedDir,
    version: getVersion(found.sclang),
    isManaged: true,
    sha256: integrity.sha256,
    checksumVerified: integrity.checksumVerified,
    integrityWarning: integrity.integrityWarning
  };
}

export function getRuntimeDir(): string {
  return RUNTIME_BASE;
}

function findHelpSourceInDir(baseDir: string): string | null {
  const candidates = [
    join(baseDir, "HelpSource"),
    join(baseDir, "SuperCollider.app", "Contents", "Resources", "HelpSource"),
    join(baseDir, "Contents", "Resources", "HelpSource"),
    join(baseDir, "share", "SuperCollider", "HelpSource"),
    join(dirname(baseDir), "share", "SuperCollider", "HelpSource")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function getHelpSourceDir(preferredScDir?: string): string {
  const { platform: plt } = getPlatformInfo();
  const archName = getArchName();
  const managedRuntimeDir = join(RUNTIME_BASE, `supercollider-${plt}-${archName}`);

  // 1. Check explicitly provided runtime directory first
  if (preferredScDir) {
    const found = findHelpSourceInDir(preferredScDir);
    if (found) return found;
  }

  // 2. Check managed runtime directory
  if (existsSync(managedRuntimeDir)) {
    const managedFound = findHelpSourceInDir(managedRuntimeDir);
    if (managedFound) return managedFound;
  }

  // 3. Check SUPERCOLLIDER_PATH environment override
  const envPath = process.env["SUPERCOLLIDER_PATH"];
  if (envPath) {
    const envRuntime = resolveEnvRuntime(envPath);
    if (envRuntime) {
      const envFound = findHelpSourceInDir(envRuntime.scDir);
      if (envFound) return envFound;
    }
  }

  // 4. Check pre-existing system SuperCollider installations
  const system = checkSystemInstallations();
  if (system) {
    const sysFound = findHelpSourceInDir(system.scDir);
    if (sysFound) return sysFound;
  }

  // 5. Fallback to standard Linux/macOS/managed locations
  if (plt === "macos") {
    return join(managedRuntimeDir, "SuperCollider.app", "Contents", "Resources", "HelpSource");
  }
  return join(managedRuntimeDir, "HelpSource");
}
