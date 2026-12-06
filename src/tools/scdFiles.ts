import { z } from "zod";
import { join, resolve, dirname, extname, basename, relative } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { SCSession, getGlobalSession } from "../engine/scSession.js";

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
}).refine(data => data.updatedCode || (data.searchBlock && data.replaceBlock), {
  message: "Either updatedCode or both searchBlock and replaceBlock must be provided"
});

const PLAY_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Path to .scd file to play"),
  stopPrevious: z.boolean().optional().default(false).describe("Stop previous sound before playing (CmdPeriod.run)")
});

const EXPORT_SCD_TO_WAV_SCHEMA = z.object({
  filePath: z.string().describe("Input .scd file path"),
  outputWavPath: z.string().optional().describe("Output WAV path (defaults to <filename>.wav next to .scd)"),
  durationSeconds: z.number().positive().describe("Render duration in seconds"),
  sampleRate: z.number().optional().default(48000).describe("Sample rate for rendering"),
  bitDepth: z.enum(["int16", "int24", "float"]).optional().default("int24").describe("Sample format for WAV")
});

function getWorkspaceRoot(): string {
  return process.cwd();
}

function resolveFilePath(filePath: string): string {
  if (filePath.startsWith("/") || filePath.match(/^[A-Za-z]:/)) {
    return resolve(filePath);
  }
  return resolve(getWorkspaceRoot(), filePath);
}

function ensureScdExtension(filePath: string): string {
  if (!filePath.endsWith(".scd")) {
    return filePath + ".scd";
  }
  return filePath;
}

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

export async function createScdFile(args: z.infer<typeof CREATE_SCD_FILE_SCHEMA>) {
  const session = await ensureSession();
  const filePath = ensureScdExtension(resolveFilePath(args.filePath));
  const workspaceRoot = getWorkspaceRoot();
  const relPath = relative(workspaceRoot, filePath);

  if (existsSync(filePath) && !args.overwrite) {
    throw new Error(`File already exists: ${relPath}. Use overwrite: true to replace.`);
  }

  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const formattedCode = formatScdCode(args.code);
  writeFileSync(filePath, formattedCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const result = await session.evaluate(args.code);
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
  const session = await ensureSession();
  const filePath = ensureScdExtension(resolveFilePath(args.filePath));
  const workspaceRoot = getWorkspaceRoot();
  const relPath = relative(workspaceRoot, filePath);

  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${relPath}`);
  }

  let newCode: string;
  if (args.updatedCode !== undefined) {
    newCode = formatScdCode(args.updatedCode);
  } else {
    const originalCode = readFileSync(filePath, "utf-8");
    if (!args.searchBlock || !args.replaceBlock) {
      throw new Error("searchBlock and replaceBlock are required when updatedCode is not provided");
    }
    newCode = applySearchReplace(originalCode, args.searchBlock, args.replaceBlock);
  }

  writeFileSync(filePath, newCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const result = await session.evaluate(newCode);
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
  const session = await ensureSession();
  const filePath = ensureScdExtension(resolveFilePath(args.filePath));
  const workspaceRoot = getWorkspaceRoot();
  const relPath = relative(workspaceRoot, filePath);

  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${relPath}`);
  }

  const code = readFileSync(filePath, "utf-8");

  if (args.stopPrevious) {
    await session.stopAll();
  }

  const result = await session.evaluate(code);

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
  const session = await ensureSession();
  const filePath = ensureScdExtension(resolveFilePath(args.filePath));
  const workspaceRoot = getWorkspaceRoot();
  const relPath = relative(workspaceRoot, filePath);

  if (!existsSync(filePath)) {
    throw new Error(`Input .scd file not found: ${relPath}`);
  }

  const scdCode = readFileSync(filePath, "utf-8");

  let outputWavPath = args.outputWavPath;
  if (!outputWavPath) {
    const baseName = basename(filePath, ".scd");
    const dir = dirname(filePath);
    outputWavPath = join(dir, `${baseName}.wav`);
  } else {
    outputWavPath = resolveFilePath(outputWavPath);
  }

  const outputDir = dirname(outputWavPath);
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  const sampleFormat = sampleFormatToSc(args.bitDepth || "int24");
  const duration = args.durationSeconds;

  const nrtCode = `
var filePath = "${outputWavPath.replace(/\\/g, "\\\\")}";
var sampleRate = ${args.sampleRate};
var sampleFormat = "${sampleFormat}";
var dur = ${duration};

(
  // Try NRT first with Score.recordNRT for patterns that support it
  var nrtSuccess = false;
  var nrtError = nil;

  fork {
    try {
      var score = Score.new;
      score.tempo_(1);

      // Evaluate the user's code to populate the score
      // We wrap in a routine that records to score
      var userCode = {
${scdCode.split("\n").map(l => "        " + l).join("\n")}
      };

      score.recordNRT(
        outputFilePath: filePath,
        sampleRate: sampleRate,
        headerFormat: "wav",
        sampleFormat: sampleFormat,
        duration: dur,
        action: {
          userCode.value;
          0.wait; // allow any immediate scheduling
        }
      );

      nrtSuccess = true;
      "NRT_RENDER_SUCCESS".postln;
    } catch { |e|
      nrtError = e;
      "NRT_FAILED: ".post; e.postln;
      // Fall through to server recording
    };
  };

  // Wait for NRT attempt to complete or fail (max 5 seconds)
  5.wait;

  if (nrtSuccess.not) {
    // Fallback: Real-time server disk recording
    // This works for ANY sclang code including Tdef, Ndef, Routine, granular, FX chains
    "FALLBACK_TO_SERVER_RECORDING".postln;

    s.prepareForRecord;
    s.recSampleFormat = ${sampleFormat === "int24" ? "SampleFormat.int24" : sampleFormat === "int16" ? "SampleFormat.int16" : "SampleFormat.float"};
    s.record(filePath, headerFormat: "wav", sampleFormat: s.recSampleFormat, numChannels: 2);

    // Execute user code in real time
    {
${scdCode.split("\n").map(l => "      " + l).join("\n")}
    }.value;

    // Wait for the specified duration
    ${duration}.wait;

    s.stopRecording;
    "SERVER_RECORDING_COMPLETE".postln;
  };

  // Verify output
  {
    var f = File.new(filePath);
    if (f.exists) {
      var size = f.size;
      "EXPORT_VERIFIED: ".post; filePath.post; " (".post; size.post; " bytes)".postln;
      size.asString.postln;
    } else {
      "EXPORT_FAILED: file not created".postln;
    };
    f.close;
  }.defer(${duration + 2});
`;

  const result = await session.evaluate(nrtCode);

  // Wait a bit more for file to be written
  await new Promise(resolve => setTimeout(resolve, 2000));

  // Verify file exists
  let fileSize = 0;
  let verified = false;
  if (existsSync(outputWavPath)) {
    const stats = statSync(outputWavPath);
    fileSize = stats.size;
    verified = fileSize > 44; // At least WAV header
  }

  if (!verified) {
    throw new Error(`Export failed: output file not created or empty at ${outputWavPath}`);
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
    description: "Render any .scd file to WAV using robust dual-mode pipeline: 1) Fast NRT (Score.recordNRT) for patterns, 2) Automatic fallback to server disk recording for arbitrary code (Tdef, Ndef, Routine, granular, FX chains).",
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