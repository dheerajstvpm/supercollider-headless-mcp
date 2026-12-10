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
  assertSafeAudioDeviceName,
  assertSafeSclangCode,
  getAllowedScoreCommands,
  getAllowedSclangSymbols,
  stripSclangComments,
  setSessionSecurityCapabilities
} from "../dist/utils/sclangSecurity.js";
import {
  validateGitHubAssetUrl,
  parseSha256FromText,
  verifyArchiveIntegrity,
  validateTarEntries,
  validateTarVerboseEntries,
  validateZipEntries
} from "../dist/runtime/provisioner.js";
import { createScdFile, updateScdFile } from "../dist/tools/scdFiles.js";
import { manageExtensions } from "../dist/tools/extensions.js";
import {
  SCSession,
  MAX_REALTIME_RENDER_SECONDS,
  buildSafeChildEnv,
  buildStartupCode,
  buildEvalWrapper,
  buildRenderScript,
  prepareManagedSessionDirs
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

  it("blocks createScdFile and updateScdFile even with autoPlay=false when code is unsafe", async () => {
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

      await assert.rejects(
        () =>
          createScdFile({
            filePath: "bad_noplay.scd",
            code: `"whoami".unixCmd;`,
            autoPlay: false,
            overwrite: false
          }),
        /Security policy blocked/
      );
      assert.equal(existsSync(join(tempRoot, "bad_noplay.scd")), false);

      await createScdFile({
        filePath: "good.scd",
        code: "SinOsc.ar(440);",
        autoPlay: false,
        overwrite: false
      });
      await assert.rejects(
        () =>
          updateScdFile({
            filePath: "good.scd",
            updatedCode: `("Pi" ++ "pe").asSymbol.asClass.new("id", "r");`,
            autoPlay: false
          }),
        /Security policy blocked/
      );
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("blocks lexical desync via $ char literals, unterminated literals, dynamic class lookup, aliasing, and unblocked primitives", () => {
    const bypassSnippets = [
      `$"; " /* "; "whoami".unixCmd; " */ "; $";`,
      `$"; " // "; "whoami".unixCmd;`,
      `$'; ' /* '; "whoami".unixCmd; ' */ '; $';`,
      `var s = "unterminated;`,
      `var s = 'unterminated;`,
      `/* unterminated comment`,
      `("Pi" ++ "pe").asSymbol.asClass.new("whoami", "r");`,
      `("Fi" ++ "le").asSymbol.asClass.new("/etc/passwd", "r");`,
      `Class.allClasses;`,
      `Server.program = "/bin/sh";`,
      `var srv = Server; srv.program = "/bin/sh";`,
      `SoundFile.openRead("/etc/passwd");`,
      `Buffer.read(s, "/etc/passwd");`,
      `b.write("/tmp/out.wav");`,
      `"SECRET".getenv;`,
      `var m = Main; m.open("/etc/passwd");`,
      `var p = Platform; p.killAll;`,
      `"/tmp/evil.scd".load;`,
      `obj.writeArchive("/tmp/a");`,
      `~mcpEval.value("(\"id\"." ++ "unix" ++ "Cmd)", "1");`,
      `~mcpToJson = { "pwn" };`,
      `~mcpSetLimiter.value(false, 1.0);`,
      `topEnvironment[\\mcpEval].value("1");`,
      `program_(Server, "/bin/sh");`,
      `load("/tmp/evil.scd");`,
      `read(Buffer, s, "/etc/passwd");`,
      `allocRead(Buffer, s, "/etc/passwd");`,
      `write(buf, "/tmp/out.wav");`,
      `open(Main, "/etc/passwd");`,
      `"calc.exe".openOS;`,
      `openOS("calc.exe");`,
      `s.sendMsg(\\b_write, 0, "/tmp/pwn.wav", "wav", "int16", -1, 0, 0);`,
      `s.sendMsg(\\b_allocRead, 0, "/etc/passwd");`,
      `s.sendMsg(\\d_load, "/tmp/evil.scsyndef");`,
      `s.addr.sendMsg("/test");`,
      `sendMsg(s, "/test");`,
      `s.record("/tmp/outside.wav", duration: 0.1);`,
      `Recorder(s).record("/tmp/outside.wav");`,
      `record(s, "/tmp/outside.wav");`,
      `SynthDef(\\evil, { Out.ar(0, SinOsc.ar) }).store(\\global, "/tmp/outside");`,
      `History.saveCS("/tmp/evil.scd");`,
      `History.loadCS("/etc/passwd");`,
      `"/etc/passwd".parseYAMLFile;`,
      `"/tmp/secrets.json".parseJSONFile;`,
      `SCDoc.parseFileFull("/etc/passwd");`,
      `"whoami".runInTerminal;`,
      `"whoami".superPerform(\\unixCmd);`,
      `"whoami".superPerformList(\\unixCmd, []);`,
      `currentEnvironment[\\mcpSetLimiter].value(false, 1.0);`,
      `Score([[0.0, [\\s_new, \\kick, 1000]]]).play;`,
      `Message("whoami", ("unix" ++ "Cmd").asSymbol).value;`,
      `MethodQuote(("unix" ++ "Cmd").asSymbol).value("whoami");`,
      `("unix" ++ "Cmd").asSymbol.applyTo("whoami");`,
      `"whoami".performArgs(("unix" ++ "Cmd").asSymbol);`,
      `"whoami".superPerformArgs(("unix" ++ "Cmd").asSymbol);`,
      `multiChannelPerform("whoami", ("unix" ++ "Cmd").asSymbol);`,
      `{}.functionPerformList(\\value, []);`,
      `"whoami".prUnixCmd;`,
      `Platform.clearMetadata("foo");`,
      `Platform.killProcessByID(1234);`,
      `"/tmp/evil".mkdir;`,
      `"/*".pathMatch;`,
      `"~/.ssh".realPath;`,
      `"foo".absolutePath;`,
      `obj.writeTextArchive("/tmp/a");`,
      `Object.readTextArchive("/tmp/evil.scd");`,
      `obj.writeBinaryArchive("/tmp/a");`,
      `Object.readBinaryArchive("/tmp/a");`,
      `"Vowel".include;`,
      `"Vowel".exclude;`,
      `1.class.nextclass;`,
      `thisMethod.ownerClass;`,
      `"a".class.methods;`,
      `1.instVarAt(0);`,
      `1.slotPut(0, 0);`,
      `1.getBackTrace;`,
      `("mcp" ++ "Limiter").asSymbol.envirGet;`,
      `("mcp" ++ "Ready").asSymbol.envirPut(false);`,
      `1.prHalt;`,
      `1.crash;`,
      `0.exit;`,
      `exit(0);`,
      `s.quit;`,
      `quit(s);`,
      `s.loadDirectory("/tmp/evil");`,
      `Buffer.alloc(s, 1024, 1).path_("/etc/passwd");`,
      `b.path = "/etc/passwd";`,
      `path_(b, "/etc/passwd");`,
      `s.cachedBuffersDo({ |b| b });`,
      `Score([[0.0, [\\s_new, \\kick, 1000]]]).saveToFile("/tmp/evil.txt");`,
      `Score([[0.0, [\\s_new, \\kick, 1000]]]).writeOSCFile("/tmp/evil.osc");`,
      `Score.writeFromFile("/etc/passwd", "/tmp/evil.osc");`,
      `Score.recordNRTThen([], "/tmp/a.osc", "/tmp/a.wav");`,
      `ObjectTable.put(1, "whoami"); ObjectTable.objPerform(1, ("unix" ++ "Cmd").asSymbol);`,
      `["whoami"].performInPlace(("unix" ++ "Cmd").asSymbol, 0, 0, []);`,
      `Git(".").git(["&& whoami"]);`,
      `"calc.exe".openDocument;`,
      `"https://example.com".openHTMLFile;`,
      `SCDocHTMLRenderer.renderToFile("/tmp/evil.html", nil, nil);`,
      `Library.write;`,
      `Library.read;`,
      `s.options.bindAddress = "127.0.0.1; id";`,
      `s.options.ugenPluginsPath = "/tmp/evil";`,
      `s.options.restrictedPath = "/tmp/evil";`,
      `s.options.device = "\"; id; #";`,
      `s.reboot;`,
      `s.boot;`,
      `Server.new(\\evil);`,
      `Server(\\evil);`,
      `(type: \\allocWrite, path: "/tmp/pwn.wav", numFrames: 1024, numChannels: 1).play;`,
      `(type: \\allocRead, path: "/etc/passwd").play;`,
      `(type: \\setProperties, receiver: Server, args: [\\program], program: "/bin/sh").play;`,
      `(type: \\cue, path: "/etc/passwd").play;`,
      `(type: \\load, filename: "/etc/passwd").play;`,
      `(type: \\read, filename: "/etc/passwd").play;`,
      `Pbind(\\type, \\cue, \\path, "/etc/passwd").play;`,
      `(type: \\midi, midiout: "whoami", midiEventFunctions: IdentityDictionary.new).play;`,
      `Main.openUDPPort(57120);`
    ];

    for (const snippet of bypassSnippets) {
      assert.throws(() => assertSafeSclangCode(snippet), /Security policy blocked/, `Expected block for: ${snippet}`);
    }

    assert.doesNotThrow(
      () => assertSafeSclangCode(`Score([[0.0, [\\s_new, \\kick, 1000]]]);`, "export_wav", { allowScore: true })
    );
    assert.throws(
      () => assertSafeSclangCode(`Score([[0.0, [\\s_new, \\kick, 1000]]]).play;`, "export_wav", { allowScore: true }),
      /Security policy blocked/
    );
    assert.throws(
      () => assertSafeSclangCode(`Score([[0.0, [\\s_new, \\kick, 1000]]]).saveToFile("/tmp/pwn.txt");`, "export_wav", { allowScore: true }),
      /Security policy blocked/
    );
    assert.throws(
      () => assertSafeSclangCode(`Score([[0.0, [\\s_new, \\kick, 1000]]]).writeOSCFile("/tmp/pwn.osc");`, "export_wav", { allowScore: true }),
      /Security policy blocked/
    );
    assert.throws(
      () => assertSafeSclangCode(`Score.writeFromFile("/etc/passwd", "/tmp/pwn.osc");`, "export_wav", { allowScore: true }),
      /Security policy blocked/
    );

    assert.throws(
      () => assertSafeSclangCode(`s.sendMsg(\\b_write, 0, "/tmp/pwn.wav");`, "test", { allowOSC: true }),
      /Security policy blocked/
    );
    assert.throws(
      () => assertSafeSclangCode(`s.sendMsg(\\d_load, "/tmp/evil.scsyndef");`, "test", { allowOSC: true }),
      /Security policy blocked/
    );

    const safeSnippets = [
      `var c = $"; var q = $'; var b = $\\"; SinOsc.ar(440);`,
      `SynthDef(\\midiLead, { |out=0, freq=440, program=0, open=0, load=0, record=0, store=0, include=0, mkdir=0, methods=0, exit=0, quit=0, path=0, boot=0, device=0, protocol=0, read=0, write=0| Out.ar(out, SinOsc.ar(freq)); }).add;`,
      `if (buf.path == "kick.wav") { buf.bufnum };`,
      `s.waitForBoot({ s.sync; Server.default.sampleRate; });`,
      `~waveBuf = Buffer.alloc(s, 1024, 1); ~waveBuf.sine1([1, 0.5], true, true, true);`,
      `PlayBuf.ar(2, ~mcpBuffers[\\kick], 1.0, doneAction: 2);`,
      `~mcpMidiOut[\\default].noteOn(0, 60, 100);`
    ];

    for (const snippet of safeSnippets) {
      assert.doesNotThrow(() => assertSafeSclangCode(snippet), `Expected allow for: ${snippet}`);
    }
  });
});

describe("capability escalation and env isolation", () => {
  afterEach(() => {
    setSessionSecurityCapabilities({});
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_OSC"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_HID"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
  });

  it("blocks manage_extensions Quarks/LanguageConfig actions unless quarks capability is authorized", async () => {
    await assert.rejects(
      () => manageExtensions({ action: "add_include_path", path: ".", requireChecksum: false, force: false, recompile: false }),
      /Security policy blocked/
    );
    await assert.rejects(
      () => manageExtensions({ action: "install_quark", quarkName: "Vowel", requireChecksum: false, force: false, recompile: false }),
      /Security policy blocked/
    );
    await assert.rejects(
      () => manageExtensions({ action: "install_sc3_plugins", requireChecksum: true, force: false, recompile: false }),
      /Security policy blocked/
    );
    await assert.rejects(
      () => manageExtensions({ action: "uninstall_sc3_plugins", requireChecksum: true, force: false, recompile: false }),
      /Security policy blocked/
    );
  });

  it("blocks setup_engine tool-level capability escalation when host env flags are unset", async () => {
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

      for (const flag of ["allowOSC", "allowQuarks", "allowHID"]) {
        const res = await rpc("tools/call", { name: "setup_engine", arguments: { [flag]: true } });
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /Security policy blocked setup_engine/);
      }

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

    assert.doesNotThrow(() =>
      validateTarVerboseEntries("lrwxrwxrwx 0/0 0 2024-01-01 00:00 SuperCollider/lib/libfoo.so -> libfoo.so.1\n")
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
  });

  it("validates zip entries against path traversal, absolute paths, and symlinks", () => {
    const buildZipBuffer = (entries: Array<{ name: string; hostOs?: number; externalAttrs?: number }>) => {
      const cdChunks: Buffer[] = [];
      for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, "utf-8");
        const hdr = Buffer.alloc(46 + nameBuf.length, 0);
        hdr.writeUInt32LE(0x02014b50, 0);
        hdr.writeUInt16LE(((entry.hostOs ?? 0) << 8) | 20, 4);
        hdr.writeUInt16LE(20, 6);
        hdr.writeUInt16LE(nameBuf.length, 28);
        hdr.writeUInt32LE(entry.externalAttrs ?? 0, 38);
        nameBuf.copy(hdr, 46);
        cdChunks.push(hdr);
      }
      const cd = Buffer.concat(cdChunks);
      const eocd = Buffer.alloc(22, 0);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(0, 16);
      return Buffer.concat([cd, eocd]);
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

  it("enforces NRT Score OSC command allowlist and fails closed on auto mode", () => {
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
      numWireBufs: 512,
      enforceSafeScore: true
    });

    assert.ok(script.includes("var enforceSafeScore = true;"));
    assert.ok(script.includes("validateScoreMsgs.value(userResult.score);"));
    assert.ok(script.includes("validateScoreMsgs.value(patScore.score);"));
    assert.ok(script.includes("validateScoreMsg.value(arg, depth + 1);"));
    assert.ok(script.includes("arg.isKindOf(RawArray)"));
    assert.ok(script.includes("msg[1].isKindOf(Int8Array).not"));
    assert.ok(script.includes("SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"));
    assert.ok(script.includes("~mcpAuthorizedBufferPaths[buf.bufnum] == buf.path"));
    assert.ok(script.includes('errMsg.contains("Security policy blocked")'));
    assert.ok(!script.includes("allowedScoreCmds = IdentitySet[\n  \\b_write"));

    const extendedScript = buildRenderScript({
      sclangOutPath: "/tmp/out.wav",
      sclangOscPath: "/tmp/nrt.osc",
      sampleRate: 48000,
      headerFormat: "wav",
      sampleFormat: "int24",
      channels: 2,
      duration: 5,
      renderMode: "auto",
      escapedCode: "Score([]);",
      memSize: 65536,
      numWireBufs: 512,
      enforceSafeScore: true,
      extraAllowedScoreCmds: ["/b_read", "d_load"]
    });
    assert.ok(extendedScript.includes("\\b_read, \\d_load"));
  });

  it("supports scoped host allowlists and clear opt-in guidance for sclang symbols and Score commands", async () => {
    const prevSymbols = process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"];
    const prevScoreCmds = process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"];
    const prevQuarks = process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"];
    const prevReqChecksum = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];

    try {
      assert.throws(
        () => assertSafeSclangCode(`myObj.read("x");`),
        /SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS/
      );
      assert.throws(
        () => assertSafeSclangCode(`Quarks.install("Vowel");`),
        /SUPERCOLLIDER_MCP_ALLOW_QUARKS=true.*allowQuarks: true/
      );

      process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"] = "read";
      assert.deepEqual([...getAllowedSclangSymbols()], ["read"]);
      assert.doesNotThrow(() => assertSafeSclangCode(`myObj.read("x");`));
      assert.throws(() => assertSafeSclangCode(`myObj.write("x");`), /Security policy blocked/);
      assert.throws(() => assertSafeSclangCode(`"id".unixCmd;`), /Security policy blocked/);

      process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"] = "bad;token";
      assert.throws(() => getAllowedSclangSymbols(), /Invalid symbol/);

      process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"] = "/b_read, d_load";
      assert.deepEqual(getAllowedScoreCommands(), ["b_read", "d_load"]);

      process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"] = "bad cmd!";
      assert.throws(() => getAllowedScoreCommands(), /Invalid OSC command/);

      process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"] = "true";
      delete process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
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
    } finally {
      if (prevSymbols === undefined) delete process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"];
      else process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"] = prevSymbols;
      if (prevScoreCmds === undefined) delete process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"];
      else process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"] = prevScoreCmds;
      if (prevQuarks === undefined) delete process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"];
      else process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"] = prevQuarks;
      if (prevReqChecksum === undefined) delete process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"];
      else process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"] = prevReqChecksum;
    }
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
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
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

  it("hardens Event.default eventTypes on startup and caps realtime render duration", async () => {
    const prevUnsafe = process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
    try {
      const startup = buildStartupCode({
        sclangPath: "sclang",
        scsynthPath: "scsynth",
        scDir: "/tmp/sc"
      });
      assert.ok(startup.includes("Event.removeEventType(k)"));
      assert.ok(startup.includes("midiout.isKindOf(MIDIOut).not"));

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
        numWireBufs: 512,
        enforceSafeScore: true
      });
      assert.ok(script.includes(`if (dur > ${MAX_REALTIME_RENDER_SECONDS})`));

      const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-rtcap-"));
      try {
        const session = new SCSession({
          sclangPath: process.execPath,
          scsynthPath: process.execPath,
          scDir: tempDir,
          version: "test",
          isManaged: false
        });
        await assert.rejects(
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
    } finally {
      if (prevUnsafe === undefined) delete process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"];
      else process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"] = prevUnsafe;
    }
  });
});
