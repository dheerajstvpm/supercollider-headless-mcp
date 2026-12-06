#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve, basename, dirname } from "node:path";
import { existsSync, mkdirSync, rmSync, cpSync, readdirSync, statSync } from "node:fs";
import { execSync, spawn } from "node:child_process";
import { platform, arch } from "node:process";

function getPlatform(): string {
  return platform;
}

function getArch(): string {
  return arch;
}
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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

async function fetchLatestRelease(): Promise<{ tag_name: string; assets: Array<{ name: string; browser_download_url: string }> }> {
  const response = await fetch(GITHUB_API, {
    headers: { "User-Agent": "supercollider-headless-mcp", "Accept": "application/vnd.github.v3+json" },
    redirect: "follow"
  });
  if (!response.ok) throw new Error(`GitHub API error: ${response.status}`);
  const data = await response.json() as { tag_name: string; assets: Array<{ name: string; browser_download_url: string }> };
  return data;
}

function findAssetUrl(assets: Array<{ name: string; browser_download_url: string }>, platform: string, arch: string): string | null {
  const patterns: Record<string, RegExp> = {
    windows: new RegExp(`SuperCollider-.*-win64.*\\.zip$`, "i"),
    macos: new RegExp(`SuperCollider-.*-${arch}.*\\.dmg$`, "i"),
    linux: new RegExp(`SuperCollider-.*-${arch}.*\\.tar\\.(xz|gz)$`, "i"),
  };
  const pattern = patterns[platform];
  if (!pattern) return null;
  const asset = assets.find(a => pattern.test(a.name));
  return asset?.browser_download_url ?? null;
}

