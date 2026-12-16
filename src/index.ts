#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  RootsListChangedNotificationSchema,
  ErrorCode,
  McpError
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { provisionRuntime, readResponseBufferWithLimit } from "./runtime/provisioner.js";
import { handleCliFlags } from "./cli/uninstall.js";
import {
  ensureGlobalSession,
  getGlobalSession,
  getOrCreateSession,
  shutdownGlobalSession
} from "./engine/scSession.js";
import {
  createScdFile,
  updateScdFile,
  playScdFile,
  exportScdToWav,
  SCD_FILE_TOOLS,
  SCD_FILE_SCHEMAS
} from "./tools/scdFiles.js";
import {
  inspectScClass,
  lookupScDocs,
  SC_DOCS_TOOLS,
  SC_DOCS_SCHEMAS
} from "./tools/scDocs.js";
import {
  addSkillFile,
  SKILL_FILE_TOOLS,
  SKILL_FILE_SCHEMAS
} from "./tools/skillFile.js";
import {
  getLogs,
  analyzeAudio,
  setControl,
  listAudioFiles,
  loadAudioBuffer,
  listAndConfigureMidi,
  OBSERVABILITY_TOOLS,
  OBSERVABILITY_SCHEMAS
} from "./tools/observability.js";
import {
  manageExtensions,
  EXTENSION_TOOLS,
  EXTENSION_SCHEMAS
} from "./tools/extensions.js";
import {
  learnSuperCollider,
  LEARNING_TOOLS,
  LEARNING_SCHEMAS
} from "./tools/learning.js";
import {
  assertChecksumDownloadPolicy,
  assertSafeAudioDeviceName
} from "./utils/sclangSecurity.js";
import { setClientWorkspaceRootsFromUris } from "./utils/pathSecurity.js";

function safeAudioDeviceSchema(fieldName: string) {
  return z.string().max(256).superRefine((val, ctx) => {
    try {
      assertSafeAudioDeviceName(val, fieldName);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }).optional();
}

const SETUP_ENGINE_SCHEMA = z.object({
  forceReprovision: z.boolean().optional().default(false),
  sampleRate: z.number().int().min(8000).max(384000).optional().default(48000),
  blockSize: z.number().int().min(1).max(8192).optional().default(64),
  device: safeAudioDeviceSchema("device"),
  outDevice: safeAudioDeviceSchema("outDevice"),
  inDevice: safeAudioDeviceSchema("inDevice"),
  numOutputBusChannels: z.number().int().min(1).max(128).optional().default(2),
  numInputBusChannels: z.number().int().min(0).max(128).optional().default(2),
  memSize: z.number().int().min(8192).max(2097152).optional().default(65536),
  numWireBufs: z.number().int().min(64).max(4096).optional().default(512),
  numBuffers: z.number().int().min(1024).max(65536).optional().default(2048),
  maxNodes: z.number().int().min(1024).max(65536).optional().default(2048),
  useSupernova: z.boolean().optional().default(false),
  enableLimiter: z.boolean().optional().default(true),
  limiterThreshold: z.number().finite().min(0.01).max(1.0).optional().default(0.95),
  releaseTag: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/).optional(),
  expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  requireChecksum: z.boolean().optional().default(true)
});

const MAX_SCLANG_CODE_CHARS = 512 * 1024;

const PLAY_CODE_SCHEMA = z.object({
  code: z.string().max(MAX_SCLANG_CODE_CHARS, `SuperCollider code exceeds maximum length (${MAX_SCLANG_CODE_CHARS} chars)`),
  timeout: z.number().int().min(1000).max(600000).optional().default(60000)
});

const STOP_ALL_SCHEMA = z.object({});

const SHUTDOWN_ENGINE_SCHEMA = z.object({});

const LIST_AND_SET_AUDIO_DEVICE_SCHEMA = z.object({
  setDevice: safeAudioDeviceSchema("setDevice"),
  setOutDevice: safeAudioDeviceSchema("setOutDevice"),
  setInDevice: safeAudioDeviceSchema("setInDevice")
});

const EXPORT_WAV_SCHEMA = z.object({
  code: z.string().max(MAX_SCLANG_CODE_CHARS, `SuperCollider code exceeds maximum length (${MAX_SCLANG_CODE_CHARS} chars)`),
  outputPath: z.string(),
  duration: z.number().finite().positive().max(3600).optional().default(30),
  sampleRate: z.number().int().min(8000).max(384000).optional().default(48000),
  bitDepth: z.enum(["int16", "int24", "float"]).optional().default("int24"),
  headerFormat: z.enum(["wav", "aiff", "caf", "flac"]).optional().default("wav"),
  channels: z.number().int().min(1).max(128).optional(),
  renderMode: z.enum(["auto", "nrt", "realtime"]).optional().default("auto")
});

const GET_STATUS_SCHEMA = z.object({});

const CHECK_UPDATES_SCHEMA = z.object({
  includePrerelease: z.boolean().optional().default(false).describe("Include pre-release versions (alpha, beta, rc)")
});

const INSPECT_SC_CLASS_SCHEMA = SC_DOCS_SCHEMAS.INSPECT_SC_CLASS_SCHEMA;
const LOOKUP_SC_DOCS_SCHEMA = SC_DOCS_SCHEMAS.LOOKUP_SC_DOCS_SCHEMA;

