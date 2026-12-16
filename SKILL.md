---
name: supercollider-headless-mcp
description: Compose, live-code, hot-swap, and render SuperCollider (.scd) audio tracks using the supercollider-headless-mcp server. Use when the user asks to create music, design SynthDefs, write sclang patterns, or export WAV audio.
---

# SuperCollider Headless MCP — Skill Definition

Portable skill file for **Claude Code**, **Copilot**, **Cursor**, **Cline** — drop into any music project to enable structured SuperCollider composition workflows.

---

## Overview

This skill gives LLMs direct, live access to:

1. **Official SuperCollider Documentation** (`.schelp` files via `SCDoc`)
2. **Compiler Introspection** (exact UGen/method signatures via reflection)
3. **File-First `.scd` Workflow** (create, edit, play, export to `.wav`)
4. **Zero-Install SuperCollider** (headless `sclang` + `scsynth` auto-provisioned)

**MCP Server:** `supercollider-headless-mcp` (auto-downloads SuperCollider runtime)

---

## Required MCP Configuration

### Claude Code (CLI)
```bash
claude mcp add supercollider -- npx -y supercollider-headless-mcp
```

### VS Code / Copilot (`.vscode/mcp.json`)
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

### Cursor (`.cursor/mcp.json`)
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

### Cline (`.cline/mcp_settings.json`)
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

### Removing the MCP Server & Local Data
- **One-command cleanup (Windows / macOS / Linux):** `npx -y supercollider-headless-mcp --uninstall` (removes `~/.supercollider-mcp` runtime, synthdefs, and managed `sc3-plugins`; add `--remove-local-config` to also remove `"supercollider"` from `.vscode/mcp.json`, `.cursor/mcp.json`, `.cline/mcp_settings.json`, and project `SKILL.md`).
- **Claude Code:** `claude mcp remove supercollider`
- **Global client configs:** Remove the `"supercollider"` entry from your client's MCP settings and reload.

---

## Mandatory LLM Workflow (Follow This Order)

### Step 0: VERIFY — Before Writing Any Code
```typescript
// ALWAYS call these first to eliminate hallucinated UGen arguments
await mcp.callTool("inspect_sc_class", { className: "SinOsc" });
await mcp.callTool("lookup_sc_docs", { query: "SinOsc" });
```

### Step 1: CREATE — Persist Compositions to `.scd` Files
```typescript
await mcp.callTool("create_scd_file", {
  filePath: "my-song/01_synths.scd",
  code: `s.sync; SynthDef(\\myPad, { ... }).add; s.sync;`,
  autoPlay: true,
  overwrite: false
});
```

### Step 2: UPDATE — Surgical Hot-Swap Edits
```typescript
await mcp.callTool("update_scd_file", {
  filePath: "my-song/02_patterns.scd",
  searchBlock: "Pdef(\\bass, ...old...);",
  replaceBlock: "Pdef(\\bass, ...new...);",
  autoPlay: true  // Hot-swaps live via Pdef, no audio dropout
});
```

### Step 3: PLAY — Layer or Replace Audio
```typescript
// Layer multiple files
await mcp.callTool("play_scd_file", { filePath: "my-song/01_synths.scd", stopPrevious: false });
await mcp.callTool("play_scd_file", { filePath: "my-song/02_patterns.scd", stopPrevious: false });

// Or play the full project via its main entry point
await mcp.callTool("play_scd_file", { filePath: "my-song/main.scd", stopPrevious: true });
```

### Step 4: EXPORT — Render to Verified `.wav`
```typescript
await mcp.callTool("export_scd_to_wav", {
  filePath: "my-song/main.scd",
  outputWavPath: "my-song/render/final.wav",
  durationSeconds: 60,
  sampleRate: 48000,
  bitDepth: "int24"
});
```

---

## Available Tools

