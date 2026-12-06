#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ErrorCode,
  McpError
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { provisionRuntime, RuntimeInfo } from "./runtime/provisioner.js";
import {
  getOrCreateSession,
  shutdownGlobalSession,
  SCSession,
  ServerStatus,
  EvaluationResult
} from "./engine/scSession.js";

const SETUP_ENGINE_SCHEMA = z.object({
  forceReprovision: z.boolean().optional().default(false),
  sampleRate: z.number().optional().default(48000),
  blockSize: z.number().optional().default(64),
  device: z.string().optional()
});

const PLAY_CODE_SCHEMA = z.object({
  code: z.string(),
  timeout: z.number().optional().default(60000)
});

const STOP_ALL_SCHEMA = z.object({});

const LIST_AND_SET_AUDIO_DEVICE_SCHEMA = z.object({
  setDevice: z.string().optional()
});

const EXPORT_WAV_SCHEMA = z.object({
  code: z.string(),
  outputPath: z.string(),
  duration: z.number().optional().default(30),
  sampleRate: z.number().optional().default(48000)
});

const GET_STATUS_SCHEMA = z.object({});

class SuperColliderMCPServer {
  private server: Server;
  private runtime: RuntimeInfo | null = null;
  private session: SCSession | null = null;

  constructor() {
    this.server = new Server(
      {
        name: "supercollider-headless-mcp",
        version: "1.0.0"
      },
      {
        capabilities: {
          tools: {},
          prompts: {}
        }
      }
    );

    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "setup_engine",
          description: "Provision headless SuperCollider runtime (downloads if missing), boot scsynth, and load SynthDef library. Returns sample rate, audio device info, and version.",
          inputSchema: {
            type: "object",
            properties: {
              forceReprovision: { type: "boolean", description: "Force re-download and re-extract SuperCollider runtime", default: false },
              sampleRate: { type: "number", description: "Sample rate for scsynth", default: 48000 },
              blockSize: { type: "number", description: "Block size for scsynth", default: 64 },
              device: { type: "string", description: "Audio output device name or index" }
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
          name: "list_and_set_audio_device",
          description: "List available audio output devices (ServerOptions.outDevices). Optionally switch device and reboot scsynth.",
          inputSchema: {
            type: "object",
            properties: {
              setDevice: { type: "string", description: "Device name or index to switch to (optional)" }
            },
            required: []
          }
        },
        {
          name: "export_wav",
          description: "Render a self-contained SuperCollider pattern/score to a 24-bit WAV file using Non-Real-Time (Score.recordNRT) mode.",
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "SuperCollider pattern/score code to render" },
              outputPath: { type: "string", description: "Output WAV file path" },
              duration: { type: "number", description: "Render duration in seconds", default: 30 },
              sampleRate: { type: "number", description: "Sample rate for rendering", default: 48000 }
            },
            required: ["code", "outputPath"]
          }
        },
        {
          name: "get_status",
          description: "Get server status: boot state, CPU load, active synths, loaded SynthDefs, audio device info.",
          inputSchema: {
            type: "object",
            properties: {}
          }
        }
      ]
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case "setup_engine":
            return await this.handleSetupEngine(SETUP_ENGINE_SCHEMA.parse(args));
          case "play_code":
            return await this.handlePlayCode(PLAY_CODE_SCHEMA.parse(args));
          case "stop_all":
            return await this.handleStopAll(STOP_ALL_SCHEMA.parse(args));
          case "list_and_set_audio_device":
            return await this.handleListAndSetAudioDevice(LIST_AND_SET_AUDIO_DEVICE_SCHEMA.parse(args));
          case "export_wav":
            return await this.handleExportWav(EXPORT_WAV_SCHEMA.parse(args));
          case "get_status":
            return await this.handleGetStatus(GET_STATUS_SCHEMA.parse(args));
          default:
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
        }
      } catch (error) {
        if (error instanceof z.ZodError) {
          throw new McpError(ErrorCode.InvalidParams, `Invalid parameters: ${error.errors.map(e => e.message).join(", ")}`);
        }
        throw error;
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
1. Use \\\`s.sync\\\` before starting patterns to ensure SynthDefs are compiled
2. Use \\\`Pdef\\\` for persistent patterns that can be modified live
3. Use \\\`Pbrown\\\`, \\\`Prand\\\`, \\\`Pseq\\\`, \\\`Pseries\\\` for generative sequences
4. Use \\\`Pbind\\\` with \\\`\\\\degree\\\`, \\\`\\\\octave\\\`, \\\`\\\\dur\\\`, \\\`\\\\amp\\\` for note patterns
5. Use \\\`Pmono\\\` for monophonic synths (bass, lead)
6. Use \\\`Ppar\\\` for parallel pattern composition
7. Always clean up with \\\`Pdef(\\\\name).stop\\\` before redefining
8. Use the built-in SynthDefs: \\\\warmStrings, \\\\soloFlute, \\\\subBass, \\\\pluckSynth, \\\\kick, \\\\snare, \\\\hihat
9. Master limiter (\\\\mcpLimiter) is always active on output bus 0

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

Generate complete, working SuperCollider code for this composition.`,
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
1. Always use \\\`doneAction: 2\\\` in EnvGen for automatic synth cleanup
2. Use \\\`LeakDC.ar\\\` on audio outputs to prevent DC offset
3. Use \\\`Pan2.ar\\\` for stereo positioning with \\\`pan\\\` control
4. Scale amplitudes with \\\`amp\\\` control and envelope
5. Use \\\`gate\\\` for sustain/release control (1 = on, 0 = release)
6. Keep frequency modulation musical (use ratios, not absolute Hz offsets)
7. For filters: use \\\`RLPF\\\`, \\\`RHPF\\\`, \\\`BPF\\\` with \\\`cutoff\\\` and \\\`res\\\` controls
8. Add \\\`Limiter\\\` or \\\`tanh\\\` soft clipping for safety
9. Use \\\`Out.ar(out, sig)\\\` with \\\`out\\\` bus argument (default 0)
10. Register with \\\`.add\\\` to add to SynthDescLib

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

Generate a complete, well-commented SynthDef for the specified type with the requested features. Include example usage with Pbind.`,
          }
        }
      ]
    };
  }

  private async handleSetupEngine(args: z.infer<typeof SETUP_ENGINE_SCHEMA>) {
    this.runtime = await provisionRuntime(args.forceReprovision);
    this.session = await getOrCreateSession(this.runtime, {
      sampleRate: args.sampleRate,
      blockSize: args.blockSize,
      device: args.device
    });

    const status = await this.session.getStatus();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          runtime: {
            sclangPath: this.runtime.sclangPath,
            scsynthPath: this.runtime.scsynthPath,
            scDir: this.runtime.scDir,
            version: this.runtime.version,
            isManaged: this.runtime.isManaged
          },
          server: status
        }, null, 2)
      }]
    };
  }

  private async handlePlayCode(args: z.infer<typeof PLAY_CODE_SCHEMA>) {
    if (!this.session) {
      throw new McpError(ErrorCode.InvalidRequest, "Engine not initialized. Call setup_engine first.");
    }

    const result = await this.session.evaluate(args.code);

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

  private async handleStopAll(args: z.infer<typeof STOP_ALL_SCHEMA>) {
    if (!this.session) {
      throw new McpError(ErrorCode.InvalidRequest, "Engine not initialized. Call setup_engine first.");
    }

    await this.session.stopAll();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({ success: true, message: "All sound stopped (CmdPeriod.run)" }, null, 2)
      }]
    };
  }

  private async handleListAndSetAudioDevice(args: z.infer<typeof LIST_AND_SET_AUDIO_DEVICE_SCHEMA>) {
    if (!this.session) {
      throw new McpError(ErrorCode.InvalidRequest, "Engine not initialized. Call setup_engine first.");
    }

    const devices = await this.session.listAudioDevices();

    let message = `Available audio devices:\n${devices.map((d, i) => `${i}: ${d}`).join("\n")}`;

    if (args.setDevice) {
      await this.session.setAudioDevice(args.setDevice);
      message += `\n\nSwitched to device: ${args.setDevice}. Server rebooted.`;
    }

    return {
      content: [{
        type: "text",
        text: message
      }]
    };
  }

  private async handleExportWav(args: z.infer<typeof EXPORT_WAV_SCHEMA>) {
    if (!this.session) {
      throw new McpError(ErrorCode.InvalidRequest, "Engine not initialized. Call setup_engine first.");
    }

    const outputPath = await this.session.exportWav(args.code, args.outputPath, args.duration, args.sampleRate);

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          success: true,
          outputPath,
          duration: args.duration,
          sampleRate: args.sampleRate
        }, null, 2)
      }]
    };
  }

  private async handleGetStatus(args: z.infer<typeof GET_STATUS_SCHEMA>) {
    if (!this.session) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ success: false, error: "Engine not initialized. Call setup_engine first." }, null, 2)
        }]
      };
    }

    const status = await this.session.getStatus();

    return {
      content: [{
        type: "text",
        text: JSON.stringify({ success: true, status }, null, 2)
      }]
    };
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }
}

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