const CREATE_SCD_FILE_SCHEMA = SCD_FILE_SCHEMAS.CREATE_SCD_FILE_SCHEMA;
const UPDATE_SCD_FILE_SCHEMA = SCD_FILE_SCHEMAS.UPDATE_SCD_FILE_SCHEMA;
const PLAY_SCD_FILE_SCHEMA = SCD_FILE_SCHEMAS.PLAY_SCD_FILE_SCHEMA;
const EXPORT_SCD_TO_WAV_SCHEMA = SCD_FILE_SCHEMAS.EXPORT_SCD_TO_WAV_SCHEMA;
const ADD_SKILL_FILE_SCHEMA = SKILL_FILE_SCHEMAS.ADD_SKILL_FILE_SCHEMA;
const GET_LOGS_SCHEMA = OBSERVABILITY_SCHEMAS.GET_LOGS_SCHEMA;
const ANALYZE_AUDIO_SCHEMA = OBSERVABILITY_SCHEMAS.ANALYZE_AUDIO_SCHEMA;
const SET_CONTROL_SCHEMA = OBSERVABILITY_SCHEMAS.SET_CONTROL_SCHEMA;
const LIST_AUDIO_FILES_SCHEMA = OBSERVABILITY_SCHEMAS.LIST_AUDIO_FILES_SCHEMA;
const LOAD_AUDIO_BUFFER_SCHEMA = OBSERVABILITY_SCHEMAS.LOAD_AUDIO_BUFFER_SCHEMA;
const LIST_AND_CONFIGURE_MIDI_SCHEMA = OBSERVABILITY_SCHEMAS.LIST_AND_CONFIGURE_MIDI_SCHEMA;
const MANAGE_EXTENSIONS_SCHEMA = EXTENSION_SCHEMAS.MANAGE_EXTENSIONS_SCHEMA;
const LEARN_SUPERCOLLIDER_SCHEMA = LEARNING_SCHEMAS.LEARN_SUPERCOLLIDER_SCHEMA;

const SERVER_INSTRUCTIONS = `
SuperCollider Headless MCP Server — File-First Music Workflow

This server gives you a managed headless SuperCollider engine (sclang + scsynth) with a built-in SynthDef library.
All tools operate on .scd files in the user's workspace — persistent, Git-trackable compositions.

=== LIFECYCLE (AUTO-START + EXPLICIT SHUTDOWN) ===

- AUTO-START: You do NOT need to call setup_engine before making music — the engine automatically provisions and boots sclang + scsynth with defaults on the first music, synthesis, or introspection tool call (inspect_sc_class, create_scd_file, play_scd_file, play_code, export_scd_to_wav, etc.).
- CUSTOMIZE: Call setup_engine only if you need non-default sampleRate, channels, audio device, Supernova, or limiter settings.
- SILENCE vs SHUTDOWN: Call stop_all to silence sound while keeping the engine warm; call shutdown_engine when the user wants to stop/turn off SuperCollider completely and release audio devices and memory.

=== DOCUMENTATION & INTROSPECTION WORKFLOW (use BEFORE writing code) ===

0. VERIFY: Before writing any SuperCollider code, ALWAYS verify UGen/pattern arguments:
   → Call inspect_sc_class("ClassName") for exact method signatures, arg names, defaults, superclass chain
   → Call lookup_sc_docs("query") for official .schelp documentation with examples
   → Eliminates hallucinated UGen arguments without needing a separate LSP

=== FILE-FIRST WORKFLOW (follow this for all music tasks) ===

1. CREATE: When user asks to compose, make a beat, design a sound, or start a song:
   → Call create_scd_file to save code to .scd files in their project (e.g., "song/01_synths.scd", "song/02_patterns.scd", "song/03_arrangement.scd", "song/main.scd")
   → Set autoPlay: true to hear it immediately (or autoPlay: false on parts and autoPlay: true on main.scd)
   → This gives them permanent source files they can version-control

2. UPDATE: When user asks to tweak, adjust, modify, or iterate:
   → Call update_scd_file with searchBlock + replaceBlock for surgical edits
   → Or updatedCode for full rewrites
   → Set autoPlay: true — changes hot-swap live via Pdef (no audio dropouts)
   → Disk and live state stay synchronized

3. PLAY: When user wants to hear a saved composition:
   → Call play_scd_file — loads from disk, evaluates in live session (e.g., "song/main.scd")
   → Supports workspace-safe '// @include "01_synths.scd"' directives, includeFiles, and standard .loadRelative (thisProcess.nowExecutingPath is set automatically)
   → Use stopPrevious: false to layer files (01_synths.scd + 02_patterns.scd + 03_arrangement.scd)
   → Use stopPrevious: true to replace current sound

4. EXPORT: When user asks to bounce, render, download, or save audio:
   → Call export_scd_to_wav (e.g., filePath: "song/main.scd", outputWavPath: "song/render/song.wav") — fast offline NRT (Score & Pattern.asScore) + realtime fallback
   → Supports WAV/AIFF/CAF/FLAC, mono/stereo/multichannel, '// @include', includeFiles, and .loadRelative
   → Returns verified file path, size, duration, channels, and render mode

5. OBSERVABILITY, CONTROL & ECOSYSTEM:
   → get_logs: inspect asynchronous sclang/scsynth output (Poll.kr, late, alloc failed)
   → analyze_audio: measure live bus or exported file peak/RMS/DC/clipping/centroid
   → set_control: live node/group/bus/Ndef/tempo/limiter tweaks without rewriting files
   → list_audio_files & load_audio_buffer: discover & load workspace samples into ~mcpBuffers
   → list_and_configure_midi: inspect & connect MIDI ports
   → manage_extensions: install/uninstall sc3-plugins, Quarks, or add/remove workspace extension paths

=== WORKSPACE HELPERS & SECURITY MODEL ===
- Multi-file modular .scd: organize songs as main.scd + 01_synths.scd + 02_patterns.scd + 03_arrangement.scd + render/ (using '// @include "01_synths.scd"' or .loadRelative with a synchronous-when-booted guard).
- Audio samples: put files in the workspace, discover with list_audio_files, load into ~mcpBuffers[\\key] with load_audio_buffer.
- Extensions/Quarks: use manage_extensions (install_sc3_plugins, add_include_path, install_quark, uninstall_sc3_plugins, remove_include_path, uninstall_quark).
- Security model: sclang has no built-in language sandbox and executes with the host user's permissions by design (see SECURITY.md); file-tool paths stay scoped to the workspace and downloads verify SHA-256 checksums by default.

=== LEARNING SUPERCOLLIDER ===
- Call learn_supercollider for structured lessons, synthesis/pattern recipes, runnable starter .scd snippets, and an index of official HelpSource Tutorials & Guides.
- Teach users interactively by creating commented .scd files, playing them live, and showing parameters they can tweak with set_control or update_scd_file.

=== BUILT-IN SYNTHDEFS (always available) ===
\\warmStrings | \\soloFlute | \\subBass | \\pluckSynth | \\kick | \\snare | \\hihat | \\mcpLimiter

=== BEST PRACTICES FOR LLMs ===
- Always s.sync before starting patterns
- Use Pdef for persistent patterns (hot-swappable via update_scd_file)
- Use Pbind with \\degree, \\octave, \\dur, \\amp for notes
- Use Pmono for mono synths (bass, lead)
- Use Ppar for parallel composition
- Stop before redefining: Pdef(\\name).stop
- Master lookahead limiter (\\mcpLimiter) active by default (toggle via setup_engine or set_control)
- VERIFY ALL UGEN ARGS WITH inspect_sc_class BEFORE WRITING CODE
`;

