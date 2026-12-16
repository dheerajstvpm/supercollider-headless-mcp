# SuperCollider Headless MCP Server

[![npm version](https://img.shields.io/npm/v/supercollider-headless-mcp.svg)](https://www.npmjs.com/package/supercollider-headless-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![Status: Active Development](https://img.shields.io/badge/status-active%20development-orange.svg)](https://github.com/dheerajstvpm/supercollider-headless-mcp)

An **Model Context Protocol (MCP) server** that gives any MCP-compatible LLM unrestricted access to **SuperCollider** audio synthesis (`scsynth`) and algorithmic composition (`sclang`) — **zero manual installation required**.

## 🚀 One-Command Installation

```bash
npx -y supercollider-headless-mcp
```

That's it. The server automatically:
1. Downloads the latest official SuperCollider release for your platform (Windows/macOS/Linux)
2. Extracts it to `~/.supercollider-mcp/runtime/` (no admin rights needed)
3. Prunes IDE/GUI bloat, keeping only `sclang`, `scsynth`, `SCClassLibrary`, `plugins`, and runtime libraries
4. Boots `scsynth` in headless mode with a versatile starter SynthDef library
5. Exposes **23 MCP tools + 7 reusable prompts** (exposed as `/` slash commands in compatible clients) for audio synthesis, spatial/multichannel audio, algorithmic composition, interactive SuperCollider learning, live observability, MIDI, extensions (`sc3-plugins`/Quarks), and **file-first music workflows** — with **automatic engine startup** on your first music prompt and explicit **`shutdown_engine`** cleanup

## 📦 Adding to Your MCP Client

### Fastest: Ask Your Coding Agent
If you're using an agentic harness (Claude Code, Cursor, Cline, Windsurf, Copilot, or Antigravity), ask it directly:

> *"Add `npx -y supercollider-headless-mcp` as an MCP server."*

*(Tip: If your agent has web access and you want it to check client-specific quirks—like `SUPERCOLLIDER_MCP_WORKSPACE` for Google Antigravity—point it to `https://github.com/dheerajstvpm/supercollider-headless-mcp#readme`, or expand the notes below. Chat-only clients without file/shell access like Claude Desktop still require adding the JSON manually, and most clients need a reload/restart after editing config.)*

### Standard JSON (`Cursor`, `Cline`, `Windsurf`, `Claude Desktop`, `Antigravity` global)

```json
{
  "mcpServers": {
    "supercollider": {
      "command": "npx",
      "args": ["-y", "supercollider-headless-mcp"]
    }
  }
}
```

<details>
<summary><strong>Client-specific commands, file paths &amp; notes</strong> (Claude Code, VS Code, Cursor, Cline, Windsurf, Google Antigravity)</summary>

| Client | Config Location / Command |
|--------|---------------------------|
| **Claude Code** | `claude mcp add supercollider -- npx -y supercollider-headless-mcp@latest` |
| **VS Code (Copilot)** | `.vscode/mcp.json` (uses `"servers"` root key — see below) |
| **Cursor** | `.cursor/mcp.json` (or Settings → MCP → Add server) |
| **Cline** | `.cline/mcp_settings.json` (or Settings → MCP Servers → Add) |
| **Windsurf** | Settings → MCP → Add server |
| **Google Antigravity** | Repo plugin `.agents/plugins/supercollider/mcp_config.json` (recommended) or `~/.gemini/config/mcp_config.json` |

- **VS Code / Copilot (`.vscode/mcp.json`):** Uses `"servers"` instead of `"mcpServers"`:
  ```json
  {
    "servers": {
      "supercollider": {
        "command": "npx",
        "args": ["-y", "supercollider-headless-mcp"],
        "env": {}
      }
    }
  }
  ```
- **Google Antigravity:** Does not read `.vscode/mcp.json` or expand `cwd` / `${workspaceFolder}`. Add `"env": { "SUPERCOLLIDER_MCP_WORKSPACE": "/absolute/path/to/your-music-repo" }` inside `"supercollider"` above—either in `~/.gemini/config/mcp_config.json` (**Additional Options `...` → MCP Servers → Manage MCP Servers → View raw config**) or, for repo-scoped overrides, at `.agents/plugins/supercollider/mcp_config.json` alongside `.agents/plugins/supercollider/plugin.json`:
  ```json
  {
    "name": "supercollider",
    "displayName": "SuperCollider"
  }
  ```
  > Enable the workspace `supercollider` plugin once in Antigravity's Plugins manager if it starts disabled, then reload/start a new session.

</details>

---

## 🗑 Removing the MCP Server & Local Cache

Run the built-in cross-platform uninstall command to remove the downloaded SuperCollider runtime, synthdefs, and managed `sc3-plugins` (`~/.supercollider-mcp`):

```bash
npx -y supercollider-headless-mcp --uninstall
```

To **also** strip `"supercollider"` from project-local `.vscode/mcp.json`, `.cursor/mcp.json`, `.cline/mcp_settings.json`, and remove a project `SKILL.md` in the current directory:

```bash
npx -y supercollider-headless-mcp --uninstall --remove-local-config
```

Then remove any client-level registration if applicable:
- **Claude Code:** `claude mcp remove supercollider`
- **Global / Antigravity MCP settings (Claude Desktop / Windsurf / Google Antigravity):** Delete the `"supercollider"` entry from your global config (e.g., `~/.gemini/config/mcp_config.json`) or remove `.agents/plugins/supercollider/` / `~/.gemini/config/plugins/supercollider/`, then reload the client.
- **Global npm package (only if installed with `-g`):** `npm uninstall -g supercollider-headless-mcp`

## 🛠 Available Tools

### 1. `setup_engine` *(Optional — Auto-Starts by Default)*
The engine automatically provisions and boots with defaults on your first music/synthesis prompt (`play_code`, `create_scd_file`, `play_scd_file`, `inspect_sc_class`, etc.). Call `setup_engine` when you want to customize I/O channels, sample rate, audio device, `supernova`, memory, limiter, or capability opt-ins, or force a runtime reprovision.

```typescript
await mcp.callTool("setup_engine", {
  forceReprovision: false,  // Force re-download
  sampleRate: 48000,        // Sample rate
  blockSize: 64,            // Block size
  numOutputBusChannels: 2,  // 2 for stereo, 4/8/16+ for spatial/Ambisonics
  numInputBusChannels: 2,   // 0 to disable input
  memSize: 65536,           // Real-time memory in KB (64 MB default)
  numWireBufs: 512,
  useSupernova: false,      // Boot multicore supernova instead of scsynth
  enableLimiter: true,      // Lookahead multichannel limiter on bus 0
  device: "default"         // Or use outDevice / inDevice separately
});
```

**Returns:** Runtime paths, version, sample rate, audio device, block size, loaded SynthDefs.

---

### 2. `inspect_sc_class` ⭐ NEW
**Compiler introspection** — inspect any SuperCollider class via reflection. Returns exact class hierarchy, all class/instance methods with argument names and default values. Eliminates hallucinated UGen arguments.

```typescript
await mcp.callTool("inspect_sc_class", {
  className: "SinOsc"  // or "RLPF", "Pbind", "Env", "Scale", "UGen"
});
```

**Returns:** Structured JSON with:
- `className`, `superclass`, `isUGen`
- `classMethods[]`: `{ name, argNames[], defaults[], numArgs }`
- `instanceMethods[]`: `{ name, argNames[], defaults[], numArgs, definingClass }`
- `allUGenSubclasses[]` (when querying "UGen")

---

### 3. `lookup_sc_docs` ⭐ NEW
**Official documentation lookup** — searches `.schelp` files via `SCDoc`, falls back to HelpSource directory search. Parses and strips `.schelp` tags into clean Markdown with summary, arguments, and runnable examples.

```typescript
await mcp.callTool("lookup_sc_docs", {
  query: "SinOsc"  // or "PmonoArtic", "Granular Synthesis", "Ndef"
});
```

**Returns:** `{ markdown: "clean documentation...", rawContent: "original .schelp" }`

---

### 4. `play_code`
Evaluate arbitrary `sclang` code — SynthDefs, Pdefs, Tdefs, Ndefs, patterns, buffers, microtonal scales.

```typescript
await mcp.callTool("play_code", {
  code: `
    s.sync;
    Pdef(\\ambient, Pbind(
      \\instrument, \\warmStrings,
      \\degree, Pseq([0, 2, 4, 5, 7, 9, 11, 12], inf),
      \\dur, 0.5,
      \\amp, 0.3
    )).play;
  `,
  timeout: 60000
});
```

**Returns:** Console output, errors, return value. Automatically wraps code with `s.sync` before/after for safe SynthDef compilation.

---

### 5. `stop_all`
Immediately silence all sound (`CmdPeriod.run`) while keeping `scsynth` booted.

```typescript
await mcp.callTool("stop_all", {});
```

---

### `shutdown_engine`
Shut down the headless SuperCollider engine (`sclang` and `scsynth`/`supernova`) completely, releasing audio devices and memory. It will automatically restart on the next music/synthesis prompt or `setup_engine` call.

```typescript
await mcp.callTool("shutdown_engine", {});
```

---

### 6. `list_and_set_audio_device`
List available output devices (`ServerOptions.outDevices`). Optionally switch device and reboot `scsynth`.

```typescript
// List devices
await mcp.callTool("list_and_set_audio_device", {});

// Switch device
await mcp.callTool("list_and_set_audio_device", { setDevice: "Headphones" });
```

---

### 7. `export_wav`
Render a self-contained pattern/score to a 24-bit `.wav` file using Non-Real-Time mode (`Score.recordNRT`).

```typescript
await mcp.callTool("export_wav", {
  code: `
    Pdef(\\render, Pbind(
      \\instrument, \\warmStrings,
      \\degree, Pseq([0, 2, 4, 5, 7, 9, 11, 12], 2),
      \\dur, 0.5,
      \\amp, 0.4
    )).play;
  `,
  outputPath: "./output/ambient-track.wav",
  duration: 30,
  sampleRate: 48000
});
```

---

### 8. `get_status`
Get server boot state, CPU load, active synths, loaded SynthDefs, audio device info.

```typescript
await mcp.callTool("get_status", {});
```

---

### 9. `check_updates`
Check npm registry for newer versions of `supercollider-headless-mcp`.

```typescript
await mcp.callTool("check_updates", { includePrerelease: false });
```

---

### 10. `create_scd_file` ⭐ NEW
Create a new `.scd` SuperCollider file in the workspace, optionally evaluating it live. Creates parent directories, ensures proper `( ... )` block wrapping.

```typescript
await mcp.callTool("create_scd_file", {
  filePath: "my-song/01_synths.scd",    // Relative to workspace or absolute
  code: `
    s.sync;
    SynthDef(\\myPad, { |out=0, freq=440, amp=0.3, gate=1, cutoff=2000, res=0.5|
      var sig = Saw.ar([freq, freq*1.01]) * 0.5;
      sig = RLPF.ar(sig, cutoff, res);
      sig = LeakDC.ar(sig);
      Out.ar(out, Pan2.ar(sig, 0, amp * EnvGen.kr(Env.asr(0.5, 1, 2), gate, doneAction: 2)));
    }).add;
    s.sync;
  `,
  autoPlay: true,      // Evaluate immediately in sclang (default: true)
  overwrite: false     // Overwrite existing file (default: false)
});
```

**Returns:** Saved file path, absolute path, and live evaluation output/errors.

---

### 11. `update_scd_file` ⭐ NEW
Update an existing `.scd` file with full replacement **or** surgical search/replace patch. Re-evaluates in sclang with Pdef hot-swapping for seamless live updates.

**Full replacement:**
```typescript
await mcp.callTool("update_scd_file", {
  filePath: "my-song/01_synths.scd",
  updatedCode: `
    s.sync;
    SynthDef(\\myPad, { |out=0, freq=440, amp=0.4, gate=1, cutoff=3000, res=0.3|
      var sig = Saw.ar([freq, freq*1.01]) * 0.6;
      sig = RLPF.ar(sig, cutoff, res);
      sig = LeakDC.ar(sig);
      Out.ar(out, Pan2.ar(sig, 0, amp * EnvGen.kr(Env.asr(0.5, 1, 2), gate, doneAction: 2)));
    }).add;
    s.sync;
  `,
  autoPlay: true
});
```

**Surgical patch (change just one Pdef/SynthDef):**
```typescript
await mcp.callTool("update_scd_file", {
  filePath: "my-song/02_patterns.scd",
  searchBlock: `Pdef(\\bass, Pbind(
  \\instrument, \\subBass,
  \\degree, Pseq([0, 3, 5, 7], inf),
  \\octave, 3,
  \\dur, 0.5,
  \\amp, 0.4
));`,
  replaceBlock: `Pdef(\\bass, Pbind(
  \\instrument, \\subBass,
  \\degree, Pseq([0, 2, 4, 5, 7, 9, 11], inf),
  \\octave, 3,
  \\dur, Pseq([0.5, 0.25, 0.25], inf),
  \\amp, 0.5
));`,
  autoPlay: true  // Hot-swaps live via Pdef (no audio dropout)
});
```

**Returns:** Updated file path and live evaluation output/errors.

---

### 12. `play_scd_file` ⭐ NEW
Play a `.scd` file from disk in the live sclang session. Supports **layering multiple files** (e.g., `synths.scd` + `drums.scd` + `melody.scd`) or stopping previous sound first.

```typescript
// Layer multiple files
await mcp.callTool("play_scd_file", { filePath: "my-song/01_synths.scd", stopPrevious: false });
await mcp.callTool("play_scd_file", { filePath: "my-song/02_patterns.scd", stopPrevious: false });
await mcp.callTool("play_scd_file", { filePath: "my-song/03_arrangement.scd", stopPrevious: false });

// Or play the full project via its main entry point
await mcp.callTool("play_scd_file", { filePath: "my-song/main.scd", stopPrevious: true });
```

**Returns:** Execution output, errors, return value.

---

### 13. `export_scd_to_wav` ⭐ NEW
Render **any** `.scd` file to WAV using robust dual-mode pipeline:
1. **Fast NRT** (`Score.recordNRT`) for pattern-based code (Pdef, Pbind, Score)
2. **Auto-fallback** to server disk recording for **arbitrary code** (Tdef, Ndef, Routine, granular, FX chains, live Synths)

```typescript
await mcp.callTool("export_scd_to_wav", {
  filePath: "my-song/main.scd",
  outputWavPath: "my-song/render/final-track.wav",  // Optional: defaults to <filename>.wav next to .scd
  durationSeconds: 60,
  sampleRate: 48000,
  bitDepth: "int24"  // "int16" | "int24" | "float" (default: int24)
});
```

**Returns:** Verified output file path, file size (bytes), duration, sample rate, bit depth, and sclang output.

---

### 14. `add_skill_file` ⭐ NEW
Copy the bundled `SKILL.md` guide into a project directory so AI assistants automatically follow the verified `.scd` workflow.

```typescript
await mcp.callTool("add_skill_file", {
  targetPath: "./SKILL.md", // Directory or file path (defaults to ./SKILL.md)
  overwrite: false
});
```

**Returns:** Destination path and bytes written (or `alreadyExists: true` if present and `overwrite` is `false`).

---

### 15. `get_logs` & `analyze_audio` ⭐ NEW
- **`get_logs`**: Read buffered asynchronous `sclang`/`scsynth` logs emitted between tool calls (`Poll.kr`, `late` warnings, `alloc failed`, `OSCdef`).
- **`analyze_audio`**: Measure live bus or workspace audio file peak/RMS dBFS, DC offset, clipping, silence, and spectral centroid.

### 16. `set_control` ⭐ NEW
Real-time updates for `node`, `group`, `bus`, `ndef`, `tempo` (BPM), and `limiter` without rewriting `.scd` files.

### 17. `list_audio_files` & `load_audio_buffer` ⭐ NEW
Safely discover workspace audio samples (`.wav`, `.aiff`, `.flac`, `.ogg`) and load them into `~mcpBuffers[\key]` (compatible with both live playback and NRT export).

### 18. `list_and_configure_midi` ⭐ NEW
Initialize `MIDIClient`, list MIDI sources/destinations, connect inputs, and open `MIDIOut` ports into `~mcpMidiOut`.

### 19. `manage_extensions` ⭐ NEW
List installed extensions/Quarks, install or uninstall official `sc3-plugins` (`JPverb`, `Greyhole`, `Decimator`, `MdaPiano`, etc.), add/remove workspace extension directories, or install/uninstall Quarks.

```typescript
// List currently loaded extension paths & Quarks
await mcp.callTool("manage_extensions", { action: "list" });

// Install extensions / Quarks
await mcp.callTool("manage_extensions", { action: "install_sc3_plugins" });
await mcp.callTool("manage_extensions", { action: "add_include_path", path: "extensions/my-synths" });
await mcp.callTool("manage_extensions", { action: "install_quark", quarkName: "Vowel" });

// Remove / uninstall extensions / Quarks
await mcp.callTool("manage_extensions", { action: "uninstall_sc3_plugins" });
await mcp.callTool("manage_extensions", { action: "remove_include_path", path: "extensions/my-synths" });
await mcp.callTool("manage_extensions", { action: "uninstall_quark", quarkName: "Vowel" });
```

### 20. `learn_supercollider` ⭐ NEW
Interactive SuperCollider curriculum, ready-to-tweak sound recipes (303 acid bass, granular cloud, Karplus-Strong pluck, supersaw pad, FM bell), runnable starter `.scd` code, and an index of official HelpSource Tutorials & Guides.

```typescript
// Browse curriculum overview
await mcp.callTool("learn_supercollider", { topic: "overview" });

// Dive into a specific module ('fundamentals', 'synthesis', 'patterns', 'effects_routing', 'sampling', 'spatial', 'live_coding', 'sound_recipes')
await mcp.callTool("learn_supercollider", { topic: "synthesis" });

// Search by musical goal
await mcp.callTool("learn_supercollider", { goal: "acid bass" });
```

---

## 🎵 Built-in SynthDef Library

| SynthDef | Description | Key Parameters |
|----------|-------------|----------------|
| `\warmStrings` | Rich analog-style pads | freq, amp, gate, attack, decay, sustain, release, cutoff, res, pan |
| `\soloFlute` | Expressive flute with vibrato/breath | freq, amp, gate, vibratoRate, vibratoDepth, breathiness, pan |
| `\subBass` | Deep sub-bass with drive | freq, amp, gate, attack, decay, sustain, release, drive, pan |
| `\pluckSynth` | Karplus-Strong plucked strings | freq, amp, gate, attack, decay, coef, pan |
| `\kick` | Punchy kick drum | freq, amp, gate, attack, decay, pitchDecay, drive, pan |
| `\snare` | Snare with tone/noise mix | freq, amp, gate, attack, decay, tone, noiseMix, pan |
| `\hihat` | Closed/open hi-hat | freq, amp, gate, attack, decay, open, pan |
| `\mcpLimiter` | Master safety limiter (always active) | threshold, dur |

---

## 🧠 Reusable Prompts (Slash Commands)

In MCP clients that map server prompts to slash commands (e.g., Claude Code, VS Code Copilot, Cursor), these appear directly in your `/` menu:

### `status`
Check SuperCollider engine status (`get_status`) without booting if stopped.

```typescript
await mcp.getPrompt("status", {});
```

### `add_skill` ⭐ NEW
Add the bundled `SKILL.md` guide into your current project root (`add_skill_file`).

```typescript
await mcp.getPrompt("add_skill", {
  projectDir: ".",            // Optional project directory (defaults to workspace root)
  overwrite: "false"          // Optional: "true" to replace existing SKILL.md
});
```

### `compose_track`
Generate complete multi-track compositions.

```typescript
await mcp.getPrompt("compose_track", {
  style: "ambient",           // ambient, techno, experimental, etc.
  duration: "120",            // seconds
  bpm: "90",                  // tempo
  key: "C major",             // musical key
  instruments: "warmStrings, soloFlute, subBass, pluckSynth"
});
```

### `design_synth`
Design custom SynthDefs with best practices.

```typescript
await mcp.getPrompt("design_synth", {
  type: "pad",                // pad, lead, bass, drum, texture, etc.
  features: "subtractive, filter modulation",
  controls: "freq, amp, gate, cutoff, res, attack, decay, sustain, release",
  polyphony: "8"
});
```

### `create_song_project` ⭐ NEW
Scaffold a clean multi-file `.scd` project structure for a new song.

```typescript
await mcp.getPrompt("create_song_project", {
  projectName: "my-ambient-track",
  style: "ambient",
  bpm: "80",
  key: "D minor"
});
```

### `learn_supercollider` ⭐ NEW
Start an interactive, hands-on SuperCollider lesson with live audible `.scd` examples and guided parameter experiments.

```typescript
await mcp.getPrompt("learn_supercollider", {
  topic: "synthesis",         // overview, fundamentals, synthesis, patterns, effects_routing, sampling, spatial, live_coding, sound_recipes
  level: "beginner"           // beginner, intermediate, advanced
});
```

### `sound_recipe` ⭐ NEW
Break down how to synthesize and compose any sound you imagine, build a commented `.scd` file, play it, and highlight parameters to tweak live.

```typescript
await mcp.getPrompt("sound_recipe", {
  soundDescription: "shimmering granular rain pad",
  style: "ambient"
});
```

**Generates four `.scd` files + `render/` export convention via `create_scd_file`:**
```
my-ambient-track/
├── main.scd           # Single entry point (works in both MCP & standalone SuperCollider IDE)
├── 01_synths.scd      # SynthDef definitions + shared buses
├── 02_patterns.scd    # Pdef patterns for each instrument/voice
├── 03_arrangement.scd # Song structure: intro, verse, chorus, outro, transitions
└── render/            # Exported audio files (e.g. render/my-ambient-track.wav)
```

`main.scd` uses a synchronous-when-booted guard with `loadRelative` so it works both in standalone SuperCollider IDE and in MCP (`play_scd_file` + fast offline NRT `export_scd_to_wav`):
```supercollider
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
```
*(Alternatively, for MCP-only entry points you can use `// @include "01_synths.scd"` directives.)*

---

## 💡 Example Prompts for LLMs

### Simple Ambient Pad
> "Create a slow-evolving ambient pad using the warmStrings synth, with notes from a C major scale, 8-second attack/release, and subtle filter modulation."

### Generative Drum Pattern
> "Make a generative drum pattern using kick, snare, and hihat with Pbrown for kick placement, Pseq for snare on 2 and 4, and Pwhite for hi-hat density. 120 BPM."

### Microtonal Composition
> "Compose a piece using 19-EDO tuning (19 equal divisions of the octave) with the soloFlute synth. Use Scale.new to define the tuning."

### NRT Render to WAV
> "Render a 60-second ambient track to output.wav at 48kHz/24-bit using Score.recordNRT. Use Pdef patterns with warmStrings and subBass."

### Custom SynthDef Design
> "Design a FM synthesis bass SynthDef with 2 operators, configurable ratio, index, and ADSR envelope. Include example Pbind usage."

---

## 📚 Documentation & Introspection Workflow (v0.1.9+)

**Before writing any SuperCollider code, ALWAYS verify UGen/pattern arguments:**

### Step 0: VERIFY — Eliminate Hallucinated Arguments
```
User: "Create a reverb using FreeVerb"
LLM: → inspect_sc_class("FreeVerb")     // Exact method signatures, arg names, defaults
LLM: → lookup_sc_docs("FreeVerb")       // Official docs with examples
```

### Step 1-4: File-First Workflow (as above)

### Benefits:
- ✅ **Zero hallucination** — exact signatures from compiler reflection
- ✅ **Offline docs** — HelpSource/.schelp files preserved in headless runtime
- ✅ **Runnable examples** — parsed from official .schelp to clean Markdown
- ✅ **UGen discovery** — `inspect_sc_class("UGen")` lists all UGen subclasses

---

## 🎼 File-First Music Workflow (v0.1.5+)

The server now encourages a **file-first workflow** so users get persistent, Git-trackable compositions:

### When user asks to CREATE music:
```
User: "Make an ambient track with pads and bass"
LLM: → create_scd_file("song/01_synths.scd", synthDefCode, autoPlay: false)
LLM: → create_scd_file("song/02_patterns.scd", patternCode, autoPlay: false)
LLM: → create_scd_file("song/03_arrangement.scd", arrangementCode, autoPlay: false)
LLM: → create_scd_file("song/main.scd", mainLoaderCode, autoPlay: true)
```

### When user asks to TWEAK:
```
User: "Make the bass darker and slower"
LLM: → update_scd_file("song/02_patterns.scd", searchBlock: "...old bass Pdef...", replaceBlock: "...new bass Pdef...", autoPlay: true)
```

### When user wants to HEAR a saved composition:
```
User: "Play my song"
LLM: → play_scd_file("song/main.scd", stopPrevious: true)
```

### When user wants to EXPORT audio:
```
User: "Export a 2-minute WAV"
LLM: → export_scd_to_wav("song/main.scd", outputWavPath: "song/render/song.wav", durationSeconds: 120)
```

### Benefits:
- ✅ **Persistent source files** in user's workspace (Git-trackable)
- ✅ **Live + disk sync** — `update_scd_file` hot-swaps via Pdef (no audio dropouts)
- ✅ **Layerable** — `play_scd_file` with `stopPrevious: false` lets you stack `synths.scd` + `drums.scd` + `melody.scd`
- ✅ **Universal export** — `export_scd_to_wav` works on ANY `.scd` (NRT + server recording fallback)

---

## 🔒 Security Model & Workspace Helpers

`supercollider-headless-mcp` gives your LLM **unrestricted SuperCollider access** — just like running the SuperCollider IDE locally. SuperCollider (`sclang` / `scsynth`) has no built-in language sandbox, so any evaluated code runs with your OS user privileges. See [SECURITY.md](SECURITY.md) for the full threat model.

- **User advisory:** Keep tool-approval prompts enabled in your MCP client when opening untrusted `.scd` files or working with untrusted external prompts, and use an OS container/VM if you need hard isolation.
- **Server & supply-chain safeguards (always active):**
  - GitHub release downloads (`supercollider`, `sc3-plugins`) enforce HTTPS, strict host/repo validation, archive traversal/symlink checks, and SHA-256 verification by default.
  - File-management tools (`create_scd_file`, `update_scd_file`, `play_scd_file`, `export_scd_to_wav`, `load_audio_buffer`, `add_skill_file`) are scoped to the active workspace root (`SUPERCOLLIDER_MCP_WORKSPACE`, MCP client `roots/list`, or server `cwd`).
  - `sclang`/`scsynth` child processes receive a minimal allowlisted environment (`buildSafeChildEnv`) so unrelated host secrets/tokens are not exposed.

### Ergonomic Helpers for LLMs
| What you want to do | Built-in MCP helper |
|---------------------|---------------------|
| Split songs into multiple `.scd` files | Use `main.scd` with `.loadRelative` (plus `if (s.serverRunning and: { thisThread.isKindOf(Routine) })` guard), `// @include "01_synths.scd"`, or `includeFiles` in `play_scd_file` / `export_scd_to_wav` |
| Scan & load workspace audio samples | Call `list_audio_files` and `load_audio_buffer` to populate `~mcpBuffers[\key]` (auto-included in NRT export) |
| Install or remove `sc3-plugins`, Quarks, or extension paths | Call `manage_extensions` (`install_sc3_plugins`, `uninstall_sc3_plugins`, `add_include_path`, `remove_include_path`, `install_quark`, `uninstall_quark`) |
| Offline NRT audio export | Call `export_scd_to_wav` or `export_wav` (`renderMode: "auto"` or `"nrt"`) |

### Environment Variables
| Variable | Description |
|----------|-------------|
| `SUPERCOLLIDER_PATH` | Override auto-detected `sclang` path |
| `SUPERCOLLIDER_MCP_WORKSPACE` | Override workspace root used by file-management tools (`.scd`, samples, audio exports); when unset, uses MCP client `roots/list` if available, else `cwd` |
| `SUPERCOLLIDER_RELEASE_TAG` | Pin a specific SuperCollider release tag when provisioning |
| `SUPERCOLLIDER_EXPECTED_SHA256` | Pin an expected 64-hex SHA-256 digest for runtime archive verification |
| `SUPERCOLLIDER_REQUIRE_CHECKSUM` | Set `false` only if you explicitly want to permit HTTPS downloads when an upstream release lacks a checksum asset |

Example MCP client `env` block:
```json
{
  "env": {
    "SUPERCOLLIDER_MCP_WORKSPACE": "/path/to/my-music-project"
  }
}
```

### Runtime Location

Managed runtime: `~/.supercollider-mcp/runtime/supercollider-{platform}-{arch}/`

### Manual Provisioning

```bash
# Force re-download latest SuperCollider
npx -y supercollider-headless-mcp --force-reprovision
```

---

## 🏗 Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    MCP Client (LLM)                         │
└─────────────────────────┬───────────────────────────────────┘
                          │ JSON-RPC over stdio
                          ▼
┌─────────────────────────────────────────────────────────────┐
│              supercollider-headless-mcp Server              │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────────────┐  │
│  │ Provisioner │  │ SC Session   │  │ MCP Tools/Prompts  │  │
│  │ (download,  │──│ (sclang +    │──│ (setup, play,      │  │
│  │  extract,   │  │  scsynth,    │  │  stop, device,     │  │
│  │  prune)     │  │  SynthDefs)  │  │  export, status,   │  │
│  └─────────────┘  └──────────────┘  │  scd file tools)   │  │
│                                     └────────────────────┘  │
└─────────────────────────┬───────────────────────────────────┘
                          │ spawn
                          ▼
┌─────────────────────────────────────────────────────────────┐
│                    SuperCollider Runtime                    │
│  ┌──────────┐  ┌──────────┐  ┌──────────────────────────┐  │
│  │  sclang  │──│ scsynth  │  │ SCClassLibrary + plugins │  │
│  │ (lang)   │  │ (audio)  │  │ (pruned, headless)       │  │
│  └──────────┘  └──────────┘  └──────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

---

## 📋 Requirements

- **Node.js** ≥ 18
- **No SuperCollider installation needed** (auto-provisioned)

---

## 🐛 Troubleshooting

### "sclang not found" / Provisioning fails
```bash
# Set custom path if auto-detection fails
export SUPERCOLLIDER_PATH="/path/to/sclang"
npx -y supercollider-headless-mcp
```

### Audio device issues
```typescript
// List devices first
await mcp.callTool("list_and_set_audio_device", {});

// Then set specific device
await mcp.callTool("list_and_set_audio_device", { setDevice: "Your Device Name" });
```

### Permission errors (Windows)
Run terminal as Administrator for first run, or ensure `~/.supercollider-mcp` is writable.

### macOS Gatekeeper
If extraction fails: `xattr -d com.apple.quarantine ~/.supercollider-mcp/runtime/...`

---

## 📄 License

MIT License — see [LICENSE](LICENSE) for details.

---

## 🙏 Acknowledgments

- [SuperCollider](https://supercollider.github.io/) — The amazing audio synthesis engine
- [Model Context Protocol](https://modelcontextprotocol.io/) — For the open protocol
- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) — TypeScript SDK

---

## 🔗 Links

- **npm**: https://www.npmjs.com/package/supercollider-headless-mcp
- **GitHub**: https://github.com/dheerajstvpm/supercollider-headless-mcp
- **Issues**: https://github.com/dheerajstvpm/supercollider-headless-mcp/issues