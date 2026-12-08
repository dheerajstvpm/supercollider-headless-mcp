import { z } from "zod";
import { join, dirname, basename, relative } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { SCSession, getGlobalSession, escapeSclangString, toSclangPath } from "../engine/scSession.js";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";
import { assertSafeSclangCode } from "../utils/sclangSecurity.js";

const CREATE_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Relative to workspace or absolute .scd path"),
  code: z.string().describe("Valid sclang code to write to the file"),
  autoPlay: z.boolean().optional().default(true).describe("Evaluate immediately in running sclang session"),
  overwrite: z.boolean().optional().default(false).describe("Overwrite existing file")
});

const UPDATE_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Path to existing .scd file"),
  updatedCode: z.string().optional().describe("Full new file content (replaces entire file)"),
  searchBlock: z.string().optional().describe("Code block to find for surgical patch"),
  replaceBlock: z.string().optional().describe("Replacement code block"),
  autoPlay: z.boolean().optional().default(true).describe("Re-evaluate in sclang after update")
}).refine(
  data => data.updatedCode !== undefined || (data.searchBlock !== undefined && data.replaceBlock !== undefined),
  {
    message: "Either updatedCode or both searchBlock and replaceBlock must be provided"
  }
);

const PLAY_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Path to .scd file to play"),
  stopPrevious: z.boolean().optional().default(false).describe("Stop previous sound before playing (CmdPeriod.run)")
});

const EXPORT_SCD_TO_WAV_SCHEMA = z.object({
  filePath: z.string().describe("Input .scd file path"),
  outputWavPath: z.string().optional().describe("Output WAV path (defaults to <filename>.wav next to .scd)"),
  durationSeconds: z.number().finite().positive().max(3600).describe("Render duration in seconds"),
  sampleRate: z.number().int().min(8000).max(384000).optional().default(48000).describe("Sample rate for rendering"),
  bitDepth: z.enum(["int16", "int24", "float"]).optional().default("int24").describe("Sample format for WAV")
});

function formatScdCode(code: string): string {
  const trimmed = code.trim();
  if (!trimmed.startsWith("(") && !trimmed.startsWith("{")) {
    return `(\n${trimmed}\n)`;
  }
  return trimmed;
}

function applySearchReplace(original: string, searchBlock: string, replaceBlock: string): string {
  const searchIdx = original.indexOf(searchBlock);
  if (searchIdx === -1) {
    throw new Error("searchBlock not found in file. Ensure exact match including whitespace.");
  }
  return original.slice(0, searchIdx) + replaceBlock + original.slice(searchIdx + searchBlock.length);
}

async function ensureSession(): Promise<SCSession> {
  const session = getGlobalSession();
  if (!session || !session.isRunning()) {
    throw new Error("SuperCollider engine not running. Call setup_engine first.");
  }
  return session;
}

/**
 * Prepare user .scd code for safe live playback by inserting `s.sync;` after
 * `SynthDef(...).add;` when not already present, and wrapping in `s.waitForBoot`.
 */
function buildSafePlaybackCode(scdCode: string): string {
  let prepared = scdCode;
  if (/SynthDef\s*\(/.test(prepared) && !/s\.sync/.test(prepared)) {
    prepared = prepared.replace(/\)\.add\s*;/g, ").add;\ns.sync;");
  }
  const escaped = escapeSclangString(prepared);
  return `
var cond = Condition.new;
var evalErr = nil;
var evalRes = nil;
s.waitForBoot({
  var fn;
  s.sync;
  fn = "${escaped}".compile;
  if (fn.isNil) {
    evalErr = "Syntax error in .scd code";
  } {
    try {
      evalRes = fn.value;
      s.sync;
    } { |e|
      evalErr = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
    };
  };
  cond.unhang;
});
cond.hang;
if (evalErr.notNil) { Error(evalErr).throw; };
evalRes;
`;
}