const PKG_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version?: string };
    return pkg.version ?? "0.1.11";
  } catch {
    return "0.1.11";
  }
})();

class SuperColliderMCPServer {
  private server: Server;
  private rootsRefreshInFlight: Promise<void> | null = null;
  private hasAttemptedInitialRoots = false;

  constructor() {
    this.server = new Server(
      {
        name: "supercollider-headless-mcp",
        version: PKG_VERSION
      },
      {
        capabilities: {
          tools: {},
          prompts: {}
        },
        instructions: SERVER_INSTRUCTIONS
      }
    );

    this.server.oninitialized = () => {
      void this.triggerRootsRefresh();
    };

    this.setupHandlers();
  }

  private triggerRootsRefresh(): Promise<void> {
    const next = (this.rootsRefreshInFlight ?? Promise.resolve()).then(() =>
      this.doRefreshClientRoots()
    );
    this.rootsRefreshInFlight = next.finally(() => {
      if (this.rootsRefreshInFlight === next) {
        this.rootsRefreshInFlight = null;
      }
    });
    return this.rootsRefreshInFlight;
  }

  private async doRefreshClientRoots(): Promise<void> {
    this.hasAttemptedInitialRoots = true;
    if (process.env["SUPERCOLLIDER_MCP_WORKSPACE"]?.trim()) {
      return;
    }
    if (!this.server.getClientCapabilities()?.roots) {
      return;
    }
    try {
      const response = await this.server.listRoots(undefined, { timeout: 2000 });
      const uris = Array.isArray(response?.roots)
        ? response.roots.map(root => root.uri).filter((u): u is string => typeof u === "string")
        : [];
      setClientWorkspaceRootsFromUris(uris);
    } catch {
      // Client may reject or time out on roots/list; fall back to process.cwd()
    }
  }

