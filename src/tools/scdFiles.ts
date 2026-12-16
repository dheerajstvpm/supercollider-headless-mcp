import { z } from "zod";
import { dirname, basename, relative, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
  ensureGlobalSession,
  escapeSclangString,
  toSclangPath,
  AudioHeaderFormat,
  AudioSampleFormat,
  RenderMode
} from "../engine/scSession.js";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";

const MAX_SCD_CODE_CHARS = 512 * 1024;
const MAX_SCD_FILE_BYTES = 1024 * 1024;
const MAX_EXPANDED_SCD_CHARS = 2 * 1024 * 1024;

function readBoundedScdFile(filePath: string, label: string): string {
  const st = statSync(filePath);
  if (st.size > MAX_SCD_FILE_BYTES) {
    throw new Error(`Refusing .scd file '${label}' exceeding size limit (${st.size} > ${MAX_SCD_FILE_BYTES} bytes).`);
  }
  const content = readFileSync(filePath, "utf-8");
  if (content.length > MAX_EXPANDED_SCD_CHARS) {
    throw new Error(`Refusing .scd file '${label}' exceeding character limit (${content.length} > ${MAX_EXPANDED_SCD_CHARS} chars).`);
  }
  return content;
}

const CREATE_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Relative to workspace or absolute .scd path"),
  code: z.string().max(MAX_SCD_CODE_CHARS, `SuperCollider code exceeds maximum length (${MAX_SCD_CODE_CHARS} chars)`).describe("Valid sclang code to write to the file"),
  autoPlay: z.boolean().optional().default(true).describe("Evaluate immediately in running sclang session"),
  overwrite: z.boolean().optional().default(false).describe("Overwrite existing file")
});

const UPDATE_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Path to existing .scd file"),
  updatedCode: z.string().max(MAX_SCD_CODE_CHARS, `SuperCollider code exceeds maximum length (${MAX_SCD_CODE_CHARS} chars)`).optional().describe("Full new file content (replaces entire file)"),
  searchBlock: z.string().max(MAX_SCD_CODE_CHARS).optional().describe("Code block to find for surgical patch"),
  replaceBlock: z.string().max(MAX_SCD_CODE_CHARS).optional().describe("Replacement code block"),
  autoPlay: z.boolean().optional().default(true).describe("Re-evaluate in sclang after update")
}).refine(
  data => data.updatedCode !== undefined || (data.searchBlock !== undefined && data.replaceBlock !== undefined),
  {
    message: "Either updatedCode or both searchBlock and replaceBlock must be provided"
  }
);

const PLAY_SCD_FILE_SCHEMA = z.object({
  filePath: z.string().describe("Path to .scd file to play"),
  stopPrevious: z.boolean().optional().default(false).describe("Stop previous sound before playing (CmdPeriod.run)"),
  includeFiles: z.array(z.string()).optional().describe("Optional dependency .scd files to evaluate before this file (e.g., ['01_synths.scd'])")
});

