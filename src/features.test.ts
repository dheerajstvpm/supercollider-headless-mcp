import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  getWorkspaceRoot,
  getWorkspaceRoots,
  listWorkspaceFiles,
  resolveSafeWorkspacePath,
  setClientWorkspaceRoots,
  setClientWorkspaceRootsFromUris
} from "../dist/utils/pathSecurity.js";
import { validateGitHubAssetUrl } from "../dist/runtime/provisioner.js";
import { buildRenderScript, SCSession, shutdownGlobalSession } from "../dist/engine/scSession.js";
import { buildSafePlaybackCode, playScdFile } from "../dist/tools/scdFiles.js";
import { listAudioFiles } from "../dist/tools/observability.js";
import { learnSuperCollider, LEARNING_TOPICS } from "../dist/tools/learning.js";
import { uninstallManagedData } from "../dist/cli/uninstall.js";
// @ts-ignore Plain ESM script outside src/
import { escapeReleaseMentions, formatCommitsAsChangelog } from "../scripts/release-changelog.mjs";
// @ts-ignore Plain ESM script outside src/
import { syncServerJsonVersion } from "../scripts/sync-server-json.mjs";

describe("workspace sample discovery & multi-format paths", () => {
  let tempRoot: string;
  let workspace: string;
  let prevWorkspace: string | undefined;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-feat-"));
    workspace = join(tempRoot, "workspace");
    mkdirSync(join(workspace, "samples", "drums"), { recursive: true });
    mkdirSync(join(workspace, ".git"), { recursive: true });
    writeFileSync(join(workspace, "samples", "drums", "kick.wav"), "RIFF0000");
    writeFileSync(join(workspace, "samples", "pad.aiff"), "FORM0000");
    writeFileSync(join(workspace, ".git", "hidden.wav"), "RIFF0000");
    writeFileSync(join(workspace, "notes.txt"), "hello");
    prevWorkspace = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = workspace;
  });

  afterEach(() => {
    if (prevWorkspace === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWorkspace;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("lists workspace audio files while skipping .git and non-audio files", async () => {
    const res = await listAudioFiles({ directory: ".", maxFiles: 50 });
    assert.equal(res.success, true);
    assert.deepEqual(
      res.files.map(f => f.relativePath),
      ["samples/drums/kick.wav", "samples/pad.aiff"]
    );
  });

  it("validates allowedExtensions for multi-format audio exports", () => {
    const aiff = resolveSafeWorkspacePath("renders/mix.aiff", {
      ensureExtension: ".wav",
      allowedExtensions: [".wav", ".aiff", ".aif", ".caf", ".flac"]
    });
    assert.ok(aiff.relativePath.endsWith("mix.aiff"));

    const defaulted = resolveSafeWorkspacePath("renders/mix", {
      ensureExtension: ".flac",
      allowedExtensions: [".wav", ".aiff", ".aif", ".caf", ".flac"]
    });
    assert.ok(defaulted.relativePath.endsWith("mix.flac"));

    assert.throws(
      () =>
        resolveSafeWorkspacePath("renders/evil.exe", {
          allowedExtensions: [".wav", ".aiff", ".caf", ".flac"]
        }),
      /Invalid file extension/
    );
  });

  it("blocks @include directives that escape the workspace", async () => {
    writeFileSync(
      join(workspace, "escape.scd"),
      `// @include "../../outside.scd"\nSinOsc.ar(440);`
    );
    await assert.rejects(
      () => playScdFile({ filePath: "escape.scd", stopPrevious: false }),
      /Access denied/
    );
  });
});

describe("SCSession log ring buffer & sc3-plugins URL validation", () => {
  it("records stdout and stderr logs and filters by sinceId/limit/clear", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sc-mcp-logs-"));
    try {
      writeFileSync(join(tempDir, "dummy"), "");
      const session = new SCSession({
        sclangPath: process.execPath,
        scsynthPath: process.execPath,
        scDir: tempDir,
        version: "test",
        isManaged: false
      });

      const handleStdout = (session as unknown as { handleStdout: (d: Buffer) => void }).handleStdout.bind(session);
      const handleStderr = (session as unknown as { handleStderr: (d: Buffer) => void }).handleStderr.bind(session);

      handleStdout(Buffer.from("Poll: 440.0\nMCP_BOOT_COMPLETE\nlate 0.012\n"));
      handleStderr(Buffer.from("alloc failed\n"));

      const all = session.getLogs();
      assert.equal(all.entries.length, 3);
      assert.equal(all.entries[0]?.message, "Poll: 440.0");
      assert.equal(all.entries[1]?.message, "late 0.012");
      assert.equal(all.entries[2]?.source, "stderr");

      const sinceFirst = session.getLogs({ sinceId: all.entries[0]!.id });
      assert.equal(sinceFirst.entries.length, 2);

      const cleared = session.getLogs({ limit: 1, clear: true });
      assert.equal(cleared.entries.length, 1);
      assert.equal(session.getLogs().entries.length, 0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("validates sc3-plugins GitHub asset URLs strictly", () => {
    assert.doesNotThrow(() =>
      validateGitHubAssetUrl(
        "https://github.com/supercollider/sc3-plugins/releases/download/Version-3.13.0/sc3-plugins-3.13.0-Windows-64bit.zip",
        "/supercollider/sc3-plugins/"
      )
    );
    assert.throws(
      () =>
        validateGitHubAssetUrl(
          "https://github.com/evil/sc3-plugins/releases/download/v1/a.zip",
          "/supercollider/sc3-plugins/"
        ),
      /outside/
    );
  });
});

describe("learn_supercollider curriculum & recipes", () => {
  it("returns curriculum overview and safe runnable lessons/recipes", async () => {
    const overview = await learnSuperCollider({ topic: "overview" });
    assert.equal(overview.success, true);
    assert.equal(overview.mode, "curriculum_overview");
    assert.ok(Array.isArray(overview.curriculum) && overview.curriculum.length === 7);

    for (const topic of LEARNING_TOPICS) {
      if (topic === "overview" || topic === "sound_recipes") continue;
      const res = await learnSuperCollider({ topic });
      assert.equal(res.mode, "lesson");
      assert.ok(res.lesson);
      assert.ok(res.lesson!.runnableExample.code.length > 0);
    }

    const recipesRes = await learnSuperCollider({ topic: "sound_recipes" });
    assert.equal(recipesRes.mode, "sound_recipes");
    assert.ok(recipesRes.recipes && recipesRes.recipes.length >= 4);
    for (const recipe of recipesRes.recipes!) {
      assert.ok(recipe.code.length > 0);
    }
  });

  it("matches sound/music goals to recipes and lessons", async () => {
    const res = await learnSuperCollider({ topic: "overview", goal: "acid bass" });
    assert.equal(res.mode, "goal_search");
    assert.ok(res.matchingRecipes && res.matchingRecipes.some(r => r.name.includes("303")));
  });
});

describe("engine lifecycle: auto-start prompts & shutdown_engine", () => {
  it("shutdownGlobalSession returns false when no session is running", async () => {
    const stopped = await shutdownGlobalSession();
    assert.equal(stopped, false);
  });

  it("exposes shutdown_engine, handles stopped state non-destructively, and documents auto-start in prompts", async () => {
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
          if (msg.error) {
            waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            waiter.resolve(msg.result);
          }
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
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      });
      assert.match(init.instructions, /AUTO-START/i);
      assert.match(init.instructions, /shutdown_engine/);
      assert.match(init.instructions, /SECURITY\.md/);

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const toolsRes = await rpc("tools/list");
      const toolsList = toolsRes.tools as Array<{ name: string; inputSchema?: { properties?: { action?: { enum?: string[] } } } }>;
      const toolNames = toolsList.map(t => t.name);
      assert.ok(toolNames.includes("shutdown_engine"));
      assert.ok(toolNames.includes("setup_engine"));
      const manageExtensionsTool = toolsList.find(t => t.name === "manage_extensions");
      assert.ok(manageExtensionsTool?.inputSchema?.properties?.action?.enum?.includes("uninstall_sc3_plugins"));
      assert.ok(manageExtensionsTool?.inputSchema?.properties?.action?.enum?.includes("remove_include_path"));
      assert.ok(manageExtensionsTool?.inputSchema?.properties?.action?.enum?.includes("uninstall_quark"));

      const statusPayload = JSON.parse((await rpc("tools/call", { name: "get_status", arguments: {} })).content[0].text);
      assert.equal(statusPayload.success, true);
      assert.equal(statusPayload.running, false);

      const stopPayload = JSON.parse((await rpc("tools/call", { name: "stop_all", arguments: {} })).content[0].text);
      assert.equal(stopPayload.success, true);
      assert.equal(stopPayload.wasRunning, false);

      const logsPayload = JSON.parse((await rpc("tools/call", { name: "get_logs", arguments: {} })).content[0].text);
      assert.equal(logsPayload.success, true);
      assert.equal(logsPayload.running, false);
      assert.equal(logsPayload.count, 0);

      const shutdownPayload = JSON.parse((await rpc("tools/call", { name: "shutdown_engine", arguments: {} })).content[0].text);
      assert.equal(shutdownPayload.success, true);
      assert.equal(shutdownPayload.stopped, false);
      assert.equal(shutdownPayload.running, false);

      const promptsList = await rpc("prompts/list");
      const promptNames = (promptsList.prompts as Array<{ name: string }>).map(p => p.name);
      assert.ok(promptNames.includes("status"));
      assert.ok(!promptNames.includes("setup_and_status"));

      const statusPromptRes = await rpc("prompts/get", { name: "status" });
      assert.match(statusPromptRes.messages[0].content.text, /get_status/);

      const promptRes = await rpc("prompts/get", { name: "learn_supercollider", arguments: { topic: "fundamentals" } });
      const promptText = promptRes.messages[0].content.text as string;
      assert.match(promptText, /boots automatically/i);
      assert.doesNotMatch(promptText, /Ensure the audio engine is running/i);

      const songPromptRes = await rpc("prompts/get", {
        name: "create_song_project",
        arguments: { projectName: "clean-horizon", style: "house", bpm: "122", key: "D major" }
      });
      const songPromptText = songPromptRes.messages[0].content.text as string;
      assert.match(songPromptText, /main\.scd/);
      assert.match(songPromptText, /01_synths\.scd/);
      assert.match(songPromptText, /02_patterns\.scd/);
      assert.match(songPromptText, /03_arrangement\.scd/);
      assert.match(songPromptText, /render\//);
      assert.match(songPromptText, /loadRelative/);
      assert.match(songPromptText, /thisThread\.isKindOf\(Routine\)/);
    } finally {
      child.stdin.end();
      child.kill();
    }
  });
});

describe("CLI --uninstall & local config cleanup", () => {
  it("removes ~/.supercollider-mcp and supercollider entries from local MCP configs without touching unrelated servers or skills", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-uninstall-"));
    const fakeHome = join(tempRoot, "home");
    const fakeProject = join(tempRoot, "project");
    try {
      mkdirSync(join(fakeHome, ".supercollider-mcp", "runtime"), { recursive: true });
      mkdirSync(join(fakeHome, ".supercollider-mcp", "extensions", "sc3-plugins"), { recursive: true });
      mkdirSync(join(fakeProject, ".vscode"), { recursive: true });
      mkdirSync(join(fakeProject, ".cursor"), { recursive: true });

      writeFileSync(
        join(fakeProject, ".vscode", "mcp.json"),
        JSON.stringify({
          servers: {
            supercollider: { command: "npx", args: ["-y", "supercollider-headless-mcp"] },
            otherServer: { command: "node", args: ["other.js"] }
          }
        })
      );
      writeFileSync(
        join(fakeProject, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            scAlias: { command: "npx", args: ["-y", "supercollider-headless-mcp"] }
          }
        })
      );
      writeFileSync(
        join(fakeProject, "SKILL.md"),
        "---\nname: supercollider-headless-mcp\n---\n# SuperCollider Headless MCP\n"
      );

      const report = uninstallManagedData({
        homeDir: fakeHome,
        cwd: fakeProject,
        removeLocalConfig: true
      });

      assert.equal(report.removedManagedDir, true);
      assert.equal(existsSync(join(fakeHome, ".supercollider-mcp")), false);
      assert.deepEqual(report.updatedConfigs, [".vscode/mcp.json", ".cursor/mcp.json"]);
      assert.equal(report.removedSkillFile, "SKILL.md");
      assert.equal(existsSync(join(fakeProject, "SKILL.md")), false);

      const vscodeJson = JSON.parse(readFileSync(join(fakeProject, ".vscode", "mcp.json"), "utf-8"));
      assert.equal(vscodeJson.servers.supercollider, undefined);
      assert.deepEqual(vscodeJson.servers.otherServer, { command: "node", args: ["other.js"] });

      // Unrelated SKILL.md should not be removed
      writeFileSync(join(fakeProject, "SKILL.md"), "# Unrelated Project Skill\n");
      const secondReport = uninstallManagedData({
        homeDir: fakeHome,
        cwd: fakeProject,
        removeLocalConfig: true
      });
      assert.equal(secondReport.removedManagedDir, false);
      assert.equal(secondReport.removedSkillFile, null);
      assert.equal(existsSync(join(fakeProject, "SKILL.md")), true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("supports --help and --uninstall flags via dist/index.js CLI", () => {
    const helpRes = spawnSync(process.execPath, ["dist/index.js", "--help"], {
      encoding: "utf-8"
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--uninstall/);
    assert.match(helpRes.stdout, /--remove-local-config/);

    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-cli-uninst-"));
    const fakeHome = join(tempRoot, "home");
    const fakeProject = join(tempRoot, "project");
    try {
      mkdirSync(join(fakeHome, ".supercollider-mcp", "runtime"), { recursive: true });
      mkdirSync(join(fakeProject, ".vscode"), { recursive: true });
      writeFileSync(
        join(fakeProject, ".vscode", "mcp.json"),
        JSON.stringify({ servers: { supercollider: { command: "npx", args: ["-y", "supercollider-headless-mcp"] } } })
      );

      const indexScript = join(process.cwd(), "dist", "index.js");
      const uninstRes = spawnSync(process.execPath, [indexScript, "--uninstall", "--remove-local-config"], {
        cwd: fakeProject,
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
        encoding: "utf-8"
      });
      assert.equal(uninstRes.status, 0);
      assert.equal(existsSync(join(fakeHome, ".supercollider-mcp")), false);
      assert.match(uninstRes.stdout, /Removed managed SuperCollider runtime/);
      assert.match(uninstRes.stdout, /\.vscode\/mcp\.json/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("sets and restores thisProcess.nowExecutingPath in playback and render scripts when a source file path is provided", () => {
    const playbackWithPath = buildSafePlaybackCode(`"01_synths.scd".loadRelative;`, "C:\\music\\song\\main.scd");
    assert.match(playbackWithPath, /var sourcePath = "C:\/music\/song\/main\.scd";/);
    assert.match(playbackWithPath, /thisProcess\.nowExecutingPath = sourcePath;/);
    assert.match(playbackWithPath, /thisProcess\.nowExecutingPath = prevPath;/);

    const playbackWithoutPath = buildSafePlaybackCode(`SinOsc.ar(440);`);
    assert.match(playbackWithoutPath, /var sourcePath = "";/);

    const playbackWithQuoteInPath = buildSafePlaybackCode(`SinOsc.ar(440);`, `/tmp/my"song/main.scd`);
    assert.ok(
      playbackWithQuoteInPath.includes(`var sourcePath = "/tmp/my\\"song/main.scd";`),
      "Expected single-escaped quote in sclang sourcePath literal"
    );
    assert.ok(!playbackWithQuoteInPath.includes(`\\\\"`), "Must not double-escape quotes in sourcePath");

    const renderWithPath = buildRenderScript({
      sclangOutPath: "C:/music/song/render/out.wav",
      sclangOscPath: "C:/tmp/out.osc",
      sampleRate: 48000,
      headerFormat: "wav",
      sampleFormat: "int24",
      channels: 2,
      duration: 30,
      renderMode: "auto",
      escapedCode: "01_synths.scd.loadRelative;",
      escapedSourcePath: "C:/music/song/main.scd",
      memSize: 65536,
      numWireBufs: 512
    });
    assert.match(renderWithPath, /var sourcePath = "C:\/music\/song\/main\.scd";/);
    assert.match(renderWithPath, /thisProcess\.nowExecutingPath = sourcePath;/);
    assert.match(renderWithPath, /runUserFn\.value/);
  });

  it("wraps bare @tokens in backticks in release changelog notes to avoid accidental GitHub @mentions", () => {
    assert.equal(
      escapeReleaseMentions("Fix @include ReDoS and `@already` quoted, keep user@example.com"),
      "Fix `@include` ReDoS and `@already` quoted, keep user@example.com"
    );
    const notes = formatCommitsAsChangelog([
      "security: fix @include ReDoS and update @modelcontextprotocol/sdk"
    ]);
    assert.match(notes, /Fix `@include` ReDoS and update `@modelcontextprotocol\/sdk`/);
  });

  it("keeps server.json aligned with package.json mcpName and version", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const manifest = JSON.parse(readFileSync("server.json", "utf8"));
    assert.equal(manifest.name, pkg.mcpName);
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.packages[0]?.identifier, pkg.name);
    assert.equal(manifest.packages[0]?.version, pkg.version);

    const bumped = JSON.parse(syncServerJsonVersion(JSON.stringify(manifest), "9.9.9", pkg.name));
    assert.equal(bumped.version, "9.9.9");
    assert.equal(bumped.packages[0]?.version, "9.9.9");
  });
});

describe("MCP client roots/list workspace resolution", () => {
  it("resolves paths across multi-root client URIs and respects SUPERCOLLIDER_MCP_WORKSPACE precedence", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-roots-"));
    const rootA = join(tempRoot, "repo-a");
    const rootB = join(tempRoot, "repo-b");
    const outsideDir = join(tempRoot, "outside");
    const filePathAsRoot = join(tempRoot, "not-a-dir.txt");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(filePathAsRoot, "x");

    const prevWs = process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
    delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];

    try {
      const active = setClientWorkspaceRootsFromUris([
        "https://example.com/ignored",
        pathToFileURL(filePathAsRoot).toString(),
        pathToFileURL(join(tempRoot, "does-not-exist")).toString(),
        pathToFileURL(rootA).toString(),
        pathToFileURL(rootB).toString(),
        pathToFileURL(rootA).toString()
      ]);

      assert.equal(active.length, 2);
      assert.equal(getWorkspaceRoot(), active[0]);
      assert.equal(getWorkspaceRoots().length, 2);

      // Relative path resolves inside primary root (rootA)
      const relResolved = resolveSafeWorkspacePath("songs/main.scd");
      assert.equal(relResolved.workspaceRoot, active[0]);
      assert.equal(relResolved.fullPath, join(active[0]!, "songs", "main.scd"));

      // Absolute path inside secondary root (rootB) is permitted
      const secResolved = resolveSafeWorkspacePath(join(rootB, "SKILL.md"));
      assert.equal(secResolved.workspaceRoot, active[1]);
      assert.equal(secResolved.fullPath, join(active[1]!, "SKILL.md"));

      // Outside path is still blocked
      assert.throws(
        () => resolveSafeWorkspacePath(join(outsideDir, "SKILL.md")),
        /Access denied/
      );

      // Explicit SUPERCOLLIDER_MCP_WORKSPACE overrides client roots
      process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = outsideDir;
      const pinned = resolveSafeWorkspacePath(join(outsideDir, "track.scd"));
      assert.ok(pinned.fullPath.endsWith("track.scd"));
      assert.throws(
        () => resolveSafeWorkspacePath(join(rootA, "SKILL.md")),
        /Access denied/
      );
    } finally {
      if (prevWs === undefined) delete process.env["SUPERCOLLIDER_MCP_WORKSPACE"];
      else process.env["SUPERCOLLIDER_MCP_WORKSPACE"] = prevWs;
      setClientWorkspaceRoots([]);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("queries roots/list and reacts to notifications/roots/list_changed over stdio", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "sc-mcp-stdio-roots-"));
    const pluginDir = join(tempRoot, "plugin-cwd");
    const repoA = join(tempRoot, "repo-a");
    const repoB = join(tempRoot, "repo-b");
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    const env = { ...process.env };
    delete env["SUPERCOLLIDER_MCP_WORKSPACE"];

    const indexScript = join(process.cwd(), "dist", "index.js");
    const child = spawn(process.execPath, [indexScript], {
      cwd: pluginDir,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    let activeRoots = [pathToFileURL(repoA).toString()];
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
        if (msg.id !== undefined && msg.method === "roots/list") {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                roots: activeRoots.map(uri => ({ uri }))
              }
            }) + "\n"
          );
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolvePromise, rejectPromise) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`Timed out waiting for MCP response to ${method}`));
        }, 5000);
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolvePromise(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectPromise(err);
          }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    const notify = (method: string, params: Record<string, unknown> = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    };

    try {
      await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: "test-client", version: "1.0.0" }
      });
      notify("notifications/initialized");

      // Write SKILL.md into repoA even though server cwd is pluginDir
      const addRepoA = await rpc("tools/call", {
        name: "add_skill_file",
        arguments: { targetPath: join(repoA, "SKILL.md"), overwrite: false }
      });
      assert.equal(addRepoA.isError, undefined);
      const parsedA = JSON.parse(addRepoA.content[0].text);
      assert.equal(parsedA.success, true);
      assert.equal(existsSync(join(repoA, "SKILL.md")), true);

      // Server cwd (pluginDir) is no longer an active root
      const addPluginDir = await rpc("tools/call", {
        name: "add_skill_file",
        arguments: { targetPath: join(pluginDir, "SKILL.md"), overwrite: false }
      });
      assert.equal(addPluginDir.isError, true);
      assert.match(addPluginDir.content[0].text, /Access denied/);

      // Switch client root to repoB via notifications/roots/list_changed
      activeRoots = [pathToFileURL(repoB).toString()];
      notify("notifications/roots/list_changed");

      const addRepoB = await rpc("tools/call", {
        name: "add_skill_file",
        arguments: { targetPath: join(repoB, "SKILL.md"), overwrite: false }
      });
      assert.equal(addRepoB.isError, undefined);
      const parsedB = JSON.parse(addRepoB.content[0].text);
      assert.equal(parsedB.success, true);
      assert.equal(existsSync(join(repoB, "SKILL.md")), true);
    } finally {
      const exited = new Promise<void>(resolveExit => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit();
          return;
        }
        child.once("exit", () => resolveExit());
      });
      child.kill();
      await exited;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