  private setupHandlers(): void {
    this.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      await this.triggerRootsRefresh();
    });

    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "setup_engine",
          description: "Optional explicit setup: provision headless SuperCollider runtime, boot scsynth or supernova, and configure custom channels, memory, audio devices, or limiter settings. Note: the engine auto-starts with defaults on the first music/synthesis tool call.",
          inputSchema: {
            type: "object",
            properties: {
              forceReprovision: { type: "boolean", description: "Force re-download and re-extract SuperCollider runtime", default: false },
              sampleRate: { type: "number", description: "Sample rate for audio server", default: 48000 },
              blockSize: { type: "number", description: "Block size for audio server", default: 64 },
              device: { type: "string", description: "Unified audio device name or index" },
              outDevice: { type: "string", description: "Audio output device name (overrides device for output)" },
              inDevice: { type: "string", description: "Audio input device name (overrides device for input)" },
              numOutputBusChannels: { type: "number", description: "Number of output channels (e.g., 2 for stereo, 4/8/16+ for spatial/Ambisonics)", default: 2 },
              numInputBusChannels: { type: "number", description: "Number of input channels (0 to disable input)", default: 2 },
              memSize: { type: "number", description: "Real-time memory size in KB", default: 65536 },
              numWireBufs: { type: "number", description: "Max interconnect wire buffers", default: 512 },
              numBuffers: { type: "number", description: "Max server audio buffers", default: 2048 },
              maxNodes: { type: "number", description: "Max active synth/group nodes", default: 2048 },
              useSupernova: { type: "boolean", description: "Boot multicore Supernova instead of scsynth (enables ParGroup)", default: false },
              enableLimiter: { type: "boolean", description: "Enable multichannel lookahead limiter on output bus 0", default: true },
              limiterThreshold: { type: "number", description: "Limiter peak threshold (0.01..1.0)", default: 0.95 },
              releaseTag: { type: "string", description: "Optional pinned SuperCollider release tag (e.g., Version-3.13.0)" },
              expectedSha256: { type: "string", description: "Optional expected 64-hex SHA-256 digest for downloaded runtime archive" },
              requireChecksum: { type: "boolean", description: "Fail if no SHA-256 checksum can be verified during download (defaults to true)", default: true }
            },
            required: []
          }
        },
        {
          name: "play_code",
          description: "Evaluate arbitrary sclang code (SynthDef, Pdef, Tdef, Ndef, patterns, buffers, microtonal scales, etc.) and return console output/errors. Automatically syncs before/after for safe SynthDef compilation.",
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "SuperCollider code to evaluate" },
              timeout: { type: "number", description: "Evaluation timeout in ms", default: 60000 }
            },
            required: ["code"]
          }
        },
        {
          name: "stop_all",
          description: "Immediately silence all sound (CmdPeriod.run) while keeping scsynth booted and session alive.",
          inputSchema: {
            type: "object",
            properties: {}
          }
        },
        {
          name: "shutdown_engine",
          description: "Shut down the headless SuperCollider engine (sclang and scsynth/supernova), silencing all sound and releasing audio devices and memory. The engine automatically restarts on the next music/synthesis prompt or setup_engine call.",
          inputSchema: {
            type: "object",
            properties: {}
          }
        },
        {
          name: "list_and_set_audio_device",
          description: "List available audio output and input devices (ServerOptions.outDevices / inDevices). Optionally switch unified, output, or input device and reboot server.",
          inputSchema: {
            type: "object",
            properties: {
              setDevice: { type: "string", description: "Unified audio device name or index to switch to" },
              setOutDevice: { type: "string", description: "Output audio device name to switch to" },
              setInDevice: { type: "string", description: "Input audio device name to switch to" }
            },
            required: []
          }
        },
        {
          name: "export_wav",
          description: "Render self-contained SuperCollider code to WAV/AIFF/CAF/FLAC using fast offline NRT (Score/Pattern.asScore) with automatic realtime recording fallback.",
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "SuperCollider pattern/score/synth code to render" },
              outputPath: { type: "string", description: "Output audio file path" },
              duration: { type: "number", description: "Render duration in seconds", default: 30 },
              sampleRate: { type: "number", description: "Sample rate for rendering", default: 48000 },
              bitDepth: { type: "string", enum: ["int16", "int24", "float"], description: "Sample format", default: "int24" },
              headerFormat: { type: "string", enum: ["wav", "aiff", "caf", "flac"], description: "Container format", default: "wav" },
              channels: { type: "number", description: "Output channel count (defaults to active server outputBusChannels)" },
              renderMode: { type: "string", enum: ["auto", "nrt", "realtime"], description: "Render mode", default: "auto" }
            },
            required: ["code", "outputPath"]
          }
        },
        {
          name: "get_status",
          description: "Get server status: boot state, engine (scsynth/supernova), CPU load, active synths, loaded SynthDefs, channels, memory, limiter, and audio devices.",
          inputSchema: {
            type: "object",
            properties: {}
          }
        },
        {
          name: "check_updates",
          description: "Check npm registry for newer versions of supercollider-headless-mcp package.",
          inputSchema: {
            type: "object",
            properties: {
              includePrerelease: { type: "boolean", description: "Include pre-release versions (alpha, beta, rc)", default: false }
            },
            required: []
          }
        },
        ...SC_DOCS_TOOLS,
        ...SCD_FILE_TOOLS,
        ...SKILL_FILE_TOOLS,
        ...OBSERVABILITY_TOOLS,
        ...EXTENSION_TOOLS,
        ...LEARNING_TOOLS
      ]
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      if (!this.hasAttemptedInitialRoots && !this.rootsRefreshInFlight && this.server.getClientCapabilities()?.roots) {
        void this.triggerRootsRefresh();
      }
      if (this.rootsRefreshInFlight) {
        await this.rootsRefreshInFlight;
      }

      try {
        switch (name) {
          case "setup_engine":
            return await this.handleSetupEngine(SETUP_ENGINE_SCHEMA.parse(args));
          case "play_code":
            return await this.handlePlayCode(PLAY_CODE_SCHEMA.parse(args));
          case "stop_all":
            return await this.handleStopAll(STOP_ALL_SCHEMA.parse(args));
          case "shutdown_engine":
            return await this.handleShutdownEngine(SHUTDOWN_ENGINE_SCHEMA.parse(args));
          case "list_and_set_audio_device":
            return await this.handleListAndSetAudioDevice(LIST_AND_SET_AUDIO_DEVICE_SCHEMA.parse(args));
          case "export_wav":
            return await this.handleExportWav(EXPORT_WAV_SCHEMA.parse(args));
          case "get_status":
            return await this.handleGetStatus(GET_STATUS_SCHEMA.parse(args));
          case "check_updates":
            return await this.handleCheckUpdates(CHECK_UPDATES_SCHEMA.parse(args));
          case "inspect_sc_class":
            return await this.handleInspectScClass(INSPECT_SC_CLASS_SCHEMA.parse(args));
          case "lookup_sc_docs":
            return await this.handleLookupScDocs(LOOKUP_SC_DOCS_SCHEMA.parse(args));
          case "create_scd_file":
            return await this.handleCreateScdFile(CREATE_SCD_FILE_SCHEMA.parse(args));
          case "update_scd_file":
            return await this.handleUpdateScdFile(UPDATE_SCD_FILE_SCHEMA.parse(args));
          case "play_scd_file":
            return await this.handlePlayScdFile(PLAY_SCD_FILE_SCHEMA.parse(args));
          case "export_scd_to_wav":
            return await this.handleExportScdToWav(EXPORT_SCD_TO_WAV_SCHEMA.parse(args));
          case "add_skill_file":
            return await this.handleAddSkillFile(ADD_SKILL_FILE_SCHEMA.parse(args));
          case "get_logs":
            return this.jsonResponse(await getLogs(GET_LOGS_SCHEMA.parse(args)));
          case "analyze_audio":
            return this.jsonResponse(await analyzeAudio(ANALYZE_AUDIO_SCHEMA.parse(args)));
          case "set_control":
            return this.jsonResponse(await setControl(SET_CONTROL_SCHEMA.parse(args)));
          case "list_audio_files":
            return this.jsonResponse(await listAudioFiles(LIST_AUDIO_FILES_SCHEMA.parse(args)));
          case "load_audio_buffer":
            return this.jsonResponse(await loadAudioBuffer(LOAD_AUDIO_BUFFER_SCHEMA.parse(args)));
          case "list_and_configure_midi":
            return this.jsonResponse(await listAndConfigureMidi(LIST_AND_CONFIGURE_MIDI_SCHEMA.parse(args)));
          case "manage_extensions":
            return this.jsonResponse(await manageExtensions(MANAGE_EXTENSIONS_SCHEMA.parse(args)));
          case "learn_supercollider":
            return this.jsonResponse(await learnSuperCollider(LEARN_SUPERCOLLIDER_SCHEMA.parse(args)));
          default:
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
        }
      } catch (error) {
        if (error instanceof z.ZodError) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid parameters: ${error.issues.map(e => e.message).join(", ")}`);
        }
        if (error instanceof McpError) {
          throw error;
        }
        return {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }]
        };
      }
    });

    this.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: [
        {
          name: "compose_track",
          description: "Generate a complete multi-track composition using SuperCollider patterns",
          arguments: [
            { name: "style", description: "Musical style (ambient, techno, experimental, etc.)", required: true },
            { name: "duration", description: "Track duration in seconds", required: false },
            { name: "bpm", description: "Tempo in BPM", required: false },
            { name: "key", description: "Musical key (e.g., C, D#, F minor)", required: false },
            { name: "instruments", description: "Comma-separated list of instruments to use", required: false }
          ]
        },
        {
          name: "design_synth",
          description: "Design a custom SynthDef with specified characteristics",
          arguments: [
            { name: "type", description: "Synth type (pad, lead, bass, drum, texture, etc.)", required: true },
            { name: "features", description: "Desired features (FM, additive, subtractive, granular, etc.)", required: false },
            { name: "controls", description: "List of control parameters needed", required: false },
            { name: "polyphony", description: "Number of voices", required: false }
          ]
        },
        {
          name: "create_song_project",
          description: "Scaffold a clean multi-file .scd project structure (main.scd, 01_synths.scd, 02_patterns.scd, 03_arrangement.scd, render/) for a new song",
          arguments: [
            { name: "projectName", description: "Project folder name (e.g., 'my-song')", required: true },
            { name: "style", description: "Musical style (ambient, techno, experimental, etc.)", required: false },
            { name: "bpm", description: "Tempo in BPM", required: false },
            { name: "key", description: "Musical key (e.g., C major, D minor)", required: false }
          ]
        },
        {
          name: "status",
          description: "Check the headless SuperCollider engine status (without booting if stopped)",
          arguments: []
        },
        {
          name: "add_skill",
          description: "Add the SuperCollider Headless MCP SKILL.md guide to the current project root",
          arguments: [
            { name: "projectDir", description: "Target project directory or path (defaults to current workspace root)", required: false },
            { name: "overwrite", description: "Set to 'true' to overwrite an existing SKILL.md", required: false }
          ]
        },
        {
          name: "learn_supercollider",
          description: "Start an interactive, hands-on SuperCollider lesson with audible live examples and guided parameter experiments",
          arguments: [
            { name: "topic", description: "Topic ('overview', 'fundamentals', 'synthesis', 'patterns', 'effects_routing', 'sampling', 'spatial', 'live_coding', 'sound_recipes')", required: false },
            { name: "level", description: "Experience level ('beginner', 'intermediate', 'advanced')", required: false }
          ]
        },
        {
          name: "sound_recipe",
          description: "Break down how to design any target sound or musical texture in SuperCollider, build a commented .scd file, and guide live tweaking",
          arguments: [
            { name: "soundDescription", description: "Sound or musical idea you want to create (e.g., 'warm FM electric piano', 'dub techno chord', 'granular rain')", required: true },
            { name: "style", description: "Optional musical context or genre", required: false }
          ]
        }
      ]
    }));

    this.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      switch (name) {
        case "compose_track":
          return this.getComposeTrackPrompt(args);
        case "design_synth":
          return this.getDesignSynthPrompt(args);
        case "create_song_project":
          return this.getCreateSongProjectPrompt(args);
        case "status":
          return this.getStatusPrompt();
        case "add_skill":
          return this.getAddSkillPrompt(args);
        case "learn_supercollider":
          return this.getLearnSuperColliderPrompt(args);
        case "sound_recipe":
          return this.getSoundRecipePrompt(args);
        default:
          throw new McpError(ErrorCode.MethodNotFound, `Unknown prompt: ${name}`);
      }
    });
  }

  private getComposeTrackPrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const style = args?.[ "style" ] || "ambient";
    const duration = args?.[ "duration" ] || "120";
    const bpm = args?.[ "bpm" ] || "90";
    const key = args?.[ "key" ] || "C major";
    const instruments = args?.[ "instruments" ] || "warmStrings, soloFlute, subBass, pluckSynth";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Create a complete ${style} composition in SuperCollider using Pdef/Tdef patterns.

**Requirements:**
- Style: ${style}
- Duration: ~${duration} seconds
- Tempo: ${bpm} BPM
- Key: ${key}
- Instruments available: ${instruments}

**Best Practices to Follow:**
1. Use \`s.sync\` before starting patterns to ensure SynthDefs are compiled
2. Use \`Pdef\` for persistent patterns that can be modified live
3. Use \`Pbrown\`, \`Prand\`, \`Pseq\`, \`Pseries\` for generative sequences
4. Use \`Pbind\` with \`\\degree\`, \`\\octave\`, \`\\dur\`, \`\\amp\` for note patterns
5. Use \`Pmono\` for monophonic synths (bass, lead)
6. Use \`Ppar\` for parallel pattern composition
7. Always clean up with \`Pdef(\\name).stop\` before redefining
8. Use the built-in SynthDefs: \\warmStrings, \\soloFlute, \\subBass, \\pluckSynth, \\kick, \\snare, \\hihat
9. Master limiter (\\mcpLimiter) is always active on output bus 0

**Example Structure:**
\`\`\`supercollider
s.sync;

// Clear existing patterns
Pdef(\\all).stop;

// Define patterns
Pdef(\\bass, Pbind(
  \\instrument, \\subBass,
  \\degree, Pseq([0, 3, 5, 7], inf),
  \\octave, 3,
  \\dur, 0.5,
  \\amp, 0.4
));

Pdef(\\lead, Pbind(
  \\instrument, \\soloFlute,
  \\degree, Pseq([0, 2, 4, 5, 7, 9, 11, 12], inf),
  \\octave, 5,
  \\dur, Prand([0.25, 0.5, 0.75], inf),
  \\amp, 0.3
));

// Start all
Pdef(\\all, Ppar([Pdef(\\bass), Pdef(\\lead)])).play;
\`\`\`

Generate complete, working SuperCollider code for this composition. Verify UGen arguments with \`inspect_sc_class\` and save/play it with \`create_scd_file(..., autoPlay: true)\` — the SuperCollider engine starts automatically on the first tool call.`,
          }
        }
      ]
    };
  }

  private getDesignSynthPrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const type = args?.[ "type" ] || "pad";
    const features = args?.[ "features" ] || "subtractive, filter modulation";
    const controls = args?.[ "controls" ] || "freq, amp, gate, cutoff, res, attack, decay, sustain, release";
    const polyphony = args?.[ "polyphony" ] || "8";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Design a custom SynthDef in SuperCollider.

