import { z } from "zod";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  ensureGlobalSession,
  getOrCreateSession,
  toSclangPath
} from "../engine/scSession.js";
import {
  assertNoEscapingSymlinks,
  downloadGitHubAssetBuffer,
  extractArchive,
  extractSafeArchiveName,
  fetchGitHubApiJson,
  getArchName,
  getPlatformInfo,
  resolveArchiveChecksumPlan,
  validateGitHubAssetUrl,
  verifyArchiveIntegrity
} from "../runtime/provisioner.js";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";
import { assertChecksumDownloadPolicy, resolvePinnedReleaseTag } from "../utils/sclangSecurity.js";

const EXTENSIONS_BASE = join(homedir(), ".supercollider-mcp", "extensions");
const SC3_PLUGINS_REPO_PREFIX = "/supercollider/sc3-plugins/";
const SC3_PLUGINS_ARCHIVE_EXTENSIONS: Record<string, RegExp> = {
  windows: /\.zip$/i,
  macos: /\.zip$/i,
  linux: /\.(zip|tar\.(xz|gz))$/i
};
const SC3_PLUGINS_RELEASES_API = "https://api.github.com/repos/supercollider/sc3-plugins/releases";

const MANAGE_EXTENSIONS_SCHEMA = z.object({
  action: z.enum([
    "list",
    "install_sc3_plugins",
    "uninstall_sc3_plugins",
    "add_include_path",
    "remove_include_path",
    "install_quark",
    "uninstall_quark"
  ]).describe("Extension management action"),
  path: z.string().optional().describe("Workspace-relative or workspace-contained extension directory path (for add_include_path / remove_include_path)"),
  quarkName: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/).optional().describe("Quark name (for install_quark / uninstall_quark)"),
  releaseTag: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/).optional().describe("Optional release tag for install_sc3_plugins"),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("Optional SHA-256 digest for install_sc3_plugins archive"),
  requireChecksum: z.boolean().optional().default(true).describe("Fail if no SHA-256 checksum can be verified during install_sc3_plugins"),
  force: z.boolean().optional().default(false).describe("Force re-download for install_sc3_plugins"),
  recompile: z.boolean().optional().default(true).describe("Restart sclang/scsynth after modifying extensions so new classes & UGens take effect")
});

function findSc3PluginsAsset(
  assets: Array<{ name: string; browser_download_url: string }>,
  plt: string,
  archName: string
): string | null {
  const patterns: Record<string, RegExp[]> = {
    windows: [
      /sc3-plugins-.*-Windows-64bit.*\.zip$/i,
      /sc3-plugins-.*-win64.*\.zip$/i
    ],
    macos: [
      /sc3-plugins-.*-macOS.*\.zip$/i,
      /sc3-plugins-.*-OSX.*\.zip$/i
    ],
    linux: [
      new RegExp(`sc3-plugins-.*-Linux-${archName === "x86_64" ? "(?:x64|x86_64)" : archName}.*\\.(zip|tar\\.(xz|gz))$`, "i"),
      /sc3-plugins-.*-Linux-x64.*\.(zip|tar\.(xz|gz))$/i
    ]
  };
  const candidates = patterns[plt] ?? [];
  for (const pat of candidates) {
    const found = assets.find(a => pat.test(a.name));
    if (found?.browser_download_url) {
      validateGitHubAssetUrl(found.browser_download_url, SC3_PLUGINS_REPO_PREFIX);
      return found.browser_download_url;
    }
  }
  return null;
}

async function restartSessionIfNeeded(recompile: boolean) {
  if (!recompile) return false;
  const session = await ensureGlobalSession();
  await getOrCreateSession(session.getRuntime(), session.getOptions(), true);
  return true;
}