export async function createScdFile(args: z.infer<typeof CREATE_SCD_FILE_SCHEMA>) {
  const { fullPath: filePath, relativePath: relPath } = resolveSafeWorkspacePath(args.filePath, {
    ensureExtension: ".scd"
  });

  if (existsSync(filePath) && !args.overwrite) {
    throw new Error(`File already exists: ${relPath}. Use overwrite: true to replace.`);
  }

  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const formattedCode = formatScdCode(args.code);
  if (args.autoPlay) {
    assertSafeSclangCode(formattedCode, "create_scd_file autoPlay");
  }

  assertNotSymlink(filePath);
  writeFileSync(filePath, formattedCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const session = await ensureSession();
    const result = await session.evaluate(buildSafePlaybackCode(formattedCode));
    playResult = {
      output: result.output,
      error: result.error,
      returnValue: result.returnValue
    };
  }

  return {
    success: true,
    filePath: relPath,
    absolutePath: filePath,
    autoPlayed: args.autoPlay,
    playResult
  };
}

export async function updateScdFile(args: z.infer<typeof UPDATE_SCD_FILE_SCHEMA>) {
  const { fullPath: filePath, relativePath: relPath } = resolveSafeWorkspacePath(args.filePath, {
    ensureExtension: ".scd"
  });

  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${relPath}`);
  }

  assertNotSymlink(filePath);

  let newCode: string;
  if (args.updatedCode !== undefined) {
    newCode = formatScdCode(args.updatedCode);
  } else {
    const originalCode = readFileSync(filePath, "utf-8");
    if (args.searchBlock === undefined || args.replaceBlock === undefined) {
      throw new Error("searchBlock and replaceBlock are required when updatedCode is not provided");
    }
    newCode = applySearchReplace(originalCode, args.searchBlock, args.replaceBlock);
  }

  if (args.autoPlay) {
    assertSafeSclangCode(newCode, "update_scd_file autoPlay");
  }

  assertNotSymlink(filePath);
  writeFileSync(filePath, newCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const session = await ensureSession();
    const result = await session.evaluate(buildSafePlaybackCode(newCode));
    playResult = {
      output: result.output,
      error: result.error,
      returnValue: result.returnValue
    };
  }

  return {
    success: true,
    filePath: relPath,
    absolutePath: filePath,
    autoPlayed: args.autoPlay,
    playResult
  };
}

export async function playScdFile(args: z.infer<typeof PLAY_SCD_FILE_SCHEMA>) {
  const { fullPath: filePath, relativePath: relPath } = resolveSafeWorkspacePath(args.filePath, {
    ensureExtension: ".scd"
  });

  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${relPath}`);
  }

  assertNotSymlink(filePath);
  const code = readFileSync(filePath, "utf-8");
  assertSafeSclangCode(code, `play_scd_file (${relPath})`);

  const session = await ensureSession();

  if (args.stopPrevious) {
    await session.stopAll();
  }

  const result = await session.evaluate(buildSafePlaybackCode(code));

  return {
    success: result.error === null,
    filePath: relPath,
    output: result.output,
    error: result.error,
    returnValue: result.returnValue
  };
}

function sampleFormatToSc(bitDepth: string): string {
  switch (bitDepth) {
    case "int16": return "int16";
    case "int24": return "int24";
    case "float": return "float";
    default: return "int24";
  }
}