**Requirements:**
- Type: ${type}
- Features: ${features}
- Controls needed: ${controls}
- Polyphony: ${polyphony} voices

**SynthDef Best Practices:**
1. Always use \`doneAction: 2\` in EnvGen for automatic synth cleanup
2. Use \`LeakDC.ar\` on audio outputs to prevent DC offset
3. Use \`Pan2.ar\` for stereo positioning with \`pan\` control
4. Scale amplitudes with \`amp\` control and envelope
5. Use \`gate\` for sustain/release control (1 = on, 0 = release)
6. Keep frequency modulation musical (use ratios, not absolute Hz offsets)
7. For filters: use \`RLPF\`, \`RHPF\`, \`BPF\` with \`cutoff\` and \`res\` controls
8. Add \`Limiter\` or \`tanh\` soft clipping for safety
9. Use \`Out.ar(out, sig)\` with \`out\` bus argument (default 0)
10. Register with \`.add\` to add to SynthDescLib

**Template:**
\`\`\`supercollider
SynthDef(\\mySynth, { |out=0, freq=440, amp=0.5, gate=1,
  attack=0.1, decay=0.3, sustain=0.7, release=1.0,
  cutoff=2000, res=0.5, pan=0, ...otherControls|

  var sig, env, filter;

  env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);

  // Your synthesis code here
  sig = ...;

  // Filter
  filter = RLPF.ar(sig, cutoff, res);

  // Safety
  filter = LeakDC.ar(filter);
  filter = (filter * 2).tanh;  // soft clip

  // Output
  Out.ar(out, Pan2.ar(filter, pan, amp * env));

}).add;
\`\`\`

Generate a complete, well-commented SynthDef for the specified type with the requested features. Include example usage with Pbind. Verify UGen arguments with \`inspect_sc_class\` and save/play it with \`create_scd_file(..., autoPlay: true)\` — the SuperCollider engine starts automatically on the first tool call.`,
          }
        }
      ]
    };
  }

  private getCreateSongProjectPrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const projectName = args?.[ "projectName" ] || "my-song";
    const style = args?.[ "style" ] || "ambient";
    const bpm = args?.[ "bpm" ] || "90";
    const key = args?.[ "key" ] || "C major";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Scaffold a new SuperCollider song project in folder "${projectName}/" with four .scd files and a render/ folder for exports:

