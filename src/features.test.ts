import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  listWorkspaceFiles,
  resolveSafeWorkspacePath
} from "../dist/utils/pathSecurity.js";
import {
  assertSafeSclangCode,
  setSessionSecurityCapabilities
} from "../dist/utils/sclangSecurity.js";
import { validateGitHubAssetUrl } from "../dist/runtime/provisioner.js";
import { SCSession, shutdownGlobalSession } from "../dist/engine/scSession.js";
import { playScdFile } from "../dist/tools/scdFiles.js";
import { listAudioFiles } from "../dist/tools/observability.js";
import { learnSuperCollider, LEARNING_TOPICS } from "../dist/tools/learning.js";
import { uninstallManagedData } from "../dist/cli/uninstall.js";

describe("scoped security capabilities", () => {
  afterEach(() => {
    setSessionSecurityCapabilities({});
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_OSC"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"];
    delete process.env["SUPERCOLLIDER_MCP_ALLOW_HID"];
  });

  it("allows NetAddr only when allowOSC is enabled while keeping File/unixCmd blocked", () => {
    assert.throws(() => assertSafeSclangCode(`NetAddr("127.0.0.1", 57120);`), /Security policy blocked/);

    setSessionSecurityCapabilities({ allowOSC: true });
    assert.doesNotThrow(() => assertSafeSclangCode(`NetAddr("127.0.0.1", 57120).sendMsg("/ping");`));
    assert.throws(() => assertSafeSclangCode(`"whoami".unixCmd;`), /Security policy blocked/);
    assert.throws(() => assertSafeSclangCode(`File("/etc/passwd", "r");`), /Security policy blocked/);
  });

  it("supports env-var capability toggles for quarks and hid", () => {
    assert.throws(() => assertSafeSclangCode(`Quarks.install("Vowel");`), /Security policy blocked/);
    assert.throws(() => assertSafeSclangCode(`HID.findAvailable;`), /Security policy blocked/);

    process.env["SUPERCOLLIDER_MCP_ALLOW_QUARKS"] = "true";
    process.env["SUPERCOLLIDER_MCP_ALLOW_HID"] = "true";

    assert.doesNotThrow(() => assertSafeSclangCode(`Quarks.install("Vowel");`));
    assert.doesNotThrow(() => assertSafeSclangCode(`HID.findAvailable;`));
    assert.throws(() => assertSafeSclangCode(`Pipe("ls", "r");`), /Security policy blocked/);
  });
});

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

  it("blocks @include directives that escape workspace or inject unsafe sclang", async () => {
    writeFileSync(
      join(workspace, "escape.scd"),
      `// @include "../../outside.scd"\nSinOsc.ar(440);`
    );
    await assert.rejects(
      () => playScdFile({ filePath: "escape.scd", stopPrevious: false }),
      /Access denied/
    );

    writeFileSync(join(workspace, "unsafe_inc.scd"), `"whoami".unixCmd;`);
    writeFileSync(
      join(workspace, "main.scd"),
      `// @include "unsafe_inc.scd"\nSinOsc.ar(440);`
    );
    await assert.rejects(
      () => playScdFile({ filePath: "main.scd", stopPrevious: false }),
      /Security policy blocked/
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
      assert.doesNotThrow(() => assertSafeSclangCode(res.lesson!.runnableExample.code, `lesson ${topic}`));
    }

    const recipesRes = await learnSuperCollider({ topic: "sound_recipes" });
    assert.equal(recipesRes.mode, "sound_recipes");
    assert.ok(recipesRes.recipes && recipesRes.recipes.length >= 4);
    for (const recipe of recipesRes.recipes!) {
      assert.doesNotThrow(() => assertSafeSclangCode(recipe.code, `recipe ${recipe.name}`));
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

      const unsafeRes = await rpc("tools/call", { name: "play_code", arguments: { code: `"whoami".unixCmd;` } });
      assert.equal(unsafeRes.isError, true);
      assert.match(unsafeRes.content[0].text, /Security policy blocked/);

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
});
