import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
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
  assertSafeSclangCode,
  stripSclangComments
} from "../dist/utils/sclangSecurity.js";
import {
  validateGitHubAssetUrl,
  parseSha256FromText,
  verifyArchiveIntegrity,
  validateTarEntries
} from "../dist/runtime/provisioner.js";
import { createScdFile } from "../dist/tools/scdFiles.js";
import { SCSession } from "../dist/engine/scSession.js";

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

describe("sclangSecurity", () => {
  let prevAllowUnsafe: string | undefined;

  beforeEach(() => {
    prevAllowUnsafe = process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
  });

  afterEach(() => {
    if (prevAllowUnsafe === undefined) {
      delete process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
    } else {
      process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"] = prevAllowUnsafe;
    }
  });

  it("allows normal SynthDef, Pdef, and comment text", () => {
    const safeCode = `
      // File comment: perform smooth filter sweep without compile issues
      /* Nested /* NetAddr File unixCmd */ comment */
      s.sync;
      SynthDef(\\warmPad, { |out=0, freq=220, amp=0.2, gate=1, file=0|
        var sig = Saw.ar(freq) * amp;
        var env = EnvGen.kr(Env.adsr(0.1, 0.2, 0.7, 0.5), gate, doneAction: 2);
        Out.ar(out, Pan2.ar(RLPF.ar(sig, 1200, 0.4), 0, env));
      }).add;
      Pdef(\\pad, Pbind(\\instrument, \\warmPad, \\degree, Pseq([0, 2, 4], inf))).play;
    `;
    assert.doesNotThrow(() => assertSafeSclangCode(safeCode));
  });

  it("strips nested sclang comments while preserving strings", () => {
    const stripped = stripSclangComments(`"http://example.com" // comment\n/* a /* b */ c */ x`);
    assert.ok(stripped.includes(`"http://example.com"`));
    assert.ok(!stripped.includes("comment"));
    assert.ok(!stripped.includes("b"));
    assert.ok(stripped.includes("x"));
  });

  it("blocks OS execution, file I/O, network, and dynamic eval/reflection", () => {
    const dangerousSnippets = [
      `"whoami".unixCmd;`,
      `systemCmd("id");`,
      `Pipe("ls", "r");`,
      `File("/etc/passwd", "r").readAllString;`,
      `NetAddr("127.0.0.1", 57120).sendMsg("/test");`,
      `"1 + 1".interpret;`,
      `"1 + 1".compile.value;`,
      `"whoami".perform(\\unixCmd);`,
      `perform("whoami", \\unixCmd);`,
      `thisProcess.interpreter.interpret("1");`,
      `Score.recordNRT([], "/tmp/a.osc", "/tmp/a.wav");`,
      `SynthDef(\\x, { Out.ar(0, SinOsc.ar) }).writeDefFile("/tmp");`,
      `LanguageConfig.addIncludePath("/tmp");`
    ];

    for (const snippet of dangerousSnippets) {
      assert.throws(() => assertSafeSclangCode(snippet), /Security policy blocked/);
    }
  });

  it("permits unsafe code only when SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true", () => {
    process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"] = "true";
    assert.doesNotThrow(() => assertSafeSclangCode(`"echo ok".unixCmd;`));
  });

  it("blocks createScdFile with autoPlay=true when code is unsafe", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-scd-"));
    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = tempRoot;
    try {
      await assert.rejects(
        () =>
          createScdFile({
            filePath: "bad.scd",
            code: `"whoami".unixCmd;`,
            autoPlay: true,
            overwrite: false
          }),
        /Security policy blocked/
      );
      assert.equal(existsSync(join(tempRoot, "bad.scd")), false);
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempRoot, { recursive: true, force: true });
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

  it("validates tar entries against path traversal", () => {
    assert.doesNotThrow(() => validateTarEntries("SuperCollider/\nSuperCollider/bin/sclang\n"));
    assert.throws(() => validateTarEntries("/etc/passwd\n"), /absolute path/);
    assert.throws(() => validateTarEntries("SuperCollider/../../etc/passwd\n"), /path traversal/);
  });

  it("fails closed when checksum asset download fails or mismatches", async () => {
    const payload = Buffer.from("fake-archive-bytes");
    const expectedHex = createHash("sha256").update(payload).digest("hex");

    assert.equal(parseSha256FromText(`${expectedHex}  SuperCollider.zip\n`, "SuperCollider.zip"), expectedHex);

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

    const origFetch = globalThis.fetch;
    try {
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

describe("SCSession buffer cap", () => {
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
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("kills and clears sclang process on startup timeout", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-timeout-"));
    try {
      const session = new SCSession(
        {
          sclangPath: process.execPath,
          scsynthPath: process.execPath,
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
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