**Project Structure:**
\`\`\`
${projectName}/
├── main.scd           # Entry point (runs in both MCP & standalone SuperCollider IDE)
├── 01_synths.scd      # SynthDef definitions + shared buses
├── 02_patterns.scd    # Pdef patterns for each instrument/voice
├── 03_arrangement.scd # Song structure: intro, verse, chorus, outro, transitions
└── render/            # Exported audio files (e.g., render/${projectName}.wav)
\`\`\`

**Requirements:**
- Style: ${style}
- Tempo: ${bpm} BPM
- Key: ${key}
- Use built-in SynthDefs where possible: \\warmStrings, \\soloFlute, \\subBass, \\pluckSynth, \\kick, \\snare, \\hihat
- Define custom SynthDefs and any shared buses in 01_synths.scd (do NOT wrap 01–03 in s.waitForBoot)
- 02_patterns.scd: Define Pdefs for each voice (bass, lead, pads, drums, etc.)
- 03_arrangement.scd: Use Pdef(\\arrangement, Ppar([...])).play with Pseq/Ppar for song sections
- main.scd: Single entry point that loads 01_synths.scd -> 02_patterns.scd -> 03_arrangement.scd
- All files should be playable independently AND together via main.scd or play_scd_file

**File 1: 01_synths.scd**
- s.sync; SynthDef definitions; .add; s.sync

**File 2: 02_patterns.scd**
- s.sync; TempoClock.default.tempo = ${bpm} / 60;
- Pdef(\\bass, ...); Pdef(\\lead, ...); Pdef(\\drums, ...); etc.
- Each Pdef uses instruments from 01_synths.scd or built-ins

**File 3: 03_arrangement.scd**
- s.sync;
- Pdef(\\arrangement, Ppar([
    Pdef(\\bass),
    Pdef(\\lead),
    Pdef(\\drums),
    // ...
  ])).play;
- Or use Pseq for section-based arrangement

**File 4: main.scd**
- Use the synchronous-when-booted guard so main.scd works in BOTH MCP (play_scd_file + fast NRT export_scd_to_wav) AND standalone SuperCollider IDE:
\`\`\`supercollider
(
var run = {
	"01_synths.scd".loadRelative;
	s.sync;
	"02_patterns.scd".loadRelative;
	s.sync;
	"03_arrangement.scd".loadRelative;
};
if (s.serverRunning and: { thisThread.isKindOf(Routine) }) {
	run.value;
} {
	s.waitForBoot(run);
};
)
\`\`\`
(Alternatively, for MCP-only projects you can use \`// @include "01_synths.scd"\`, \`// @include "02_patterns.scd"\`, \`// @include "03_arrangement.scd"\`.)

**Exporting Audio:**
- Call \`export_scd_to_wav\` with \`filePath: "${projectName}/main.scd"\` and \`outputWavPath: "${projectName}/render/${projectName}.wav"\`.

Generate all four .scd files as separate create_scd_file calls (start with 01_synths.scd, autoPlay: false on 01–03 and autoPlay: true on main.scd). (The SuperCollider engine starts automatically when verifying classes or playing files.)`,
          }
        }
      ]
    };
  }

  private getStatusPrompt(): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Check the SuperCollider Headless MCP engine status:

1. Call \`get_status\` (do not call \`setup_engine\` unless the user specifically asked to start or reconfigure the engine).
2. Summarize the results concisely for the user:
   - If stopped: report that the engine is currently stopped and will start automatically on the next music/synthesis prompt (or via \`setup_engine\` for custom settings).
   - If running: report engine (\`scsynth\` vs \`supernova\`), boot state, CPU load, active synth count, sample rate, block size, active audio output/input devices, limiter state, and loaded SynthDefs.`
          }
        }
      ]
    };
  }

  private getAddSkillPrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const projectDir = args?.[ "projectDir" ];
    const overwrite = args?.[ "overwrite" ] === "true";

    const targetHint = projectDir
      ? `Use \`${projectDir}\` as the target project directory.`
      : "Use the current workspace/project root directory (resolve the user's active project root rather than the MCP server's home directory if they differ).";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Add the SuperCollider Headless MCP \`SKILL.md\` guide to the project:

1. ${targetHint}
2. Call \`add_skill_file\` with \`targetPath\` set to \`<projectRoot>/SKILL.md\` and \`overwrite: ${overwrite}\`.
3. If \`SKILL.md\` already exists and \`overwrite\` is \`false\`, let the user know and ask whether they want to overwrite it.
4. Once written, confirm the exact file path and briefly note that AI assistants in this project will now follow the verified SuperCollider \`.scd\` workflow (\`inspect_sc_class\` -> \`create_scd_file\` -> \`update_scd_file\` -> \`play_scd_file\` -> \`export_scd_to_wav\`).`
          }
        }
      ]
    };
  }

  private getLearnSuperColliderPrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const topic = args?.["topic"] || "overview";
    const level = args?.["level"] || "beginner";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Teach me SuperCollider interactively using live audible examples!

