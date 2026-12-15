import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  existsSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  resolveSafeWorkspacePath,
  assertNotSymlink
} from "../dist/utils/pathSecurity.js";
import {
  assertChecksumDownloadPolicy,
  assertSafeAudioDeviceName,
  resolvePinnedReleaseTag
} from "../dist/utils/sclangSecurity.js";
import {
  assertNoEscapingSymlinks,
  assertDirectorySizeWithinLimit,
  downloadGitHubAssetBuffer,
  extractSafeArchiveName,
  extractZipArchive,
  fetchGitHubApiJson,
  MAX_CHECKSUM_ASSET_BYTES,
  MAX_GITHUB_API_RESPONSE_BYTES,
  resolveArchiveChecksumPlan,
  validateGitHubAssetUrl,
  parseSha256FromText,
  verifyArchiveIntegrity,
  validateTarEntries,
  validateTarVerboseEntries,
  validateZipEntries
} from "../dist/runtime/provisioner.js";
import { createScdFile, playScdFile, updateScdFile } from "../dist/tools/scdFiles.js";
import { OBSERVABILITY_SCHEMAS } from "../dist/tools/observability.js";
import { manageExtensions } from "../dist/tools/extensions.js";
import { deflateRawSync, crc32 as nodeCrc32 } from "node:zlib";
import {
  SCSession,
  MAX_REALTIME_RENDER_SECONDS,
  buildSafeChildEnv,
  buildStartupCode,
  buildEvalWrapper,
  buildRenderScript,
  getOrCreateSession,
  prepareManagedSessionDirs,
  prepareOscTempFilePath,
  shutdownGlobalSession
} from "../dist/engine/scSession.js";
import { uninstallManagedData } from "../dist/cli/uninstall.js";
import { spawn } from "node:child_process";