export async function exportScdToWav(args: z.infer<typeof EXPORT_SCD_TO_WAV_SCHEMA>) {
  const { workspaceRoot, fullPath: filePath, relativePath: relPath } = resolveSafeWorkspacePath(args.filePath, {
    ensureExtension: ".scd"
  });

  if (!existsSync(filePath)) {
    throw new Error(`Input .scd file not found: ${relPath}`);
  }

  let outputWavPath = args.outputWavPath;
  if (!outputWavPath) {
    const baseName = basename(filePath, ".scd");
    const dir = dirname(filePath);
    outputWavPath = join(dir, `${baseName}.wav`);
  } else {
    outputWavPath = resolveSafeWorkspacePath(outputWavPath, { ensureExtension: ".wav" }).fullPath;
  }

  assertNotSymlink(filePath);
  let scdCode = readFileSync(filePath, "utf-8");
  assertSafeSclangCode(scdCode, `export_scd_to_wav (${relPath})`);

  const session = await ensureSession();

  assertNotSymlink(outputWavPath);
  if (/SynthDef\s*\(/.test(scdCode) && !/s\.sync/.test(scdCode)) {
    scdCode = scdCode.replace(/\)\.add\s*;/g, ").add;\ns.sync;");
  }

  const outputDir = dirname(outputWavPath);
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  const sclangWavPath = toSclangPath(outputWavPath);
  const sclangOscPath = toSclangPath(join(outputDir, `${basename(outputWavPath, ".wav")}_nrt.osc`));
  const escapedCode = escapeSclangString(scdCode);
  const sampleFormat = sampleFormatToSc(args.bitDepth || "int24");
  const duration = args.durationSeconds;

  const exportScript = `
var filePath = "${sclangWavPath}";
var oscPath = "${sclangOscPath}";
var sampleRate = ${args.sampleRate};
var sampleFormat = "${sampleFormat}";
var dur = ${duration};
var cond = Condition.new;
var nrtDone = false;
var userFn, userResult = nil;
var exportError = nil;

s.waitForBoot({
  s.sync;
  userFn = "${escapedCode}".compile;
  if (userFn.isNil) {
    exportError = "Syntax error in .scd file";
    cond.unhang;
  } {
    // Attempt NRT only if the file appears to construct a Score object
    try {
      var peekCode = "${escapedCode}";
      if (peekCode.contains("Score(") or: { peekCode.contains("Score.new") }) {
        userResult = userFn.value;
        if (userResult.isKindOf(Score)) {
          var nrtCond = Condition.new;
          var opts = ServerOptions.new.numOutputBusChannels_(2).sampleRate_(sampleRate);
          Score.recordNRT(
            userResult.score,
            oscPath,
            filePath,
            sampleRate: sampleRate,
            headerFormat: "wav",
            sampleFormat: sampleFormat,
            options: opts,
            duration: dur,
            action: { nrtCond.unhang; }
          );
          nrtCond.hang;
          if (File.exists(oscPath)) { File.delete(oscPath); };
          if (File.exists(filePath) and: { File.fileSize(filePath) > 44 }) {
            nrtDone = true;
            "NRT_RENDER_SUCCESS".postln;
          };
        };
      };
    } { |e|
      ("NRT_FAILED: " ++ e.errorString).postln;
    };

    if (nrtDone.not) {
      // Universal timed server disk recording (works for SynthDef, Pdef, Tdef, Ndef, Routine, FX)
      "FALLBACK_TO_SERVER_RECORDING".postln;
      Pdef.all.do(_.stop);
      s.defaultGroup.freeAll;
      s.sync;

      s.recHeaderFormat = "wav";
      s.recSampleFormat = sampleFormat;
      s.prepareForRecord(filePath);
      s.sync;
      s.record;
      s.sync;

      try {
        userFn.value;
        s.sync;
      } { |e|
        exportError = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
      };

      dur.wait;
      s.stopRecording;
      Pdef.all.do(_.stop);
      s.defaultGroup.freeAll;
      0.5.wait;
      s.sync;
      "SERVER_RECORDING_COMPLETE".postln;
    };

    if (File.exists(filePath)) {
      ("EXPORT_VERIFIED: " ++ filePath ++ " (" ++ File.fileSize(filePath) ++ " bytes)").postln;
    } {
      "EXPORT_FAILED: file not created".postln;
    };
    cond.unhang;
  };
});
cond.hang;
if (exportError.notNil) { Error(exportError).throw; };
filePath;
`;

  const timeoutMs = Math.min(Math.max(60000, Math.ceil((duration + 30) * 1000)), 2_147_483_647);
  const result = await session.evaluate(exportScript, timeoutMs);

  // Brief pause to ensure OS file handle flush is visible to statSync
  await new Promise(resolve => setTimeout(resolve, 300));

  let fileSize = 0;
  let verified = false;
  if (existsSync(outputWavPath)) {
    const stats = statSync(outputWavPath);
    fileSize = stats.size;
    verified = fileSize > 44; // Must exceed 44-byte WAV header
  }

  if (!verified) {
    throw new Error(
      `Export failed: output file not created or empty at ${outputWavPath}` +
      (result.error ? ` (${result.error})` : "")
    );
  }

  const relOutputPath = relative(workspaceRoot, outputWavPath);

  return {
    success: true,
    inputFile: relPath,
    outputFile: relOutputPath,
    absoluteOutputPath: outputWavPath,
    fileSizeBytes: fileSize,
    durationSeconds: duration,
    sampleRate: args.sampleRate,
    bitDepth: args.bitDepth || "int24",
    sclangOutput: result.output,
    sclangError: result.error
  };
}