- Topic: ${topic}
- Level: ${level}

**Teaching Workflow:**
1. Call \`learn_supercollider\` with \`topic: "${topic}"\` to fetch the structured lesson, key concepts, official HelpSource guide paths, and runnable example.
2. Explain the core mental model clearly in plain language (keep jargon approachable for a ${level} learner).
3. Create and play the lesson's \`.scd\` file using \`create_scd_file(..., autoPlay: true)\` (the SuperCollider engine boots automatically on the first playback or \`inspect_sc_class\` / \`lookup_sc_docs\` call).
4. Give me 2-3 small, fun experiments to try next (e.g., tweaking a cutoff, ratio, scale, or tempo live via \`set_control\` or \`update_scd_file\`), and ask if I'm ready for the next experiment or next topic!`
          }
        }
      ]
    };
  }

  private getSoundRecipePrompt(args?: Record<string, string>): { messages: Array<{ role: string; content: { type: string; text: string } }> } {
    const soundDescription = args?.["soundDescription"] || "warm analog pad";
    const style = args?.["style"] || "electronic";

    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Help me learn how to synthesize and compose this sound in SuperCollider:

- Target sound: ${soundDescription}
- Musical context: ${style}

**Workflow:**
1. Call \`learn_supercollider\` with \`goal: ${JSON.stringify(soundDescription)}\` to check matching recipes, lessons, and official HelpSource guides.
2. Call \`inspect_sc_class\` / \`lookup_sc_docs\` on every UGen and Pattern you plan to use so all argument names and defaults are verified.
3. Explain *why* each building block is chosen (oscillator/exciter -> modulator/envelope -> filter/resonator -> spatial/FX -> pattern).
4. Save a clean, well-commented \`.scd\` file via \`create_scd_file(..., autoPlay: true)\` so I can hear it right away.
5. List 3-4 signature parameters I can tweak live with \`set_control\` or \`update_scd_file\` to sculpt the sound into my own.`
          }
        }
      ]
    };
  }

  private async handleSetupEngine(args: z.infer<typeof SETUP_ENGINE_SCHEMA>) {
    const requireChecksum = args.requireChecksum ?? true;
    assertChecksumDownloadPolicy(
      { requireChecksum, expectedSha256: args.expectedSha256 },
      "setup_engine"
    );
    if (args.forceReprovision) {
      await shutdownGlobalSession();
    }
    const runtime = await provisionRuntime(args.forceReprovision, {
      releaseTag: args.releaseTag,
      expectedSha256: args.expectedSha256,
      requireChecksum
    });
    const session = await getOrCreateSession(runtime, {
      sampleRate: args.sampleRate,
      blockSize: args.blockSize,
      device: args.device,
      outDevice: args.outDevice,
      inDevice: args.inDevice,
      numOutputBusChannels: args.numOutputBusChannels,
      numInputBusChannels: args.numInputBusChannels,
      memSize: args.memSize,
      numWireBufs: args.numWireBufs,
      numBuffers: args.numBuffers,
      maxNodes: args.maxNodes,
      useSupernova: args.useSupernova,
      enableLimiter: args.enableLimiter,
      limiterThreshold: args.limiterThreshold
    });

    const status = await session.getStatus();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          runtime: {
            sclangPath: runtime.sclangPath,
            scsynthPath: runtime.scsynthPath,
            supernovaPath: runtime.supernovaPath,
            scDir: runtime.scDir,
            version: runtime.version,
            isManaged: runtime.isManaged,
            sha256: runtime.sha256,
            checksumVerified: runtime.checksumVerified,
            integrityWarning: runtime.integrityWarning
          },
          server: status
        }, null, 2)
      }]
    };
  }

  private async handleShutdownEngine(_args: z.infer<typeof SHUTDOWN_ENGINE_SCHEMA>) {
    const stopped = await shutdownGlobalSession();
    return this.jsonResponse({
      success: true,
      stopped,
      running: false,
      message: stopped
        ? "SuperCollider engine shut down (sclang and scsynth stopped)."
        : "SuperCollider engine was already stopped."
    });
  }

  private async handlePlayCode(args: z.infer<typeof PLAY_CODE_SCHEMA>) {
    // sclang evaluation is intentionally unrestricted by design (see SECURITY.md).
    const session = await ensureGlobalSession();
    const result = await session.evaluate(args.code, args.timeout);

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: result.error === null,
          output: result.output,
          error: result.error,
          returnValue: result.returnValue,
          marker: result.marker
        }, null, 2)
      }]
    };
  }

  private async handleStopAll(_args: z.infer<typeof STOP_ALL_SCHEMA>) {
    const session = getGlobalSession();
    if (!session || !session.isRunning()) {
      return this.jsonResponse({
        success: true,
        wasRunning: false,
        message: "SuperCollider engine is not running (nothing to silence)."
      });
    }

    await session.stopAll();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({ success: true, wasRunning: true, message: "All sound stopped (CmdPeriod.run)" }, null, 2)
      }]
    };
  }

  private async handleListAndSetAudioDevice(args: z.infer<typeof LIST_AND_SET_AUDIO_DEVICE_SCHEMA>) {
    const session = await ensureGlobalSession();

    const devices = await session.listAudioDevices();
    let switched: Record<string, string> | undefined;

    if (args.setDevice || args.setOutDevice || args.setInDevice) {
      await session.setAudioDevices({
        device: args.setDevice,
        outDevice: args.setOutDevice,
        inDevice: args.setInDevice
      });
      switched = {};
      if (args.setDevice) switched["device"] = args.setDevice;
      if (args.setOutDevice) switched["outDevice"] = args.setOutDevice;
      if (args.setInDevice) switched["inDevice"] = args.setInDevice;
    }

    return this.jsonResponse({
      success: true,
      ...devices,
      switched: switched ?? null
    });
  }

  private async handleExportWav(args: z.infer<typeof EXPORT_WAV_SCHEMA>) {
    // sclang evaluation is intentionally unrestricted; outputPath remains workspace-contained (see SECURITY.md).
    const session = await ensureGlobalSession();

    const rendered = await session.renderAudioFile({
      code: args.code,
      outputPath: args.outputPath,
      duration: args.duration,
      sampleRate: args.sampleRate,
      headerFormat: args.headerFormat,
      sampleFormat: args.bitDepth,
      channels: args.channels,
      renderMode: args.renderMode
    });

    return this.jsonResponse({
      success: true,
      ...rendered
    });
  }

  private async handleGetStatus(_args: z.infer<typeof GET_STATUS_SCHEMA>) {
    const session = getGlobalSession();
    if (!session || !session.isRunning()) {
      return this.jsonResponse({
        success: true,
        running: false,
        booted: false,
        status: null,
        mcpVersion: PKG_VERSION,
        message: "SuperCollider engine is stopped. It starts automatically on any music/synthesis prompt or setup_engine call."
      });
    }

    const status = await session.getStatus();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({ success: true, running: true, status, mcpVersion: PKG_VERSION }, null, 2)
      }]
    };
  }

  private async fetchNpmRegistryJson<T>(initialUrl: string): Promise<T> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= 5; hop++) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "registry.npmjs.org") {
        throw new Error(`Refusing unexpected npm registry URL: ${currentUrl}`);
      }
      const response = await fetch(currentUrl, {
        headers: { "Accept": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000)
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`npm registry redirect (${response.status}) missing Location header`);
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      if (!response.ok) {
        throw new Error(`npm registry error: ${response.status}`);
      }
      const buf = await readResponseBufferWithLimit(response, 5 * 1024 * 1024, "npm registry response");
      return JSON.parse(buf.toString("utf-8")) as T;
    }
    throw new Error(`Too many redirects while fetching ${initialUrl}`);
  }

  private async handleCheckUpdates(args: z.infer<typeof CHECK_UPDATES_SCHEMA>) {
    const packageName = "supercollider-headless-mcp";
    const currentVersion = PKG_VERSION;

    try {
      const url = `https://registry.npmjs.org/${packageName}/latest`;
      const data = await this.fetchNpmRegistryJson<{ version: string; dist: { tarball: string }; time: { modified: string } }>(url);
      const latestVersion = data.version;

      // Also check for pre-release if requested
      let latestPrerelease = null;
      if (args.includePrerelease) {
        const allUrl = `https://registry.npmjs.org/${packageName}`;
        try {
          const allData = await this.fetchNpmRegistryJson<{ versions: Record<string, any>; "dist-tags": Record<string, string> }>(allUrl);
          const versions = Object.keys(allData.versions).sort((a, b) => {
            // Simple semver comparison
            const pa = a.split('.').map(Number);
            const pb = b.split('.').map(Number);
            for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
              const ca = pa[i] || 0;
              const cb = pb[i] || 0;
              if (ca !== cb) return ca - cb;
            }
            return 0;
          });
          latestPrerelease = versions[versions.length - 1];
        } catch {
          // ignore optional prerelease lookup failure
        }
      }

      const hasUpdate = this.compareVersions(currentVersion, latestVersion) < 0;
      const hasPrereleaseUpdate = latestPrerelease && this.compareVersions(currentVersion, latestPrerelease) < 0;

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            currentVersion,
            latestVersion,
            latestPrerelease,
            hasUpdate,
            hasPrereleaseUpdate,
            updateCommand: hasUpdate ? `npm install -g ${packageName}@latest` : null,
            prereleaseCommand: hasPrereleaseUpdate ? `npm install -g ${packageName}@next` : null,
            registryUrl: `https://www.npmjs.com/package/${packageName}`
          }, null, 2)
        }]
      };
    } catch (error) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: false,
            currentVersion,
            error: error instanceof Error ? error.message : String(error)
          }, null, 2)
        }]
      };
    }
  }

  private compareVersions(a: string, b: string): number {
    const pa = a.split('.').map(v => parseInt(v.replace(/[^\d]/g, '')) || 0);
    const pb = b.split('.').map(v => parseInt(v.replace(/[^\d]/g, '')) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const ca = pa[i] || 0;
      const cb = pb[i] || 0;
      if (ca !== cb) return ca - cb;
    }
    return 0;
  }

  private async handleInspectScClass(args: z.infer<typeof INSPECT_SC_CLASS_SCHEMA>) {
    const result = await inspectScClass(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private async handleLookupScDocs(args: z.infer<typeof LOOKUP_SC_DOCS_SCHEMA>) {
    const result = await lookupScDocs(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private async handleCreateScdFile(args: z.infer<typeof CREATE_SCD_FILE_SCHEMA>) {
    const result = await createScdFile(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private async handleUpdateScdFile(args: z.infer<typeof UPDATE_SCD_FILE_SCHEMA>) {
    const result = await updateScdFile(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private async handlePlayScdFile(args: z.infer<typeof PLAY_SCD_FILE_SCHEMA>) {
    const result = await playScdFile(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private async handleExportScdToWav(args: z.infer<typeof EXPORT_SCD_TO_WAV_SCHEMA>) {
    const result = await exportScdToWav(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  private jsonResponse(payload: unknown) {
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]
    };
  }

  private async handleAddSkillFile(args: z.infer<typeof ADD_SKILL_FILE_SCHEMA>) {
    const result = await addSkillFile(args);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
    };
  }

  async run(): Promise<void> {
    this.server.onclose = async () => {
      await shutdownGlobalSession();
    };
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }
}

const cliResult = handleCliFlags(process.argv.slice(2));
if (cliResult.handled) {
  process.exitCode = cliResult.exitCode;
} else {
  const server = new SuperColliderMCPServer();
  server.run().catch(console.error);

  // Handle graceful shutdown
  process.on("SIGINT", async () => {
    await shutdownGlobalSession();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    await shutdownGlobalSession();
    process.exit(0);
  });
}