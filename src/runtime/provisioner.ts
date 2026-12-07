#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve, dirname, posix, relative, isAbsolute } from "node:path";
import { existsSync, mkdirSync, rmSync, cpSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { platform, arch } from "node:process";

function getPlatform(): string {
  return platform;
}

function getArch(): string {
  return arch;
}

export interface RuntimeInfo {
  sclangPath: string;
  scsynthPath: string;
  scDir: string;
  version: string;
  isManaged: boolean;
}

const RUNTIME_BASE = join(homedir(), ".supercollider-mcp", "runtime");
const GITHUB_API = "https://api.github.com/repos/supercollider/supercollider/releases/latest";

function getPlatformInfo(): { platform: string; ext: string; extractor: string } {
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

function getArchName(): string {
  const a = getArch();
  return a === "x64" ? "x86_64" : a === "arm64" ? "aarch64" : a;
}

function validateGitHubAssetUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS release asset URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isAllowed =
    host === "github.com" ||
    host.endsWith(".github.com") ||
    host.endsWith(".githubusercontent.com");
  if (!isAllowed) {
    throw new Error(`Refusing release asset URL from unexpected host: ${host}`);
  }
  return parsed;
}

function extractSafeArchiveName(assetUrl: string, plt: string): string {
  const parsed = validateGitHubAssetUrl(assetUrl);
  const name = posix.basename(parsed.pathname);
  if (!name || name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`Unsafe archive filename in release URL: ${name}`);
  }
  const validExt =
    (plt === "windows" && /\.zip$/i.test(name)) ||
    (plt === "macos" && /\.dmg$/i.test(name)) ||
    (plt === "linux" && /\.tar\.(xz|gz)$/i.test(name));
  if (!validExt) {
    throw new Error(`Unexpected archive extension for ${plt}: ${name}`);
  }
  return name;
}

function assertNoEscapingSymlinks(rootDir: string, currentDir: string = rootDir): void {
  const resolvedRoot = resolve(rootDir);
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(fullPath);
      const resolvedTarget = resolve(dirname(fullPath), target);
      const rel = relative(resolvedRoot, resolvedTarget);
      if (rel === ".." || rel.startsWith("..") && rel.split(/[\\/]/)[0] === ".." || isAbsolute(rel)) {
        throw new Error(`Refusing symlink escaping runtime directory: ${fullPath} -> ${target}`);
      }
    } else if (entry.isDirectory()) {
      assertNoEscapingSymlinks(resolvedRoot, fullPath);
    }
  }
}