describe("pathSecurity", () => {
  let tempRoot: string;
  let workspace: string;
  let outsideDir: string;
  let prevWorkspace: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-sec-"));
    workspace = join(tempRoot, "workspace");
    outsideDir = join(tempRoot, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    prevWorkspace = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = workspace;
  });

  afterEach(() => {
    if (prevWorkspace === undefined) {
      delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    } else {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWorkspace;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("rejects traversal, external paths, and sensitive dotfiles", () => {
    assert.throws(() => resolveSafeWorkspacePath("../outside/evil.scd"), /Access denied/);
    assert.throws(() => resolveSafeWorkspacePath(join(outsideDir, "evil.scd")), /Access denied/);
    assert.throws(() => resolveSafeWorkspacePath(".git/hooks/pre.scd"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath(".ssh/key.scd"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("startup.scd"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("startup.sc"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("\\\\attacker.example\\share\\evil.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("//attacker.example/share/evil.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("\\\\?\\C:\\Windows\\win.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("\\\\.\\pipe\\evil.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("/\\attacker.example\\share\\evil.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("\\/attacker.example/share/evil.scd"), /UNC or device-namespace/);
    assert.throws(() => resolveSafeWorkspacePath("startup.scd:hidden.scd"), /disallowed ':'/);
    assert.throws(() => resolveSafeWorkspacePath(".git:hidden.scd"), /disallowed ':'/);
    assert.throws(() => resolveSafeWorkspacePath("tracks/bass.scd:stream"), /disallowed ':'/);
    // INFO-1: reserved Windows DOS device names
    assert.throws(() => resolveSafeWorkspacePath("CON.scd"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("nul.scd"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("subdir/COM1.wav"), /restricted/);
    assert.throws(() => resolveSafeWorkspacePath("LPT9", { ensureExtension: ".scd" }), /restricted/);
  });

  it("blocks dangling directory junction/symlink escape", (t) => {
    const missingOutside = join(outsideDir, "nonexistent-dir");
    const linkInWorkspace = join(workspace, "escape-dir");
    const type = process.platform === "win32" ? "junction" : "dir";
    mkdirSync(missingOutside, { recursive: true });
    try {
      symlinkSync(missingOutside, linkInWorkspace, type);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Symlink/junction creation not permitted in this sandbox environment");
        return;
      }
      throw err;
    }
    rmSync(missingOutside, { recursive: true, force: true });

    assert.throws(
      () => resolveSafeWorkspacePath("escape-dir/song.scd", { ensureExtension: ".scd" }),
      /Access denied/
    );
    assert.throws(() => assertNotSymlink(linkInWorkspace), /symbolic link/);
  });

  it("blocks dangling leaf file symlink escape when file symlinks are supported", (t) => {
    const targetOutside = join(outsideDir, "nonexistent-target.scd");
    const linkPath = join(workspace, "dangling.scd");
    try {
      symlinkSync(targetOutside, linkPath, "file");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("Unprivileged file symlink creation not permitted in this Windows environment");
        return;
      }
      throw err;
    }

    assert.throws(
      () => resolveSafeWorkspacePath("dangling.scd", { ensureExtension: ".scd" }),
      /Access denied/
    );
    assert.throws(() => assertNotSymlink(linkPath), /symbolic link/);
  });

  it("allows valid workspace paths", async () => {
    const res = await createScdFile({
      filePath: "tracks/bass.scd",
      code: "SynthDef(\\sub, { |out=0, freq=55| Out.ar(out, SinOsc.ar(freq)) }).add;",
      autoPlay: false,
      overwrite: false
    });
    assert.equal(res.success, true);
    assert.equal(existsSync(join(workspace, "tracks", "bass.scd")), true);
  });
});

describe("unrestricted sclang idioms (Option A)", () => {
  it("allows standard SuperCollider idioms like File, Buffer.read, NetAddr, and Score in createScdFile/updateScdFile", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-scd-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempRoot;
    try {
      const created = await createScdFile({
        filePath: "idioms.scd",
        code: `Buffer.read(s, "kick.wav"); NetAddr("127.0.0.1", 57120).sendMsg("/ping"); Score([]);`,
        autoPlay: false,
        overwrite: false
      });
      assert.equal(created.success, true);
      assert.equal(existsSync(join(tempRoot, "idioms.scd")), true);

      const updated = await updateScdFile({
        filePath: "idioms.scd",
        updatedCode: `File.exists("kick.wav"); loadRelative("helper.scd");`,
        autoPlay: false
      });
      assert.equal(updated.success, true);
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("download policy, device CLI validation, and env isolation", () => {
  afterEach(() => {
    delete process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
  });

  it("enforces checksum policy on setup_engine and manage_extensions(install_sc3_plugins)", async () => {
    assert.throws(
      () => assertChecksumDownloadPolicy({ requireChecksum: false }, "setup_engine"),
      /Security policy blocked setup_engine/
    );

    await assert.rejects(
      () =>
        manageExtensions({
          action: "install_sc3_plugins",
          requireChecksum: false,
          force: false,
          recompile: false
        }),
      /requireChecksum: false.*SUPERCOLLIDER_REQUIRE_CHECKSUM=false/
    );

    const prevRuntimeSha = process.env["SUPERCOLLIDER_EXPECTED_SHA256"];
    const prevPluginsSha = process.env["SC3_PLUGINS_EXPECTED_SHA256"];
    try {
      // Setting SUPERCOLLIDER_EXPECTED_SHA256 must NOT bypass sc3-plugins pre-check
      process.env["SUPERCOLLIDER_EXPECTED_SHA256"] = "a".repeat(64);
      delete process.env["SC3_PLUGINS_EXPECTED_SHA256"];
      await assert.rejects(
        () =>
          manageExtensions({
            action: "install_sc3_plugins",
            requireChecksum: false,
            force: false,
            recompile: false
          }),
        /requireChecksum: false.*SUPERCOLLIDER_REQUIRE_CHECKSUM=false/
      );

      // Setting SC3_PLUGINS_EXPECTED_SHA256 must reject conflicting expectedSha256 before booting session
      process.env["SC3_PLUGINS_EXPECTED_SHA256"] = "b".repeat(64);
      await assert.rejects(
        () =>
          manageExtensions({
            action: "install_sc3_plugins",
            expectedSha256: "c".repeat(64),
            requireChecksum: true,
            force: false,
            recompile: false
          }),
        /conflicts with host-pinned SC3_PLUGINS_EXPECTED_SHA256/
      );
    } finally {
      if (prevRuntimeSha === undefined) delete process.env["SUPERCOLLIDER_EXPECTED_SHA256"];
      else process.env["SUPERCOLLIDER_EXPECTED_SHA256"] = prevRuntimeSha;
      if (prevPluginsSha === undefined) delete process.env["SC3_PLUGINS_EXPECTED_SHA256"];
      else process.env["SC3_PLUGINS_EXPECTED_SHA256"] = prevPluginsSha;
    }
  });

  it("enforces checksum policy and audio device CLI validation over MCP RPC", async () => {
    const child = spawn(process.execPath, ["dist/index.js"], {
      stdio: ["pipe", "pipe", "pipe"]
    });
    let buffer = "";
    const pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
    let nextId = 1;

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else waiter.resolve(msg.result);
        }
      }
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response to ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "sec-test", version: "1.0.0" }
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const unverifiedRes = await rpc("tools/call", {
        name: "setup_engine",
        arguments: { requireChecksum: false }
      });
      assert.equal(unverifiedRes.isError, true);
      assert.match(unverifiedRes.content[0].text, /Security policy blocked setup_engine/);

      for (const field of ["device", "outDevice", "inDevice"]) {
        await assert.rejects(
          () =>
            rpc("tools/call", {
              name: "setup_engine",
              arguments: { [field]: `"; calc.exe; #` }
            }),
          /Security policy blocked/
        );
      }

      for (const field of ["setDevice", "setOutDevice", "setInDevice"]) {
        await assert.rejects(
          () =>
            rpc("tools/call", {
              name: "list_and_set_audio_device",
              arguments: { [field]: `" & whoami & "` }
            }),
          /Security policy blocked/
        );
      }
    } finally {
      child.stdin.end();
      child.kill();
    }
  });

  it("strips non-allowlisted secrets from sclang child process environment", () => {
    const prevSecret = process.env["TEST_MCP_SECRET_TOKEN"];
    process.env["TEST_MCP_SECRET_TOKEN"] = "super-secret-value";
    try {
      const env = buildSafeChildEnv("/tmp/sc-synthdefs");
      assert.equal(env["TEST_MCP_SECRET_TOKEN"], undefined);
      assert.equal(env["SC_SYNTHDEF_DIR"], "/tmp/sc-synthdefs");
      assert.equal(env["XDG_CONFIG_HOME"], join("/tmp", "config"));
      assert.equal(env["XDG_DATA_HOME"], join("/tmp", "data"));
    } finally {
      if (prevSecret === undefined) delete process.env["TEST_MCP_SECRET_TOKEN"];
      else process.env["TEST_MCP_SECRET_TOKEN"] = prevSecret;
    }
  });
});

describe("provisioner security", () => {
  it("validates GitHub release URLs strictly", () => {
    assert.doesNotThrow(() =>
      validateGitHubAssetUrl("https://github.com/supercollider/supercollider/releases/download/Version-3.13.0/SuperCollider-3.13.0-win64.zip")
    );
    assert.doesNotThrow(() =>
      validateGitHubAssetUrl("https://objects.githubusercontent.com/github-production-release-asset/123")
    );
    assert.throws(() => validateGitHubAssetUrl("http://github.com/supercollider/supercollider/releases/a.zip"), /non-HTTPS/);
    assert.throws(() => validateGitHubAssetUrl("https://github.com/attacker/repo/releases/a.zip"), /outside supercollider/);
    assert.throws(() => validateGitHubAssetUrl("https://raw.githubusercontent.com/attacker/repo/main/a.zip"), /unexpected host/);
    assert.throws(() => validateGitHubAssetUrl("https://evil.example.com/a.zip"), /unexpected host/);
  });

  it("validates tar entries against path traversal and escaping symlinks/hardlinks", () => {
    assert.doesNotThrow(() => validateTarEntries("SuperCollider/\nSuperCollider/bin/sclang\n"));
    assert.throws(() => validateTarEntries("/etc/passwd\n"), /absolute path/);
    assert.throws(() => validateTarEntries("SuperCollider/../../etc/passwd\n"), /path traversal/);
    assert.throws(() => validateTarEntries("SuperCollider/evil\x07.scd\n"), /control characters/);

    assert.doesNotThrow(() =>
      validateTarVerboseEntries("lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/lib/libfoo.so -> libfoo.so.1\n")
    );
    assert.throws(
      () => validateTarVerboseEntries("prw-r--r-- 0/0 0 2024-01-01 00:00 SuperCollider/pipe\n"),
      /malformed or unsupported tar entry/
    );
    assert.throws(
      () => validateTarVerboseEntries("crw-rw-rw- 0/0 0 2024-01-01 00:00 SuperCollider/null\n"),
      /malformed or unsupported tar entry/
    );
    assert.throws(
      () => validateTarVerboseEntries("lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/evil -> /etc/passwd\n"),
      /absolute target/
    );
    assert.throws(
      () => validateTarVerboseEntries("lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/evil -> ../../outside\n"),
      /escaping archive root/
    );
    assert.throws(
      () => validateTarVerboseEntries("hrwxr-xr-x 0/0 0 2024-01-01 00:00 SuperCollider/evil link to /etc/passwd\n"),
      /hardlink/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx 0/0 0 2024-01-01 00:00 a/b -> ..\n-rw-r--r-- 0/0 5 2024-01-01 00:00 a/b/evil\n"
        ),
      /traversing symlink/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx 0/0 0 2024-01-01 00:00 a/b -> ..\nlrwxrwxrwx 0/0 0 2024-01-01 00:00 a/b/esc -> ../..\n"
        ),
      /traversing symlink/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/a -> b -> c\n"
        ),
      /ambiguous tar symlink/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/a/hop -> ..\nlrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/b/escape -> ../a/hop/../..\n"
        ),
      /escaping archive root/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/b/escape -> ../a/hop/../..\nlrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/a/hop -> ..\n"
        ),
      /escaping archive root/
    );
    assert.throws(
      () => validateTarVerboseEntries("lrwxrwxrwx 0/0 0 2024-01-01 00:00 a -> b\nlrwxrwxrwx 0/0 0 2024-01-01 00:00 b -> a\n"),
      /depth limit/
    );
    // LOW-1: reject crafted uname/gname spaces that would shift whitespace-split tokens
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx a b c d e/f 0 2024-01-01 00:00 link -> ../../outside\n"
        ),
      /malformed or unsupported tar entry/
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "lrwxrwxrwx a/b 0 2024-01-01 00:00 fake 0 2024-01-01 00:00 link -> ../../outside\n"
        ),
      /malformed or unsupported tar entry/
    );
    // LOW-2: enforce uncompressed size cap from tar -tvf metadata prior to tar -xf
    assert.equal(
      validateTarVerboseEntries(
        "-rw-r--r-- 0/0 512 2024-01-01 00:00 SuperCollider/a.txt\n-rw-r--r-- 0/0 512 2024-01-01 00:00 SuperCollider/b.txt\n",
        1024
      ),
      1024
    );
    assert.throws(
      () =>
        validateTarVerboseEntries(
          "-rw-r--r-- 0/0 512 2024-01-01 00:00 SuperCollider/a.txt\n-rw-r--r-- 0/0 513 2024-01-01 00:00 SuperCollider/b.txt\n",
          1024
        ),
      /exceeding uncompressed size limit/
    );
  });

  it("blocks multi-hop escaping symlink chains on disk in assertNoEscapingSymlinks", (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-symchain-"));
    const stageDir = join(tempRoot, "stage");
    mkdirSync(join(stageDir, "SuperCollider", "a"), { recursive: true });
    mkdirSync(join(stageDir, "SuperCollider", "b"), { recursive: true });
    try {
      try {
        symlinkSync("..", join(stageDir, "SuperCollider", "a", "hop"), process.platform === "win32" ? "junction" : "dir");
        symlinkSync("../a/hop/../..", join(stageDir, "SuperCollider", "b", "escape"), process.platform === "win32" ? "junction" : "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip("Symlink/junction creation not permitted in this sandbox environment");
          return;
        }
        throw err;
      }

      assert.throws(() => assertNoEscapingSymlinks(stageDir), /escaping runtime directory/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates zip entries against path traversal, absolute paths, symlinks, entry-count mismatches, and LFH mismatches", () => {
    const buildZipBuffer = (
      entries: Array<{
        name: string;
        lfhName?: string;
        hostOs?: number;
        externalAttrs?: number;
        lfhOffsetOverride?: number;
        lfhSigOverride?: number;
        uncompressedSizeOverride?: number;
        extraBuf?: Buffer;
      }>,
      overrides: { totalEntries?: number; diskEntries?: number; extraCdBytes?: number } = {}
    ) => {
      const lfhChunks: Buffer[] = [];
      const cdChunks: Buffer[] = [];
      let lfhOffset = 0;
      for (const entry of entries) {
        const lfhNameBuf = Buffer.from(entry.lfhName ?? entry.name, "utf-8");
        const lfh = Buffer.alloc(30 + lfhNameBuf.length, 0);
        lfh.writeUInt32LE(entry.lfhSigOverride ?? 0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(lfhNameBuf.length, 26);
        lfhNameBuf.copy(lfh, 30);
        lfhChunks.push(lfh);

        const nameBuf = Buffer.from(entry.name, "utf-8");
        const extraBuf = entry.extraBuf ?? Buffer.alloc(0);
        const hdr = Buffer.alloc(46 + nameBuf.length + extraBuf.length, 0);
        hdr.writeUInt32LE(0x02014b50, 0);
        hdr.writeUInt16LE(((entry.hostOs ?? 0) << 8) | 20, 4);
        hdr.writeUInt16LE(20, 6);
        hdr.writeUInt32LE(entry.uncompressedSizeOverride ?? 0, 24);
        hdr.writeUInt16LE(nameBuf.length, 28);
        hdr.writeUInt16LE(extraBuf.length, 30);
        hdr.writeUInt32LE(entry.externalAttrs ?? 0, 38);
        hdr.writeUInt32LE(entry.lfhOffsetOverride ?? lfhOffset, 42);
        nameBuf.copy(hdr, 46);
        extraBuf.copy(hdr, 46 + nameBuf.length);
        cdChunks.push(hdr);

        lfhOffset += lfh.length;
      }
      const lfhAll = Buffer.concat(lfhChunks);
      const cdBase = Buffer.concat(cdChunks);
      const cd = overrides.extraCdBytes
        ? Buffer.concat([cdBase, Buffer.alloc(overrides.extraCdBytes, 0)])
        : cdBase;
      const eocd = Buffer.alloc(22, 0);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(overrides.diskEntries ?? entries.length, 8);
      eocd.writeUInt16LE(overrides.totalEntries ?? entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(lfhAll.length, 16);
      return Buffer.concat([lfhAll, cd, eocd]);
    };

    assert.doesNotThrow(() => validateZipEntries(buildZipBuffer([{ name: "SuperCollider/sclang.exe" }])));
    assert.throws(() => validateZipEntries(buildZipBuffer([{ name: "../outside/evil.txt" }])), /path traversal/);
    assert.throws(() => validateZipEntries(buildZipBuffer([{ name: "/etc/passwd" }])), /absolute path/);
    assert.throws(() => validateZipEntries(buildZipBuffer([{ name: "C:\\Windows\\evil.dll" }])), /absolute path/);
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/evil_link", hostOs: 3, externalAttrs: (0o120777 << 16) >>> 0 }])
        ),
      /symlink/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/evil_link_dos", hostOs: 0, externalAttrs: (0o120777 << 16) >>> 0 }])
        ),
      /symlink/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt" }], { diskEntries: 2, totalEntries: 1 })
        ),
      /mismatched Central Directory entry counts/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt" }], { extraCdBytes: 12 })
        ),
      /trailing Central Directory bytes/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt", lfhName: "../evil.txt" }])
        ),
      /Local File Header mismatch/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt", lfhOffsetOverride: 999999 }])
        ),
      /out-of-bounds Local File Header/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt", lfhSigOverride: 0xdeadbeef }])
        ),
      /malformed zip Local File Header signature/
    );
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt", uncompressedSizeOverride: 0xffffffff }])
        ),
      /Zip64 Central Directory entry/
    );
    const zip64Extra = Buffer.alloc(12, 0);
    zip64Extra.writeUInt16LE(0x0001, 0);
    zip64Extra.writeUInt16LE(8, 2);
    assert.throws(
      () =>
        validateZipEntries(
          buildZipBuffer([{ name: "SuperCollider/ok.txt", extraBuf: zip64Extra }])
        ),
      /Zip64 extra field/
    );
  });

  it("enforces host-pinned SUPERCOLLIDER_EXPECTED_SHA256 precedence and scoped sc3-plugins pin", () => {
    const prevScSha = process.env["SUPERCOLLIDER_EXPECTED_SHA256"];
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    try {
      process.env["SUPERCOLLIDER_EXPECTED_SHA256"] = shaA;
      assert.throws(
        () => resolveArchiveChecksumPlan([], "SuperCollider.zip", { expectedSha256: shaB }, "setup_engine"),
        /conflicts with host-pinned SUPERCOLLIDER_EXPECTED_SHA256/
      );
      assert.throws(
        () => assertChecksumDownloadPolicy({ expectedSha256: shaB }, "setup_engine"),
        /conflicts with host-pinned SUPERCOLLIDER_EXPECTED_SHA256/
      );

      const pinnedPlan = resolveArchiveChecksumPlan([], "SuperCollider.zip", {}, "setup_engine");
      assert.equal(pinnedPlan.configuredSha, shaA);

      // Runtime pin does not override sc3-plugins when scoped to SC3_PLUGINS_EXPECTED_SHA256
      const sc3Plan = resolveArchiveChecksumPlan(
        [],
        "sc3-plugins.zip",
        { expectedSha256: shaB, expectedShaEnvVar: "SC3_PLUGINS_EXPECTED_SHA256" },
        "install_sc3_plugins"
      );
      assert.equal(sc3Plan.configuredSha, shaB);
    } finally {
      if (prevScSha === undefined) delete process.env["SUPERCOLLIDER_EXPECTED_SHA256"];
      else process.env["SUPERCOLLIDER_EXPECTED_SHA256"] = prevScSha;
    }
  });

  it("checks checksum plan before download and enforces download and checksum-asset size limits", async () => {
    assert.throws(
      () => resolveArchiveChecksumPlan([], "SuperCollider.zip", { requireChecksum: true }, "test"),
      /Checksum verification required/
    );

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () =>
        new Response("x", { status: 200, headers: { "content-length": "2048" } });
      await assert.rejects(
        () =>
          downloadGitHubAssetBuffer(
            "https://objects.githubusercontent.com/assets/test.zip",
            5000,
            "/supercollider/supercollider/",
            1024
          ),
        /exceeding size limit/
      );

      globalThis.fetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(700));
              controller.enqueue(new Uint8Array(700));
              controller.close();
            }
          }),
          { status: 200 }
        );
      await assert.rejects(
        () =>
          downloadGitHubAssetBuffer(
            "https://objects.githubusercontent.com/assets/test.zip",
            5000,
            "/supercollider/supercollider/",
            1024
          ),
        /exceeding size limit/
      );

      globalThis.fetch = async () =>
        new Response("x", { status: 200, headers: { "content-length": String(MAX_CHECKSUM_ASSET_BYTES + 1) } });
      await assert.rejects(
        () =>
          verifyArchiveIntegrity(
            [{
              name: "SuperCollider.zip.sha256",
              browser_download_url: "https://objects.githubusercontent.com/assets/SuperCollider.zip.sha256"
            }],
            "SuperCollider.zip",
            Buffer.from("payload")
          ),
        /exceeding size limit/
      );

      globalThis.fetch = async () =>
        new Response("{}", { status: 200, headers: { "content-length": String(MAX_GITHUB_API_RESPONSE_BYTES + 1) } });
      await assert.rejects(
        () => fetchGitHubApiJson("https://api.github.com/repos/supercollider/supercollider/releases/latest"),
        /exceeding size limit/
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("streams zip decompression, verifies CRC-32, and aborts spoofed uncompressedSize zip bombs", async () => {
    const buildDeflatedZip = (opts: {
      filename: string;
      payload: Buffer;
      declaredUncompressedSize?: number;
    }) => {
      const compressed = deflateRawSync(opts.payload);
      const crc = (nodeCrc32(opts.payload) >>> 0);
      const nameBuf = Buffer.from(opts.filename, "utf-8");

      const dirNameBuf = Buffer.from("SuperCollider/", "utf-8");
      const dirLfh = Buffer.alloc(30 + dirNameBuf.length, 0);
      dirLfh.writeUInt32LE(0x04034b50, 0);
      dirLfh.writeUInt16LE(20, 4);
      dirLfh.writeUInt16LE(dirNameBuf.length, 26);
      dirNameBuf.copy(dirLfh, 30);

      const fileLfhOffset = dirLfh.length;
      const fileLfh = Buffer.alloc(30 + nameBuf.length, 0);
      fileLfh.writeUInt32LE(0x04034b50, 0);
      fileLfh.writeUInt16LE(20, 4);
      fileLfh.writeUInt16LE(8, 8);
      fileLfh.writeUInt32LE(crc, 14);
      fileLfh.writeUInt32LE(compressed.length, 18);
      fileLfh.writeUInt32LE(opts.declaredUncompressedSize ?? opts.payload.length, 22);
      fileLfh.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(fileLfh, 30);

      const cdStart = fileLfhOffset + fileLfh.length + compressed.length;
      const dirCd = Buffer.alloc(46 + dirNameBuf.length, 0);
      dirCd.writeUInt32LE(0x02014b50, 0);
      dirCd.writeUInt16LE(20, 4);
      dirCd.writeUInt16LE(20, 6);
      dirCd.writeUInt16LE(dirNameBuf.length, 28);
      dirNameBuf.copy(dirCd, 46);

      const fileCd = Buffer.alloc(46 + nameBuf.length, 0);
      fileCd.writeUInt32LE(0x02014b50, 0);
      fileCd.writeUInt16LE(20, 4);
      fileCd.writeUInt16LE(20, 6);
      fileCd.writeUInt16LE(8, 10);
      fileCd.writeUInt32LE(crc, 16);
      fileCd.writeUInt32LE(compressed.length, 20);
      fileCd.writeUInt32LE(opts.declaredUncompressedSize ?? opts.payload.length, 24);
      fileCd.writeUInt16LE(nameBuf.length, 28);
      fileCd.writeUInt32LE(fileLfhOffset, 42);
      nameBuf.copy(fileCd, 46);

      const cdAll = Buffer.concat([dirCd, fileCd]);
      const eocd = Buffer.alloc(22, 0);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(2, 8);
      eocd.writeUInt16LE(2, 10);
      eocd.writeUInt32LE(cdAll.length, 12);
      eocd.writeUInt32LE(cdStart, 16);

      return Buffer.concat([dirLfh, fileLfh, compressed, cdAll, eocd]);
    };

    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-zipstream-"));
    try {
      const validZipPath = join(tempDir, "valid.zip");
      const validOut = join(tempDir, "out-valid");
      mkdirSync(validOut, { recursive: true });
      writeFileSync(
        validZipPath,
        buildDeflatedZip({ filename: "SuperCollider/hello.txt", payload: Buffer.from("hello supercollider!") })
      );
      await extractZipArchive(validZipPath, validOut, 4096);
      assert.equal(readFileSync(join(validOut, "SuperCollider", "hello.txt"), "utf-8"), "hello supercollider!");

      const bombZipPath = join(tempDir, "spoofed-bomb.zip");
      const bombOut = join(tempDir, "out-bomb");
      mkdirSync(bombOut, { recursive: true });
      writeFileSync(
        bombZipPath,
        buildDeflatedZip({
          filename: "SuperCollider/bomb.bin",
          payload: Buffer.alloc(8192, 0x41),
          declaredUncompressedSize: 10
        })
      );
      await assert.rejects(
        () => extractZipArchive(bombZipPath, bombOut, 1024),
        /exceeding uncompressed size limit/
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces host-pinned SUPERCOLLIDER_RELEASE_TAG without overriding", () => {
    const prevTag = process.env["SUPERCOLLIDER_RELEASE_TAG"];
    try {
      process.env["SUPERCOLLIDER_RELEASE_TAG"] = "Version-3.13.0";
      assert.throws(
        () => resolvePinnedReleaseTag("Version-3.12.0", "SUPERCOLLIDER_RELEASE_TAG", "setup_engine"),
        /conflicts with host-pinned SUPERCOLLIDER_RELEASE_TAG/
      );
      assert.equal(
        resolvePinnedReleaseTag("Version-3.13.0", "SUPERCOLLIDER_RELEASE_TAG", "setup_engine"),
        "Version-3.13.0"
      );
      assert.equal(
        resolvePinnedReleaseTag(undefined, "SUPERCOLLIDER_RELEASE_TAG", "setup_engine"),
        "Version-3.13.0"
      );
    } finally {
      if (prevTag === undefined) delete process.env["SUPERCOLLIDER_RELEASE_TAG"];
      else process.env["SUPERCOLLIDER_RELEASE_TAG"] = prevTag;
    }
  });

  it("skips symlinked parent config directories during uninstall --remove-local-config", (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-uninst-sym-"));
    const fakeHome = join(tempRoot, "home");
    const fakeProject = join(tempRoot, "project");
    const outsideDir = join(tempRoot, "outside");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeProject, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideConfig = join(outsideDir, "mcp.json");
    writeFileSync(outsideConfig, JSON.stringify({ servers: { supercollider: { command: "npx" } } }));

    try {
      try {
        symlinkSync(outsideDir, join(fakeProject, ".vscode"), process.platform === "win32" ? "junction" : "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip("Symlink/junction creation not permitted in this sandbox environment");
          return;
        }
        throw err;
      }

      const report = uninstallManagedData({ homeDir: fakeHome, cwd: fakeProject, removeLocalConfig: true });
      assert.deepEqual(report.updatedConfigs, []);
      assert.ok(report.warnings.some(w => w.includes("Skipped symbolic link config")));
      assert.ok(JSON.parse(readFileSync(outsideConfig, "utf-8")).servers.supercollider);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("fails closed when checksum asset download fails or mismatches", async () => {
    const payload = Buffer.from("fake-archive-bytes");
    const expectedHex = createHash("sha256").update(payload).digest("hex");

    assert.equal(parseSha256FromText(`${expectedHex}  SuperCollider.zip\n`, "SuperCollider.zip"), expectedHex);
    assert.equal(parseSha256FromText(`${expectedHex}  dir\\SuperCollider.zip\n`, "SuperCollider.zip", false), expectedHex);
    assert.equal(parseSha256FromText(`${expectedHex}\n`, "SuperCollider.zip", true), expectedHex);
    assert.equal(parseSha256FromText(`${expectedHex}\n`, "SuperCollider.zip", false), null);

    const ok = await verifyArchiveIntegrity([], "SuperCollider.zip", payload, { expectedSha256: expectedHex });
    assert.equal(ok.checksumVerified, true);

    await assert.rejects(
      () => verifyArchiveIntegrity([], "SuperCollider.zip", payload, { expectedSha256: "0".repeat(64) }),
      /checksum mismatch/
    );

    await assert.rejects(
      () => verifyArchiveIntegrity([], "SuperCollider.zip", payload, { requireChecksum: true }),
      /Checksum verification required/
    );

    // Fails closed by default when no checksum asset or expectedSha256 is present
    await assert.rejects(
      () => verifyArchiveIntegrity([], "SuperCollider.zip", payload),
      /Checksum verification required/
    );

    const prevReq = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
    delete process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
    try {
      // Unverified opt-out is blocked at the choke point unless host env authorizes it
      await assert.rejects(
        () => verifyArchiveIntegrity([], "SuperCollider.zip", payload, { requireChecksum: false }),
        /Security policy blocked verify_archive/
      );

      // Explicit host authorization permits unverified HTTPS download with warning
      process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"] = "false";
      const unverified = await verifyArchiveIntegrity([], "SuperCollider.zip", payload, { requireChecksum: false });
      assert.equal(unverified.checksumVerified, false);
      assert.match(unverified.integrityWarning ?? "", /without independent digest verification/);

      process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"] = "true";
      await assert.rejects(
        () => verifyArchiveIntegrity([], "SuperCollider.zip", payload, { requireChecksum: false }),
        /Security policy blocked verify_archive/
      );
    } finally {
      if (prevReq === undefined) delete process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
      else process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"] = prevReq;
    }

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(`${expectedHex}  sc3-plugins.zip\n`, { status: 200 });
      const sc3Verified = await verifyArchiveIntegrity(
        [{
          name: "sc3-plugins.zip.sha256",
          browser_download_url: "https://github.com/supercollider/sc3-plugins/releases/download/v1/sc3-plugins.zip.sha256"
        }],
        "sc3-plugins.zip",
        payload,
        { allowedRepoPrefix: "/supercollider/sc3-plugins/" }
      );
      assert.equal(sc3Verified.checksumVerified, true);

      globalThis.fetch = async () => new Response(`${expectedHex}\n`, { status: 200 });
      await assert.rejects(
        () =>
          verifyArchiveIntegrity(
            [{
              name: "SHA256SUMS",
              browser_download_url: "https://github.com/supercollider/supercollider/releases/download/v1/SHA256SUMS"
            }],
            "SuperCollider.zip",
            payload
          ),
        /did not contain a valid SHA-256 entry/
      );

      globalThis.fetch = async () => new Response(`0${"f".repeat(63)}  other.zip\n${expectedHex}  ./SuperCollider.zip\n`, { status: 200 });
      const manifestVerified = await verifyArchiveIntegrity(
        [{
          name: "SHA256SUMS.txt",
          browser_download_url: "https://github.com/supercollider/supercollider/releases/download/v1/SHA256SUMS.txt"
        }],
        "SuperCollider.zip",
        payload
      );
      assert.equal(manifestVerified.checksumVerified, true);

      globalThis.fetch = async () => new Response("Not Found", { status: 404 });
      await assert.rejects(
        () =>
          verifyArchiveIntegrity(
            [{
              name: "SuperCollider.zip.sha256",
              browser_download_url: "https://github.com/supercollider/supercollider/releases/download/v1/SuperCollider.zip.sha256"
            }],
            "SuperCollider.zip",
            payload
          ),
        /Failed to download SHA-256 checksum asset/
      );

      globalThis.fetch = async () => new Response("garbage without hash", { status: 200 });
      await assert.rejects(
        () =>
          verifyArchiveIntegrity(
            [{
              name: "sha256sums.txt",
              browser_download_url: "https://objects.githubusercontent.com/sums/sha256sums.txt"
            }],
            "SuperCollider.zip",
            payload
          ),
        /did not contain a valid SHA-256 entry/
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("SCSession evaluation isolation & buffer cap", () => {
  it("builds self-contained evaluation wrapper without exposing ~mcpEval or ~mcpToJson", () => {
    const wrapped = buildEvalWrapper("SinOsc.ar(440);", "eval_1_test");
    assert.doesNotMatch(wrapped, /~mcpEval\b/);
    assert.doesNotMatch(wrapped, /~mcpToJson\b/);
    assert.ok(wrapped.includes("MCP_START_eval_1_test"));
    assert.ok(wrapped.includes("MCP_END_eval_1_test"));
  });

  it("caps unbounded single-line stdout buffer", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-sess-"));
    try {
      writeFileSync(join(tempDir, "dummy"), "");
      const session = new SCSession({
        sclangPath: process.execPath,
        scsynthPath: process.execPath,
        scDir: tempDir,
        version: "test",
        isManaged: false
      });

      const logs: string[] = [];
      session.on("log", (msg: string) => logs.push(msg));

      const bigChunk = Buffer.alloc(1024 * 1024 + 512, "A");
      (session as unknown as { handleStdout: (d: Buffer) => void }).handleStdout(bigChunk);

      assert.ok(logs.some(l => l.includes("stdout buffer exceeded")));
      const internalBuf = (session as unknown as { buffer: string }).buffer;
      assert.ok(internalBuf.length <= 1024 * 1024);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("kills and clears sclang process on startup timeout", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-timeout-"));
    try {
      let dummySclang = process.env["ComSpec"] || "cmd.exe";
      if (process.platform !== "win32") {
        dummySclang = join(tempDir, "fake-sclang.sh");
        writeFileSync(dummySclang, "#!/bin/sh\nsleep 10\n", "utf-8");
        chmodSync(dummySclang, 0o755);
      }

      const session = new SCSession(
        {
          sclangPath: dummySclang,
          scsynthPath: dummySclang,
          scDir: tempDir,
          version: "test",
          isManaged: false
        },
        { startupTimeoutMs: 100 }
      );

      await assert.rejects(() => session.start(), /sclang startup timeout/);
      assert.equal(session.isRunning(), false);
      assert.equal((session as unknown as { sclang: unknown }).sclang, null);
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("supports unrestricted NRT Score and cached buffers in buildRenderScript", () => {
    const script = buildRenderScript({
      sclangOutPath: "/tmp/out.wav",
      sclangOscPath: "/tmp/nrt.osc",
      sampleRate: 48000,
      headerFormat: "wav",
      sampleFormat: "int24",
      channels: 2,
      duration: 5,
      renderMode: "auto",
      escapedCode: "Score([[0.0, [\\\\s_new, \\\\kick, 1000]]]);",
      memSize: 65536,
      numWireBufs: 512
    });

    assert.ok(script.includes("Score.recordNRT("));
    assert.ok(script.includes("if (buf.path.notNil)"));
    assert.ok(!script.includes("validateScoreMsgs"));
    assert.ok(!script.includes("~mcpAuthorizedBufferPaths"));
  });

  it("uses an unpredictable private temporary directory when home config path is unwritable", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-fallback-"));
    try {
      const blockingFile = join(tempRoot, "not-a-dir");
      writeFileSync(blockingFile, "x", "utf-8");
      const fallbackParent = join(tempRoot, "tmp");
      mkdirSync(fallbackParent, { recursive: true });

      const first = prepareManagedSessionDirs(blockingFile, fallbackParent);
      const second = prepareManagedSessionDirs(blockingFile, fallbackParent);

      assert.ok(first.tempFallbackDir);
      assert.ok(second.tempFallbackDir);
      assert.notEqual(first.tempFallbackDir, second.tempFallbackDir);
      assert.notEqual(first.tempFallbackDir, join(fallbackParent, "supercollider-mcp"));
      assert.equal(existsSync(first.managedConfPath), true);
      assert.equal(existsSync(first.synthDefDir), true);

      const oscFallback = prepareOscTempFilePath(blockingFile, fallbackParent);
      assert.ok(oscFallback.cleanupDir);
      assert.ok(oscFallback.oscFilePath.startsWith(oscFallback.cleanupDir));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("serializes concurrent getOrCreateSession calls on the session lifecycle queue", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-serial-"));
    try {
      const dummyBin = join(tempRoot, "missing-sclang");
      const runtime = {
        sclangPath: dummyBin,
        scsynthPath: dummyBin,
        scDir: tempRoot,
        version: "test",
        isManaged: false
      };

      const results = await Promise.allSettled([
        getOrCreateSession(runtime, { startupTimeoutMs: 100 }),
        getOrCreateSession(runtime, { startupTimeoutMs: 100 })
      ]);
      assert.equal(results[0]!.status, "rejected");
      assert.equal(results[1]!.status, "rejected");
      await shutdownGlobalSession();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("validates audio device names against shell injection across helper, startup code, and setAudioDevices", async () => {
    for (const valid of [
      "MME : Speakers (Realtek(R) Audio)",
      "ASIO : Focusrite USB ASIO",
      "hw:0,0",
      "BlackHole 2ch",
      "default",
      "0"
    ]) {
      assert.equal(assertSafeAudioDeviceName(valid), valid);
    }

    for (const bad of [
      `"; calc.exe; #`,
      `" & whoami & "`,
      "$(whoami)",
      "`id`",
      "%COMSPEC%",
      "foo\\bar",
      "dev\nline",
      ""
    ]) {
      assert.throws(() => assertSafeAudioDeviceName(bad), /Security policy blocked|cannot be empty/);
    }

    assert.throws(
      () =>
        buildStartupCode({
          sclangPath: "sclang",
          scsynthPath: "scsynth",
          scDir: "/tmp/sc",
          device: `"; id; #`
        }),
      /Security policy blocked device/
    );

    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-dev-"));
    try {
      const session = new SCSession({
        sclangPath: process.execPath,
        scsynthPath: process.execPath,
        scDir: tempDir,
        version: "test",
        isManaged: false
      });
      await assert.rejects(
        () => session.setAudioDevices({ outDevice: `" & calc.exe & "` }),
        /Security policy blocked setOutDevice/
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("leaves Event.default eventTypes intact on startup and caps realtime render duration", async () => {
    const startup = buildStartupCode({
      sclangPath: "sclang",
      scsynthPath: "scsynth",
      scDir: "/tmp/sc"
    });
    assert.ok(!startup.includes("Event.removeEventType(k)"));
    assert.ok(!startup.includes("~mcpAuthorizedBufferPaths"));

    const script = buildRenderScript({
      sclangOutPath: "/tmp/out.wav",
      sclangOscPath: "/tmp/nrt.osc",
      sampleRate: 48000,
      headerFormat: "wav",
      sampleFormat: "int24",
      channels: 2,
      duration: 600,
      renderMode: "auto",
      escapedCode: "SinOsc.ar(440);",
      memSize: 65536,
      numWireBufs: 512
    });
    assert.ok(script.includes(`if (dur > ${MAX_REALTIME_RENDER_SECONDS})`));

    // getVersion / child env builder strips secrets even when called without synthDefDir
    const prevKey = process.env["OPENAI_API_KEY"];
    try {
      process.env["OPENAI_API_KEY"] = "sk-should-not-leak";
      const minimalEnv = buildSafeChildEnv();
      assert.equal(minimalEnv["OPENAI_API_KEY"], undefined);
      assert.equal(minimalEnv["SC_SYNTHDEF_DIR"], undefined);
    } finally {
      if (prevKey === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevKey;
    }

    // LOAD_AUDIO_BUFFER_SCHEMA bounds channels array length to 128
    assert.equal(
      OBSERVABILITY_SCHEMAS.LOAD_AUDIO_BUFFER_SCHEMA.safeParse({
        filePath: "sample.wav",
        channels: Array.from({ length: 128 }, (_, i) => i)
      }).success,
      true
    );
    assert.equal(
      OBSERVABILITY_SCHEMAS.LOAD_AUDIO_BUFFER_SCHEMA.safeParse({
        filePath: "sample.wav",
        channels: Array.from({ length: 129 }, () => 0)
      }).success,
      false
    );

    // playScdFile rejects oversized .scd files and oversized cumulative @include graphs
    const tempWorkspace = mkdtempSync(join(tmpdir(), "sc-mcp-scdcap-"));
    const prevWorkspace = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    try {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempWorkspace;
      writeFileSync(join(tempWorkspace, "huge.scd"), "a".repeat(1024 * 1024 + 1));
      await assert.rejects(
        () => playScdFile({ filePath: "huge.scd", stopPrevious: false }),
        /exceeding size limit/
      );

      writeFileSync(join(tempWorkspace, "inc1.scd"), "b".repeat(800 * 1024));
      writeFileSync(join(tempWorkspace, "inc2.scd"), "c".repeat(800 * 1024));
      writeFileSync(join(tempWorkspace, "inc3.scd"), "d".repeat(800 * 1024));
      writeFileSync(
        join(tempWorkspace, "main.scd"),
        `// @include "inc1.scd"\n// @include "inc2.scd"\n// @include "inc3.scd"\nSinOsc.ar(440);`
      );
      await assert.rejects(
        () => playScdFile({ filePath: "main.scd", stopPrevious: false }),
        /cumulative expanded \.scd size/
      );
    } finally {
      if (prevWorkspace === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWorkspace;
      rmSync(tempWorkspace, { recursive: true, force: true });
    }

    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-rtcap-"));
    try {
      const session = new SCSession({
        sclangPath: process.execPath,
        scsynthPath: process.execPath,
        scDir: tempDir,
        version: "test",
        isManaged: false
      });
      assert.rejects(
        () =>
          session.renderAudioFile({
            code: "SinOsc.ar(440);",
            outputPath: "out.wav",
            duration: MAX_REALTIME_RENDER_SECONDS + 1,
            renderMode: "realtime"
          }),
        /realtime recording is capped/
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces case-insensitive allowRoot: false on Windows, shared archive-name checks, pre-copy dir limits, and shutdown killProcessTree", async () => {
    // LOW-4: case-varied workspace root path must still be blocked when allowRoot is false
    const tempWs = mkdtempSync(join(tmpdir(), "sc-mcp-rootcase-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    try {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempWs;
      assert.throws(
        () => resolveSafeWorkspacePath(tempWs, { allowRoot: false }),
        /workspace root directory itself/
      );
      if (process.platform === "win32") {
        const flipped = tempWs.replace(/[A-Za-z]/, ch =>
          ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase()
        );
        assert.notEqual(flipped, tempWs);
        assert.throws(
          () => resolveSafeWorkspacePath(flipped, { allowRoot: false }),
          /workspace root directory itself/
        );
        assert.equal(resolveSafeWorkspacePath(flipped, { allowRoot: true }).relativePath, "");
      }
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempWs, { recursive: true, force: true });
    }

    // INFO-1: extractSafeArchiveName validates dot segments, repo prefix, and sc3-plugins extensions
    const sc3Opts = {
      allowedRepoPrefix: "/supercollider/sc3-plugins/",
      allowedExtensionsByPlatform: {
        windows: /\.zip$/i,
        macos: /\.zip$/i,
        linux: /\.(zip|tar\.(xz|gz))$/i
      }
    };
    assert.equal(
      extractSafeArchiveName(
        "https://github.com/supercollider/sc3-plugins/releases/download/Version-3.13.0/sc3-plugins-3.13.0-Windows-64bit.zip",
        "windows",
        sc3Opts
      ),
      "sc3-plugins-3.13.0-Windows-64bit.zip"
    );
    assert.throws(
      () =>
        extractSafeArchiveName(
          "https://github.com/supercollider/sc3-plugins/releases/download/Version-3.13.0/bad$name.zip",
          "windows",
          sc3Opts
        ),
      /Unsafe archive filename/
    );
    assert.throws(
      () =>
        extractSafeArchiveName(
          "https://github.com/supercollider/sc3-plugins/releases/download/Version-3.13.0/..",
          "windows",
          sc3Opts
        ),
      /Unexpected archive extension/
    );
    assert.throws(
      () =>
        extractSafeArchiveName(
          "https://github.com/supercollider/sc3-plugins/releases/download/Version-3.13.0/sc3-plugins.dmg",
          "macos",
          sc3Opts
        ),
      /Unexpected archive extension/
    );

    // LOW-2: assertDirectorySizeWithinLimit rejects oversized directories prior to copy
    const sizeDir = mkdtempSync(join(tmpdir(), "sc-mcp-dircap-"));
    try {
      writeFileSync(join(sizeDir, "payload.bin"), Buffer.alloc(1025, 0x41));
      assert.throws(
        () => assertDirectorySizeWithinLimit(sizeDir, 1024),
        /exceeding uncompressed size limit/
      );
    } finally {
      rmSync(sizeDir, { recursive: true, force: true });
    }

    // LOW-3: shutdown() must invoke killProcessTree when SIGTERM sets proc.killed=true without exiting
    const scDir = mkdtempSync(join(tmpdir(), "sc-mcp-shutdown-"));
    try {
      const session = new SCSession({
        sclangPath: process.execPath,
        scsynthPath: process.execPath,
        scDir,
        version: "test",
        isManaged: false
      });

      const stubbornSignals: string[] = [];
      const stubbornProc = {
        pid: undefined,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: {
          writable: true,
          write: () => true
        },
        kill: (sig?: NodeJS.Signals | number) => {
          stubbornProc.killed = true;
          stubbornSignals.push(String(sig ?? "SIGTERM"));
          return true;
        }
      };
      (session as unknown as { sclang: unknown }).sclang = stubbornProc;
      await session.shutdown();
      assert.deepEqual(stubbornSignals, ["SIGTERM", "SIGKILL"]);

      const cleanSignals: string[] = [];
      const cleanProc = {
        pid: undefined,
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: {
          writable: true,
          write: () => {
            cleanProc.exitCode = 0;
            return true;
          }
        },
        kill: (sig?: NodeJS.Signals | number) => {
          cleanProc.killed = true;
          cleanSignals.push(String(sig ?? "SIGTERM"));
          return true;
        }
      };
      (session as unknown as { sclang: unknown }).sclang = cleanProc;
      await session.shutdown();
      assert.deepEqual(cleanSignals, []);
    } finally {
      rmSync(scDir, { recursive: true, force: true });
    }
  });

  it("falls back to workspace root for missing valid @include paths", async () => {
    const tempWs = mkdtempSync(join(tmpdir(), "sc-mcp-incfallback-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    try {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempWs;
      mkdirSync(join(tempWs, "songs"), { recursive: true });
      mkdirSync(join(tempWs, "shared"), { recursive: true });
      writeFileSync(join(tempWs, "shared", "helper.scd"), `// @include "missing-leaf.scd"\nSinOsc.ar(220);`);
      writeFileSync(join(tempWs, "songs", "track.scd"), `// @include "shared/helper.scd"\nSinOsc.ar(440);`);

      await assert.rejects(
        () => playScdFile({ filePath: "songs/track.scd", stopPrevious: false }),
        /Included \.scd file not found: .*missing-leaf\.scd/
      );
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempWs, { recursive: true, force: true });
    }
  });

  it("fails closed when relative @include encounters an escaping symlink despite root fallback existing", async (t) => {
    const tempWs = mkdtempSync(join(tmpdir(), "sc-mcp-incsym-"));
    const tempOut = mkdtempSync(join(tmpdir(), "sc-mcp-incout-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    try {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempWs;
      mkdirSync(join(tempWs, "songs"), { recursive: true });
      mkdirSync(join(tempWs, "shared"), { recursive: true });
      writeFileSync(join(tempWs, "shared", "helper.scd"), `SinOsc.ar(220);`);
      writeFileSync(join(tempWs, "songs", "track.scd"), `// @include "shared/helper.scd"\nSinOsc.ar(440);`);

      const linkPath = join(tempWs, "songs", "shared");
      try {
        symlinkSync(tempOut, linkPath, process.platform === "win32" ? "junction" : "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip("Symlink/junction creation not permitted in this sandbox environment");
          return;
        }
        throw err;
      }

      await assert.rejects(
        () => playScdFile({ filePath: "songs/track.scd", stopPrevious: false }),
        /Access denied/
      );
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempWs, { recursive: true, force: true });
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it("parses @include lines in linear time without ReDoS backtracking", async () => {
    const tempWs = mkdtempSync(join(tmpdir(), "sc-mcp-redos-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    try {
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempWs;
      const adversarialLine = `// @include "a.scd"${" ".repeat(200_000)}x`;
      writeFileSync(
        join(tempWs, "redos.scd"),
        `${adversarialLine}\n// @include "missing-leaf.scd"\nSinOsc.ar(440);`
      );
      const startMs = Date.now();
      await assert.rejects(
        () => playScdFile({ filePath: "redos.scd", stopPrevious: false }),
        /Included \.scd file not found/
      );
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 1000, `Expected linear-time @include scan, took ${elapsedMs}ms`);
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempWs, { recursive: true, force: true });
    }
  });

  it("rejects pre-existing symlinks in extractZipArchive before creating parent directories", async (t) => {
    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-zipsym-"));
    try {
      const outside = join(tempDir, "outside");
      const dest = join(tempDir, "dest");
      mkdirSync(outside, { recursive: true });
      mkdirSync(dest, { recursive: true });
      try {
        symlinkSync(outside, join(dest, "sub"), process.platform === "win32" ? "junction" : "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          t.skip("Symlink/junction creation not permitted in this sandbox environment");
          return;
        }
        throw err;
      }

      const payload = Buffer.from("hi");
      const compressed = deflateRawSync(payload);
      const crc = nodeCrc32(payload) >>> 0;
      const nameBuf = Buffer.from("sub/newdir/file.txt", "utf-8");

      const lfh = Buffer.alloc(30 + nameBuf.length, 0);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(8, 8);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(compressed.length, 18);
      lfh.writeUInt32LE(payload.length, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(lfh, 30);

      const cdStart = lfh.length + compressed.length;
      const cd = Buffer.alloc(46 + nameBuf.length, 0);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(compressed.length, 20);
      cd.writeUInt32LE(payload.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      nameBuf.copy(cd, 46);

      const eocd = Buffer.alloc(22, 0);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdStart, 16);

      const zipPath = join(tempDir, "sym.zip");
      writeFileSync(zipPath, Buffer.concat([lfh, compressed, cd, eocd]));
      await assert.rejects(() => extractZipArchive(zipPath, dest), /existing symlink/);
      assert.equal(existsSync(join(outside, "newdir")), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
