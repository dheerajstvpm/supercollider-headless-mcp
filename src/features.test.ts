import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
import { SCSession } from "../dist/engine/scSession.js";
import { playScdFile } from "../dist/tools/scdFiles.js";
import { listAudioFiles } from "../dist/tools/observability.js";
import { learnSuperCollider, LEARNING_TOPICS } from "../dist/tools/learning.js";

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