async function fetchLatestRelease(): Promise<{ tag_name: string; assets: Array<{ name: string; browser_download_url: string }> }> {
  const response = await fetch(GITHUB_API, {
    headers: { "User-Agent": "supercollider-headless-mcp", "Accept": "application/vnd.github.v3+json" },
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`GitHub API error: ${response.status}`);
  const data = await response.json() as { tag_name: string; assets: Array<{ name: string; browser_download_url: string }> };
  return data;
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

async function downloadFile(url: string, dest: string): Promise<Buffer> {
  validateGitHubAssetUrl(url);
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(300_000)
  });
  if (!response.ok) throw new Error(`Download failed: ${response.status}`);
  if (response.url) {
    validateGitHubAssetUrl(response.url);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const fs = await import("node:fs/promises");
  await fs.writeFile(dest, buffer);
  return buffer;
}

async function verifyOptionalSha256(
  assets: Array<{ name: string; browser_download_url: string }>,
  archiveName: string,
  archiveBuffer: Buffer
): Promise<void> {
  const lowerArchive = archiveName.toLowerCase();
  const checksumAsset = assets.find(a => {
    const lower = a.name.toLowerCase();
    return lower === `${lowerArchive}.sha256` || /^sha256sums(\.txt)?$/.test(lower);
  });
  if (!checksumAsset?.browser_download_url) return;

  validateGitHubAssetUrl(checksumAsset.browser_download_url);
  const res = await fetch(checksumAsset.browser_download_url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) return;
  if (res.url) {
    validateGitHubAssetUrl(res.url);
  }

  const text = await res.text();
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let expectedHex: string | null = null;
  for (const line of lines) {
    const match = line.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (!match) continue;
    const hex = match[1]!.toLowerCase();
    const fileRef = match[2]?.trim();
    if (!fileRef || posix.basename(fileRef).toLowerCase() === lowerArchive) {
      expectedHex = hex;
      break;
    }
  }
  if (!expectedHex) return;

  const actualHex = createHash("sha256").update(archiveBuffer).digest("hex").toLowerCase();
  if (actualHex !== expectedHex) {
    throw new Error(`SHA-256 checksum mismatch for ${archiveName}: expected ${expectedHex}, got ${actualHex}`);
  }
}

async function extractArchive(archivePath: string, destDir: string, plt: string): Promise<void> {
  switch (plt) {
    case "windows": {
      const escapedArchive = archivePath.replace(/'/g, "''");
      const escapedDest = destDir.replace(/'/g, "''");
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${escapedArchive}' -DestinationPath '${escapedDest}' -Force`
        ],
        { stdio: "pipe" }
      );
      break;
    }
    case "macos": {
      const mountPoint = "/Volumes/SuperCollider";
      execFileSync("hdiutil", ["attach", archivePath, "-mountpoint", mountPoint, "-nobrowse", "-quiet"], { stdio: "ignore" });
      try {
        const appPath = join(mountPoint, "SuperCollider.app");
        if (existsSync(appPath)) {
          cpSync(appPath, join(destDir, "SuperCollider.app"), { recursive: true, verbatimSymlinks: true });
        } else {
          const items = readdirSync(mountPoint);
          for (const item of items) {
            cpSync(join(mountPoint, item), join(destDir, item), { recursive: true, verbatimSymlinks: true });
          }
        }
      } finally {
        execFileSync("hdiutil", ["detach", mountPoint, "-quiet"], { stdio: "ignore" });
      }
      break;
    }
    case "linux": {
      execFileSync("tar", ["-xf", archivePath, "-C", destDir], { stdio: "ignore" });
      break;
    }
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

function findSCLangAndSCSynth(scDir: string): { sclang: string; scsynth: string; resolvedDir: string } | null {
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
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return { sclang: sclangPath, scsynth: scsynthPath, resolvedDir: dir === join(scDir, "bin") ? scDir : dir };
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
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return { sclang: sclangPath, scsynth: scsynthPath, resolvedDir: scDir };
      }
    }
  } else {
    candidateDirs.push(join(scDir, "bin"), scDir);
    for (const dir of candidateDirs) {
      const sclangPath = join(dir, "sclang");
      const scsynthPath = join(dir, "scsynth");
      if (existsSync(sclangPath) && existsSync(scsynthPath)) {
        return { sclang: sclangPath, scsynth: scsynthPath, resolvedDir: dir === join(scDir, "bin") ? scDir : dir };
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
      stdio: ["ignore", "pipe", "ignore"]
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
        scDir: found.resolvedDir,
        version: getVersion(found.sclang),
        isManaged: false
      };
    }
  }

  return null;
}

export async function provisionRuntime(force = false): Promise<RuntimeInfo> {
  const { platform: plt } = getPlatformInfo();
  const archName = getArchName();
  const runtimeDir = join(RUNTIME_BASE, `supercollider-${plt}-${archName}`);

  if (!force && existsSync(runtimeDir)) {
    const found = findSCLangAndSCSynth(runtimeDir);
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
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

  if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true });
  mkdirSync(runtimeDir, { recursive: true });

  const release = await fetchLatestRelease();
  const assetUrl = findAssetUrl(release.assets, plt, archName);
  if (!assetUrl) throw new Error(`No suitable release asset found for ${plt}/${archName}`);

  const archiveName = extractSafeArchiveName(assetUrl, plt);
  const archivePath = join(runtimeDir, archiveName);

  const archiveBuffer = await downloadFile(assetUrl, archivePath);
  await verifyOptionalSha256(release.assets, archiveName, archiveBuffer);
  await extractArchive(archivePath, runtimeDir, plt);
  rmSync(archivePath, { force: true });
  assertNoEscapingSymlinks(runtimeDir);

  const found = findSCLangAndSCSynth(runtimeDir);
  if (!found) throw new Error("Failed to locate sclang/scsynth after extraction");

  pruneBloat(found.resolvedDir);
  if (found.resolvedDir !== runtimeDir) {
    pruneBloat(runtimeDir);
  }

  return {
    sclangPath: found.sclang,
    scsynthPath: found.scsynth,
    scDir: found.resolvedDir,
    version: getVersion(found.sclang),
    isManaged: true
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