| Tool | Purpose |
|------|---------|
| `setup_engine` | Optional explicit setup: provision runtime, boot scsynth/supernova, configure channels/memory/devices/limiter (engine auto-starts with defaults on first music tool call) |
| `shutdown_engine` | Shut down SuperCollider engine (`sclang` & `scsynth`/`supernova`) completely and release audio devices/memory |
| `inspect_sc_class` | **Reflection**: exact class hierarchy, method signatures, arg names, defaults |
| `lookup_sc_docs` | **Documentation**: official `.schelp` → clean Markdown with examples |
| `create_scd_file` | Create `.scd` file, auto-evaluate (`autoPlay: true`) |
| `update_scd_file` | Full replace or surgical search/replace, hot-swap live |
| `play_scd_file` | Play `.scd` from disk; supports `// @include "..."`, `includeFiles`, and layering (`stopPrevious: false`) |
| `export_scd_to_wav` | Dual-mode render (WAV/AIFF/CAF/FLAC, mono/stereo/multichannel): fast NRT (`Score`/`Pattern.asScore`) + realtime fallback |
| `play_code` | Evaluate arbitrary `sclang` code directly |
| `set_control` | Fast live updates to Node, Group, Bus, Ndef, Tempo BPM, or master limiter without rewriting files |
| `get_logs` | Read buffered asynchronous `sclang`/`scsynth` logs (`Poll.kr`, `late`, `alloc failed`, `OSCdef`) |
| `analyze_audio` | Measure live bus or workspace audio file peak/RMS dBFS, DC offset, clipping, silence, and spectral centroid |
| `list_audio_files` | Safely list workspace audio samples (`.wav`, `.aiff`, `.flac`, `.ogg`) |
| `load_audio_buffer` | Safely load a workspace sample into `~mcpBuffers[\key]` |
| `list_and_configure_midi` | Initialize `MIDIClient`, list sources/destinations, connect inputs & open `MIDIOut` |
| `manage_extensions` | List extensions/Quarks, install/uninstall `sc3-plugins`, add/remove workspace extension paths, install/uninstall Quarks |
| `learn_supercollider` | Interactive curriculum, runnable starter `.scd` lessons, sound recipes, and official Tutorial/Guide index |
| `stop_all` | Silence all sound (`CmdPeriod.run`, `Pdef`/`Tdef`/`Ndef`) while keeping engine warm (use `shutdown_engine` to stop `sclang`/`scsynth` completely) |
| `list_and_set_audio_device` | List/switch audio output and input devices |
| `get_status` | Server status: boot, engine, CPU, synths, SynthDefs, channels, memory, limiter, devices |
| `check_updates` | Check npm for newer package version |
| `add_skill_file` | Copy bundled `SKILL.md` into a project directory |
| `export_wav` | Direct code render to WAV/AIFF/CAF/FLAC (NRT + realtime fallback) |

---

## Built-In SynthDefs (Always Available)

| SynthDef | Description | Key Parameters |
|----------|-------------|----------------|
| `\warmStrings` | Rich analog-style pads | freq, amp, gate, attack, decay, sustain, release, cutoff, res, pan |
| `\soloFlute` | Expressive flute with vibrato | freq, amp, gate, vibratoRate, vibratoDepth, breathiness, pan |
| `\subBass` | Deep sub-bass with drive | freq, amp, gate, attack, decay, sustain, release, drive, pan |
| `\pluckSynth` | Karplus-Strong plucked strings | freq, amp, gate, attack, decay, coef, pan |
| `\kick` | Punchy kick drum | freq, amp, gate, attack, decay, pitchDecay, drive, pan |
| `\snare` | Snare with tone/noise mix | freq, amp, gate, attack, decay, tone, noiseMix, pan |
| `\hihat` | Closed/open hi-hat | freq, amp, gate, attack, decay, open, pan |
| `\mcpLimiter` | Master safety limiter (always active) | threshold, dur |

---

## Reusable Prompts / Slash Commands (Call via `mcp.getPrompt`)

| Prompt | Description |
|--------|-------------|
| `status` | Check SuperCollider engine status (`get_status`) without booting if stopped |
| `add_skill` | Copy `SKILL.md` into the current project root (`add_skill_file`) |
| `compose_track` | Generate complete multi-track composition |
| `design_synth` | Design custom SynthDef with best practices |
| `create_song_project` | Scaffold 4-file `.scd` project structure (`main.scd`, `01_synths.scd`, `02_patterns.scd`, `03_arrangement.scd`) + `render/` |
| `learn_supercollider` | Interactive, audible step-by-step SuperCollider lessons |
| `sound_recipe` | Deconstruct any target sound into a commented, live-tweakable `.scd` recipe |

---