const EXPORT_SCD_TO_WAV_SCHEMA = z.object({
  filePath: z.string().describe("Input .scd file path"),
  outputWavPath: z.string().optional().describe("Output audio file path (defaults to <filename>.<format> next to .scd)"),
  durationSeconds: z.number().finite().positive().max(3600).describe("Render duration in seconds"),
  sampleRate: z.number().int().min(8000).max(384000).optional().default(48000).describe("Sample rate for rendering"),
  bitDepth: z.enum(["int16", "int24", "float"]).optional().default("int24").describe("Sample format"),
  headerFormat: z.enum(["wav", "aiff", "caf", "flac"]).optional().default("wav").describe("Audio container format"),
  channels: z.number().int().min(1).max(128).optional().describe("Output channel count (defaults to active server outputBusChannels)"),
  renderMode: z.enum(["auto", "nrt", "realtime"]).optional().default("auto").describe("'auto' uses fast offline Score/Pattern NRT when possible with realtime fallback; 'nrt' forces offline NRT; 'realtime' forces live server recording"),
  includeFiles: z.array(z.string()).optional().describe("Optional dependency .scd files to include before rendering (e.g., ['01_synths.scd'])")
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

/**
 * Resolve workspace-contained `// @include "path.scd"` directives and explicit `includeFiles`
 * safely, preventing path escape, symlinks, and circular includes.
 */
function resolveScdWithIncludes(
  entryFullPath: string,
  entryCode: string,
  explicitIncludes: string[] = [],
  contextLabel: string = "scd",
  visited: Set<string> = new Set([entryFullPath]),
  sizeState?: { totalChars: number }
): string {
  const state = sizeState ?? { totalChars: entryCode.length };
  if (state.totalChars > MAX_EXPANDED_SCD_CHARS) {
    throw new Error(`Refusing ${contextLabel}: cumulative expanded .scd size exceeds ${MAX_EXPANDED_SCD_CHARS} chars.`);
  }
  const chunks: string[] = [];

  const loadInclude = (rawIncPath: string, baseDir: string): void => {
    const isExplicitRooted = rawIncPath.startsWith("/") || /^[A-Za-z]:/.test(rawIncPath);
    const candidate = isExplicitRooted ? rawIncPath : resolve(baseDir, rawIncPath);
    let safe = resolveSafeWorkspacePath(candidate, { ensureExtension: ".scd" });
    if (!existsSync(safe.fullPath) && !isExplicitRooted) {
      const rootSafe = resolveSafeWorkspacePath(rawIncPath, { ensureExtension: ".scd" });
      if (existsSync(rootSafe.fullPath)) {
        safe = rootSafe;
      }
    }
    if (visited.has(safe.fullPath)) {
      return;
    }
    if (!existsSync(safe.fullPath)) {
      throw new Error(`Included .scd file not found: ${safe.relativePath}`);
    }
    assertNotSymlink(safe.fullPath);
    visited.add(safe.fullPath);
    const incCode = readBoundedScdFile(safe.fullPath, safe.relativePath);
    state.totalChars += incCode.length;
    if (state.totalChars > MAX_EXPANDED_SCD_CHARS) {
      throw new Error(`Refusing ${contextLabel}: cumulative expanded .scd size exceeds ${MAX_EXPANDED_SCD_CHARS} chars.`);
    }
    chunks.push(resolveScdWithIncludes(safe.fullPath, incCode, [], contextLabel, visited, state));
  };

  for (const inc of explicitIncludes) {
    loadInclude(inc, dirname(entryFullPath));
  }

  const lines = entryCode.split(/\r?\n/);
  const bodyLines: string[] = [];
  for (const line of lines) {
    const match = line.trim().match(/^\/\/\s*@include\s+["']([^"']+)["'](?:\s*;)?$/);
    if (match) {
      loadInclude(match[1]!, dirname(entryFullPath));
    } else {
      bodyLines.push(line);
    }
  }

  const body = bodyLines.join("\n").trim();
  if (chunks.length === 0) {
    return body;
  }

  const ensureTerminated = (s: string): string => {
    const t = s.trim();
    if (!t) return t;
    return t.endsWith(";") ? t : `${t};`;
  };

  return [...chunks.map(ensureTerminated), body].filter(Boolean).join("\ns.sync;\n");
}

/**
 * Prepare user .scd code for safe live playback by inserting `s.sync;` after
 * `SynthDef(...).add;` when not already present, setting `thisProcess.nowExecutingPath`
 * for `loadRelative`/`resolveRelative`, and wrapping in `s.waitForBoot`.
 */
export function buildSafePlaybackCode(scdCode: string, sourceFilePath?: string): string {
  let prepared = scdCode;
  if (/SynthDef\s*\(/.test(prepared) && !/s\.sync/.test(prepared)) {
    prepared = prepared.replace(/\)\.add\s*;/g, ").add;\ns.sync;");
  }
  const escaped = escapeSclangString(prepared);
  const escapedSourcePath = sourceFilePath ? escapeSclangString(toSclangPath(sourceFilePath)) : "";
  return `
var cond = Condition.new;
var evalErr = nil;
var evalRes = nil;
var sourcePath = "${escapedSourcePath}";
s.waitForBoot({
  var fn;
  var prevPath = thisProcess.nowExecutingPath;
  s.sync;
  fn = "${escaped}".compile;
  if (fn.isNil) {
    evalErr = "Syntax error in .scd code";
  } {
    if (sourcePath.size > 0) {
      thisProcess.nowExecutingPath = sourcePath;
    };
    try {
      evalRes = fn.value;
      s.sync;
    } { |e|
      evalErr = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
    };
    if (sourcePath.size > 0) {
      thisProcess.nowExecutingPath = prevPath;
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

  assertNotSymlink(filePath);
  writeFileSync(filePath, formattedCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const resolvedCode = resolveScdWithIncludes(filePath, formattedCode, [], `create_scd_file (${relPath})`);
    const session = await ensureGlobalSession();
    const result = await session.evaluate(buildSafePlaybackCode(resolvedCode, filePath));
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
    const originalCode = readBoundedScdFile(filePath, relPath);
    if (args.searchBlock === undefined || args.replaceBlock === undefined) {
      throw new Error("searchBlock and replaceBlock are required when updatedCode is not provided");
    }
    newCode = applySearchReplace(originalCode, args.searchBlock, args.replaceBlock);
    if (newCode.length > MAX_EXPANDED_SCD_CHARS) {
      throw new Error(`Patched .scd content exceeds maximum length (${MAX_EXPANDED_SCD_CHARS} chars).`);
    }
  }

  assertNotSymlink(filePath);
  writeFileSync(filePath, newCode, "utf-8");

  let playResult: { output: string; error: string | null; returnValue: unknown } | null = null;
  if (args.autoPlay) {
    const resolvedCode = resolveScdWithIncludes(filePath, newCode, [], `update_scd_file (${relPath})`);
    const session = await ensureGlobalSession();
    const result = await session.evaluate(buildSafePlaybackCode(resolvedCode, filePath));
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
  const rawCode = readBoundedScdFile(filePath, relPath);
  const resolvedCode = resolveScdWithIncludes(
    filePath,
    rawCode,
    args.includeFiles ?? [],
    `play_scd_file (${relPath})`
  );

  const session = await ensureGlobalSession();

  if (args.stopPrevious) {
    await session.stopAll();
  }

  const result = await session.evaluate(buildSafePlaybackCode(resolvedCode, filePath));

  return {
    success: result.error === null,
    filePath: relPath,
    output: result.output,
    error: result.error,
    returnValue: result.returnValue
  };
}

function sampleFormatToSc(bitDepth: string): AudioSampleFormat {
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

  const headerFormat: AudioHeaderFormat = (args.headerFormat ?? "wav") as AudioHeaderFormat;
  const defaultExt = headerFormat === "aiff" ? ".aiff" : headerFormat === "caf" ? ".caf" : headerFormat === "flac" ? ".flac" : ".wav";

  let outputWavPath = args.outputWavPath;
  if (!outputWavPath) {
    const baseName = basename(filePath, ".scd");
    const dir = dirname(filePath);
    outputWavPath = resolve(dir, `${baseName}${defaultExt}`);
  } else {
    outputWavPath = resolveSafeWorkspacePath(outputWavPath, {
      ensureExtension: defaultExt,
      allowedExtensions: [".wav", ".aiff", ".aif", ".caf", ".flac"]
    }).fullPath;
  }

  assertNotSymlink(filePath);
  let scdCode = readBoundedScdFile(filePath, relPath);
  scdCode = resolveScdWithIncludes(
    filePath,
    scdCode,
    args.includeFiles ?? [],
    `export_scd_to_wav (${relPath})`
  );

  if (/SynthDef\s*\(/.test(scdCode) && !/s\.sync/.test(scdCode)) {
    scdCode = scdCode.replace(/\)\.add\s*;/g, ").add;\ns.sync;");
  }

  const session = await ensureGlobalSession();
  const rendered = await session.renderAudioFile({
    code: scdCode,
    outputPath: outputWavPath,
    duration: args.durationSeconds,
    sampleRate: args.sampleRate,
    headerFormat,
    sampleFormat: sampleFormatToSc(args.bitDepth || "int24"),
    channels: args.channels,
    renderMode: (args.renderMode ?? "auto") as RenderMode,
    sourceFilePath: filePath
  });

  const relOutputPath = relative(workspaceRoot, rendered.outputPath);

  return {
    success: true,
    inputFile: relPath,
    outputFile: relOutputPath,
    absoluteOutputPath: rendered.outputPath,
    fileSizeBytes: rendered.fileSizeBytes,
    durationSeconds: rendered.duration,
    sampleRate: rendered.sampleRate,
    bitDepth: rendered.sampleFormat,
    headerFormat: rendered.headerFormat,
    channels: rendered.channels,
    usedMode: rendered.usedMode,
    sclangOutput: rendered.sclangOutput,
    sclangError: rendered.sclangError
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
    description: "Play a .scd file from disk in the live sclang session. Supports workspace-safe '// @include \"...\"' directives, explicit includeFiles dependencies, and layering multiple files.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Path to .scd file to play" },
        stopPrevious: { type: "boolean", description: "Stop previous sound before playing (CmdPeriod.run)", default: false },
        includeFiles: { type: "array", items: { type: "string" }, description: "Optional dependency .scd files to evaluate before this file" }
      },
      required: ["filePath"]
    }
  },
  {
    name: "export_scd_to_wav",
    description: "Render any .scd file to WAV/AIFF/CAF/FLAC (mono, stereo, or multichannel) using fast offline NRT (Score/Pattern.asScore) with automatic fallback to timed server disk recording. Supports '// @include' and includeFiles.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Input .scd file path" },
        outputWavPath: { type: "string", description: "Output audio path (defaults to <filename>.<format> next to .scd)" },
        durationSeconds: { type: "number", description: "Render duration in seconds" },
        sampleRate: { type: "number", description: "Sample rate for rendering", default: 48000 },
        bitDepth: { type: "string", enum: ["int16", "int24", "float"], description: "Sample format", default: "int24" },
        headerFormat: { type: "string", enum: ["wav", "aiff", "caf", "flac"], description: "Container format", default: "wav" },
        channels: { type: "number", description: "Output channel count (defaults to active server outputBusChannels)" },
        renderMode: { type: "string", enum: ["auto", "nrt", "realtime"], description: "Render mode: auto, nrt, or realtime", default: "auto" },
        includeFiles: { type: "array", items: { type: "string" }, description: "Optional dependency .scd files to include before rendering" }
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