async function downloadFile(url: string, dest: string): Promise<void> {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`Download failed: ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  const fs = await import("node:fs/promises");
  await fs.writeFile(dest, Buffer.from(arrayBuffer));
}

async function extractArchive(archivePath: string, destDir: string, platform: string): Promise<void> {
  switch (platform) {
    case "windows": {
      const psScript = `
        Expand-Archive -LiteralPath "${archivePath}" -DestinationPath "${destDir}" -Force
      `;
      execSync(`powershell -NoProfile -Command "${psScript}"`, { stdio: "ignore" });
      break;
    }
    case "macos": {
      const mountPoint = "/Volumes/SuperCollider";
      execSync(`hdiutil attach "${archivePath}" -mountpoint "${mountPoint}" -nobrowse -quiet`, { stdio: "ignore" });
      try {
        const appPath = join(mountPoint, "SuperCollider.app");
        if (existsSync(appPath)) {
          cpSync(appPath, join(destDir, "SuperCollider.app"), { recursive: true });
        } else {
          const items = readdirSync(mountPoint);
          for (const item of items) {
            cpSync(join(mountPoint, item), join(destDir, item), { recursive: true });
          }
        }
      } finally {
        execSync(`hdiutil detach "${mountPoint}" -quiet`, { stdio: "ignore" });
      }
      break;
    }
    case "linux": {
      execSync(`tar -xf "${archivePath}" -C "${destDir}"`, { stdio: "ignore" });
      break;
    }
  }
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

function matchPattern(name: string, pattern: string): boolean {
  const regex = pattern.replace(/\*/g, ".*");
  return new RegExp(`^${regex}$`).test(name);
}

function findSCLangAndSCSynth(scDir: string): { sclang: string; scsynth: string } | null {
  const platform = process.platform;
  let sclangPath = "";
  let scsynthPath = "";

  if (platform === "win32") {
    const binDir = join(scDir, "bin");
    if (existsSync(join(binDir, "sclang.exe"))) sclangPath = join(binDir, "sclang.exe");
    if (existsSync(join(binDir, "scsynth.exe"))) scsynthPath = join(binDir, "scsynth.exe");
  } else if (platform === "darwin") {
    const appDir = join(scDir, "SuperCollider.app", "Contents", "MacOS");
    if (existsSync(join(appDir, "sclang"))) sclangPath = join(appDir, "sclang");
    if (existsSync(join(appDir, "scsynth"))) scsynthPath = join(appDir, "scsynth");
  } else {
    const binDir = join(scDir, "bin");
    if (existsSync(join(binDir, "sclang"))) sclangPath = join(binDir, "sclang");
    if (existsSync(join(binDir, "scsynth"))) scsynthPath = join(binDir, "scsynth");
  }

  if (sclangPath && scsynthPath) return { sclang: sclangPath, scsynth: scsynthPath };
  return null;
}

function getVersion(sclangPath: string): string {
  try {
    const output = execSync(`"${sclangPath}" -v`, { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return output.trim();
  } catch {
    return "unknown";
  }
}

function checkSystemInstallations(): RuntimeInfo | null {
  const platform = process.platform;
  const paths: string[] = [];

  if (platform === "win32") {
    const programFiles = process.env["ProgramFiles"] || "C:\\Program Files";
    const localAppData = process.env["LOCALAPPDATA"] || "";
    paths.push(
      join(programFiles, "SuperCollider", "bin", "sclang.exe"),
      join(programFiles, "SuperCollider-3.*", "bin", "sclang.exe"),
      localAppData ? join(localAppData, "SuperCollider", "bin", "sclang.exe") : "",
      localAppData ? join(localAppData, "SuperCollider-3.*", "bin", "sclang.exe") : ""
    );
  } else if (platform === "darwin") {
    paths.push(
      "/Applications/SuperCollider.app/Contents/MacOS/sclang",
      "/Applications/SuperCollider-*.app/Contents/MacOS/sclang"
    );
  } else {
    paths.push("/usr/bin/sclang", "/usr/local/bin/sclang", "/opt/supercollider/bin/sclang");
  }

  for (const p of paths) {
    if (p && existsSync(p)) {
      const scDir = dirname(dirname(p));
      const found = findSCLangAndSCSynth(scDir);
      if (found) {
        return {
          sclangPath: found.sclang,
          scsynthPath: found.scsynth,
          scDir,
          version: getVersion(found.sclang),
          isManaged: false
        };
      }
    }
  }

  return null;
}

export async function provisionRuntime(force = false): Promise<RuntimeInfo> {
  const { platform: plt, ext, extractor } = getPlatformInfo();
  const archName = getArchName();
  const runtimeDir = join(RUNTIME_BASE, `supercollider-${plt}-${archName}`);

  if (!force && existsSync(runtimeDir)) {
    const found = findSCLangAndSCSynth(runtimeDir);
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
        scDir: runtimeDir,
        version: getVersion(found.sclang),
        isManaged: true
      };
    }
  }

  const envPath = process.env["SUPERCOLLIDER_PATH"];
  if (envPath && existsSync(envPath)) {
    const found = findSCLangAndSCSynth(dirname(envPath));
    if (found) {
      return {
        sclangPath: found.sclang,
        scsynthPath: found.scsynth,
        scDir: dirname(envPath),
        version: getVersion(found.sclang),
        isManaged: false
      };
    }
  }

  const system = checkSystemInstallations();
  if (system && !force) return system;

  if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true });
  mkdirSync(runtimeDir, { recursive: true });

  const release = await fetchLatestRelease();
  const assetUrl = findAssetUrl(release.assets, plt, archName);
  if (!assetUrl) throw new Error(`No suitable release asset found for ${plt}/${archName}`);

  const archiveName = basename(assetUrl);
  const archivePath = join(runtimeDir, archiveName);

  await downloadFile(assetUrl, archivePath);
  await extractArchive(archivePath, runtimeDir, plt);

  if (getPlatform() === "darwin") {
    const appDir = join(runtimeDir, "SuperCollider.app");
    if (existsSync(appDir)) {
      const contents = join(appDir, "Contents");
      const macosDir = join(contents, "MacOS");
      if (existsSync(macosDir)) {
        const sclang = join(macosDir, "sclang");
        const scsynth = join(macosDir, "scsynth");
        if (existsSync(sclang) && existsSync(scsynth)) {
          pruneBloat(runtimeDir);
          return {
            sclangPath: sclang,
            scsynthPath: scsynth,
            scDir: runtimeDir,
            version: getVersion(sclang),
            isManaged: true
          };
        }
      }
    }
  }

  const found = findSCLangAndSCSynth(runtimeDir);
  if (!found) throw new Error("Failed to locate sclang/scsynth after extraction");

  pruneBloat(runtimeDir);

  return {
    sclangPath: found.sclang,
    scsynthPath: found.scsynth,
    scDir: runtimeDir,
    version: getVersion(found.sclang),
    isManaged: true
  };
}

export function getRuntimeDir(): string {
  return RUNTIME_BASE;
}

export function getHelpSourceDir(): string {
  const { platform: plt } = getPlatformInfo();
  const archName = getArchName();
  const runtimeDir = join(RUNTIME_BASE, `supercollider-${plt}-${archName}`);

  if (plt === "macos") {
    return join(runtimeDir, "SuperCollider.app", "Contents", "Resources", "HelpSource");
  } else if (plt === "windows") {
    return join(runtimeDir, "HelpSource");
  } else {
    return join(runtimeDir, "HelpSource");
  }
}