## Project Structure Template

```
my-song/
├── main.scd           # Single entry point (MCP + standalone SuperCollider IDE)
├── 01_synths.scd      # SynthDef definitions + shared buses
├── 02_patterns.scd    # Pdef patterns for each instrument/voice
├── 03_arrangement.scd # Song structure: intro, verse, chorus, outro
└── render/            # Exported .wav files
```

Recommended `main.scd` (works in both MCP live/NRT and standalone SuperCollider IDE):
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

---

## Key Conventions for LLMs

- **Always** `s.sync` before starting patterns
- Use `Pdef` for persistent patterns (hot-swappable via `update_scd_file`)
- Use `Pbind` with `\degree`, `\octave`, `\dur`, `\amp` for notes
- Use `Pmono` for monophonic synths (bass, lead)
- Use `Ppar` for parallel pattern composition
- Stop before redefining: `Pdef(\name).stop`
- Master lookahead limiter (`\mcpLimiter`) is active on output bus 0 by default (toggle via `setup_engine` or `set_control`)
- **VERIFY ALL UGEN ARGS WITH `inspect_sc_class` BEFORE WRITING CODE**

### Recommended MCP Helpers & Security Note

- **Multi-file `.scd` projects**: Use `main.scd` with `.loadRelative` (plus `if (s.serverRunning and: { thisThread.isKindOf(Routine) })` guard), `// @include "01_synths.scd"`, or `includeFiles: ["01_synths.scd"]` in `play_scd_file` / `export_scd_to_wav` (`thisProcess.nowExecutingPath` is set automatically for file tools).
- **Sample loading**: Place audio files in the workspace, discover them with `list_audio_files`, and load them via `load_audio_buffer` into `~mcpBuffers[\key]`.
- **Plugins & Quarks**: Use `manage_extensions` (`install_sc3_plugins`, `uninstall_sc3_plugins`, `add_include_path`, `remove_include_path`, `install_quark`, `uninstall_quark`).
- **Teaching users**: Use `learn_supercollider` (and `lookup_sc_docs` on `Guides/` or `Tutorials/`) to give hands-on, audible lessons and runnable recipes.
- **Security model**: SuperCollider (`sclang`) has no built-in language sandbox and runs with the host user's permissions. Only evaluate `.scd` files from trusted sources and keep MCP client tool-approval enabled when working with untrusted content.

---

## Example: Minimal Ambient Track

```typescript
// 1. Verify SinOsc args
await mcp.callTool("inspect_sc_class", { className: "SinOsc" });

// 2. Create synths
await mcp.callTool("create_scd_file", {
  filePath: "ambient/01_synths.scd",
  code: `
    s.sync;
    SynthDef(\\drone, { |out=0, freq=110, amp=0.2, gate=1, attack=10, release=10, cutoff=500, res=0.3|
      var sig = SinOsc.ar([freq, freq*1.003, freq*2, freq*3]);
      sig = RLPF.ar(sig, cutoff, res);
      sig = LeakDC.ar(sig);
      Out.ar(out, Pan2.ar(sig, 0, amp * EnvGen.kr(Env.asr(attack, 1, release), gate, doneAction: 2)));
    }).add;
    s.sync;
  `,
  autoPlay: true
});

// 3. Create patterns
await mcp.callTool("create_scd_file", {
  filePath: "ambient/02_patterns.scd",
  code: `
    s.sync;
    Pdef(\\drone, Pbind(
      \\instrument, \\drone,
      \\degree, Pseq([0, 3, 5, 7, 10], inf),
      \\octave, 3,
      \\dur, Pseq([8, 8, 8, 8, 16], inf),
      \\amp, 0.15,
      \\cutoff, Pseq([400, 600, 500, 800, 300], inf)
    )).play;
  `,
  autoPlay: true
});

// 4. Export to WAV
await mcp.callTool("export_scd_to_wav", {
  filePath: "ambient/02_patterns.scd",
  durationSeconds: 120
});
```

---

## Installation in Your Project

1. Add MCP config to your IDE (see above)
2. Drop this `SKILL.md` into your project root
3. Restart your IDE / reload MCP servers
4. Start composing — the LLM now has live SuperCollider access

---

## Version

This skill targets **supercollider-headless-mcp v0.1.11+**