export const SCD_FILE_TOOLS = [
  {
    name: "create_scd_file",
    description: "Create a new .scd SuperCollider file in the workspace, optionally evaluating it live. Creates parent directories, ensures proper ( ... ) block wrapping.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Relative to workspace or absolute .scd path" },
        code: { type: "string", description: "Valid sclang code to write to the file" },
        autoPlay: { type: "boolean", description: "Evaluate immediately in running sclang session", default: true },
        overwrite: { type: "boolean", description: "Overwrite existing file", default: false }
      },
      required: ["filePath", "code"]
    }
  },
  {
    name: "update_scd_file",
    description: "Update an existing .scd file with full replacement or surgical search/replace patch. Re-evaluates in sclang with Pdef hot-swapping for seamless live updates.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to existing .scd file" },
        updatedCode: { type: "string", description: "Full new file content (replaces entire file)" },
        searchBlock: { type: "string", description: "Code block to find for surgical patch" },
        replaceBlock: { type: "string", description: "Replacement code block" },
        autoPlay: { type: "boolean", description: "Re-evaluate in sclang after update", default: true }
      },
      required: ["filePath"]
    }
  },
  {
    name: "play_scd_file",
    description: "Play a .scd file from disk in the live sclang session. Supports layering multiple files (synths.scd + drums.scd + melody.scd) or stopping previous sound first.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to .scd file to play" },
        stopPrevious: { type: "boolean", description: "Stop previous sound before playing (CmdPeriod.run)", default: false }
      },
      required: ["filePath"]
    }
  },
  {
    name: "export_scd_to_wav",
    description: "Render any .scd file to WAV using robust dual-mode pipeline: 1) Fast NRT (Score.recordNRT) for Score-based code, 2) Automatic fallback to timed server disk recording for arbitrary code (SynthDef, Pdef, Tdef, Ndef, Routine, granular, FX chains).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Input .scd file path" },
        outputWavPath: { type: "string", description: "Output WAV path (defaults to <filename>.wav next to .scd)" },
        durationSeconds: { type: "number", description: "Render duration in seconds" },
        sampleRate: { type: "number", description: "Sample rate for rendering", default: 48000 },
        bitDepth: { type: "string", enum: ["int16", "int24", "float"], description: "Sample format for WAV", default: "int24" }
      },
      required: ["filePath", "durationSeconds"]
    }
  }
];

export const SCD_FILE_SCHEMAS = {
  CREATE_SCD_FILE_SCHEMA,
  UPDATE_SCD_FILE_SCHEMA,
  PLAY_SCD_FILE_SCHEMA,
  EXPORT_SCD_TO_WAV_SCHEMA
};