export async function manageExtensions(args: z.infer<typeof MANAGE_EXTENSIONS_SCHEMA>) {
  if (args.action === "install_sc3_plugins") {
    assertChecksumDownloadPolicy(
      {
        requireChecksum: args.requireChecksum,
        expectedSha256: args.expectedSha256,
        expectedShaEnvVar: "SC3_PLUGINS_EXPECTED_SHA256"
      },
      "manage_extensions (install_sc3_plugins)"
    );
    resolvePinnedReleaseTag(args.releaseTag, "SC3_PLUGINS_RELEASE_TAG", "manage_extensions (install_sc3_plugins)");
  }

  const session = await ensureGlobalSession();

  if (args.action === "list") {
    const res = await session.evaluate(`
      (
        userExtensionDir: Platform.userExtensionDir,
        systemExtensionDir: Platform.systemExtensionDir,
        includePaths: LanguageConfig.includePaths.collect(_.asString),
        excludePaths: LanguageConfig.excludePaths.collect(_.asString),
        installedQuarks: try { Quarks.installed.collect(_.name) } { [] }
      );
    `);
    if (res.error) throw new Error(res.error);
    const sc3Dir = join(EXTENSIONS_BASE, "sc3-plugins");
    return {
      success: true,
      action: "list",
      managedSc3PluginsInstalled: existsSync(sc3Dir),
      managedSc3PluginsDir: sc3Dir,
      config: res.returnValue
    };
  }

  if (args.action === "add_include_path" || args.action === "remove_include_path") {
    if (!args.path) {
      throw new Error(`'path' is required for ${args.action}.`);
    }
    const sc3Managed = join(EXTENSIONS_BASE, "sc3-plugins");
    let targetDir: string;
    if (args.path === sc3Managed) {
      targetDir = sc3Managed;
      let sc3Stat: ReturnType<typeof lstatSync> | null = null;
      try {
        sc3Stat = lstatSync(targetDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
      if (sc3Stat) {
        assertNotSymlink(targetDir);
        if (!statSync(targetDir).isDirectory()) {
          throw new Error(`Extension path is not a directory: ${targetDir}`);
        }
      }
    } else {
      targetDir = resolveSafeWorkspacePath(args.path, { allowRoot: true }).fullPath;
    }
    if (args.action === "add_include_path" && !existsSync(targetDir)) {
      throw new Error(`Extension directory does not exist: ${targetDir}`);
    }
    const scDir = toSclangPath(targetDir);
    const fnName = args.action === "add_include_path" ? "addIncludePath" : "removeIncludePath";
    const res = await session.evaluate(`
      LanguageConfig.${fnName}("${scDir}");
      LanguageConfig.store(LanguageConfig.currentPath);
      (path: "${scDir}", includePaths: LanguageConfig.includePaths.collect(_.asString));
    `);
    if (res.error) throw new Error(res.error);
    const recompiled = await restartSessionIfNeeded(args.recompile);
    return {
      success: true,
      action: args.action,
      recompiled,
      result: res.returnValue
    };
  }

  if (args.action === "install_quark" || args.action === "uninstall_quark") {
    if (!args.quarkName) {
      throw new Error(`'quarkName' is required for ${args.action}.`);
    }
    const op = args.action === "install_quark" ? "install" : "uninstall";
    const res = await session.evaluate(`
      Quarks.${op}("${args.quarkName}");
      (quark: "${args.quarkName}", installedQuarks: Quarks.installed.collect(_.name));
    `, 120000);
    if (res.error) throw new Error(res.error);
    const recompiled = await restartSessionIfNeeded(args.recompile);
    return {
      success: true,
      action: args.action,
      recompiled,
      result: res.returnValue
    };
  }

  // install_sc3_plugins / uninstall_sc3_plugins
  const sc3Dir = join(EXTENSIONS_BASE, "sc3-plugins");

  if (args.action === "uninstall_sc3_plugins") {
    const scPath = toSclangPath(sc3Dir);
    const regRes = await session.evaluate(`
      LanguageConfig.removeIncludePath("${scPath}");
      LanguageConfig.store(LanguageConfig.currentPath);
      LanguageConfig.includePaths.collect(_.asString);
    `);
    if (regRes.error) throw new Error(regRes.error);

    let removedFromDisk = false;
    if (existsSync(sc3Dir)) {
      rmSync(sc3Dir, { recursive: true, force: true });
      removedFromDisk = true;
    }

    const recompiled = await restartSessionIfNeeded(args.recompile);
    return {
      success: true,
      action: "uninstall_sc3_plugins",
      removedFromDisk,
      sc3PluginsDir: sc3Dir,
      recompiled,
      includePaths: regRes.returnValue
    };
  }

  const { platform: plt } = getPlatformInfo();
  const archName = getArchName();

  if (!args.force && existsSync(sc3Dir)) {
    const scPath = toSclangPath(sc3Dir);
    const regRes = await session.evaluate(`
      if (LanguageConfig.includePaths.includes("${scPath}").not) {
        LanguageConfig.addIncludePath("${scPath}");
        LanguageConfig.store(LanguageConfig.currentPath);
      };
      LanguageConfig.includePaths.collect(_.asString);
    `);
    if (regRes.error) throw new Error(regRes.error);
    const recompiled = await restartSessionIfNeeded(args.recompile);
    return {
      success: true,
      action: "install_sc3_plugins",
      alreadyInstalled: true,
      sc3PluginsDir: sc3Dir,
      recompiled,
      includePaths: regRes.returnValue
    };
  }

  mkdirSync(EXTENSIONS_BASE, { recursive: true });
  const stageDir = mkdtempSync(join(EXTENSIONS_BASE, ".sc3-stage-"));

  let integrity: { sha256: string; checksumVerified: boolean; integrityWarning?: string };
  let releaseTag: string;

  try {
    const pinnedTag = resolvePinnedReleaseTag(
      args.releaseTag,
      "SC3_PLUGINS_RELEASE_TAG",
      "manage_extensions (install_sc3_plugins)"
    );
    const apiUrl = pinnedTag
      ? `${SC3_PLUGINS_RELEASES_API}/tags/${encodeURIComponent(pinnedTag)}`
      : `${SC3_PLUGINS_RELEASES_API}/latest`;
    const release = await fetchGitHubApiJson<{
      tag_name: string;
      assets: Array<{ name: string; browser_download_url: string }>;
    }>(apiUrl);
    releaseTag = release.tag_name;

    const assetUrl = findSc3PluginsAsset(release.assets, plt, archName);
    if (!assetUrl) {
      throw new Error(`No suitable sc3-plugins release asset found for ${plt}/${archName}`);
    }

    const archiveName = extractSafeArchiveName(assetUrl, plt, {
      allowedRepoPrefix: SC3_PLUGINS_REPO_PREFIX,
      allowedExtensionsByPlatform: SC3_PLUGINS_ARCHIVE_EXTENSIONS
    });

    resolveArchiveChecksumPlan(
      release.assets,
      archiveName,
      {
        expectedSha256: args.expectedSha256,
        requireChecksum: args.requireChecksum ?? true,
        allowedRepoPrefix: SC3_PLUGINS_REPO_PREFIX,
        expectedShaEnvVar: "SC3_PLUGINS_EXPECTED_SHA256"
      },
      `install_sc3_plugins (${archiveName})`
    );

    const archiveBuffer = await downloadGitHubAssetBuffer(assetUrl, 300_000, SC3_PLUGINS_REPO_PREFIX);

    integrity = await verifyArchiveIntegrity(release.assets, archiveName, archiveBuffer, {
      expectedSha256: args.expectedSha256,
      requireChecksum: args.requireChecksum ?? true,
      allowedRepoPrefix: SC3_PLUGINS_REPO_PREFIX,
      expectedShaEnvVar: "SC3_PLUGINS_EXPECTED_SHA256"
    });

    const archivePath = join(stageDir, archiveName);
    await writeFile(archivePath, archiveBuffer);

    await extractArchive(archivePath, stageDir, plt);
    rmSync(archivePath, { force: true });
    assertNoEscapingSymlinks(stageDir);

    if (existsSync(sc3Dir)) {
      rmSync(sc3Dir, { recursive: true, force: true });
    }
    renameSync(stageDir, sc3Dir);
  } finally {
    if (existsSync(stageDir)) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  const scPath = toSclangPath(sc3Dir);
  const regRes = await session.evaluate(`
    if (LanguageConfig.includePaths.includes("${scPath}").not) {
      LanguageConfig.addIncludePath("${scPath}");
      LanguageConfig.store(LanguageConfig.currentPath);
    };
    LanguageConfig.includePaths.collect(_.asString);
  `);
  if (regRes.error) throw new Error(regRes.error);

  const recompiled = await restartSessionIfNeeded(args.recompile);
  return {
    success: true,
    action: "install_sc3_plugins",
    releaseTag,
    sc3PluginsDir: sc3Dir,
    sha256: integrity.sha256,
    checksumVerified: integrity.checksumVerified,
    integrityWarning: integrity.integrityWarning,
    recompiled,
    includePaths: regRes.returnValue
  };
}

export const EXTENSION_TOOLS = [
  {
    name: "manage_extensions",
    description: "List installed extensions/Quarks, install or uninstall official sc3-plugins (HTTPS + SHA-256 verified), add/remove workspace extension directories, or install/uninstall Quarks (note: install_quark invokes SuperCollider's Quarks.install, which clones unpinned upstream git repositories).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "install_sc3_plugins", "uninstall_sc3_plugins", "add_include_path", "remove_include_path", "install_quark", "uninstall_quark"],
          description: "Extension management action"
        },
        path: { type: "string", description: "Workspace extension directory path (for add_include_path / remove_include_path)" },
        quarkName: { type: "string", description: "Quark name (for install_quark / uninstall_quark)" },
        releaseTag: { type: "string", description: "Optional sc3-plugins release tag" },
        expectedSha256: { type: "string", description: "Optional expected SHA-256 hex digest for sc3-plugins archive" },
        requireChecksum: { type: "boolean", description: "Require SHA-256 verification for sc3-plugins download", default: true },
        force: { type: "boolean", description: "Force re-download sc3-plugins", default: false },
        recompile: { type: "boolean", description: "Restart sclang/scsynth to compile new extensions", default: true }
      },
      required: ["action"]
    }
  }
];

export const EXTENSION_SCHEMAS = {
  MANAGE_EXTENSIONS_SCHEMA
};
