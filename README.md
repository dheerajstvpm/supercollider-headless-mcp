# SuperCollider Headless MCP Server

[![npm version](https://img.shields.io/npm/v/supercollider-headless-mcp.svg)](https://www.npmjs.com/package/supercollider-headless-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![Status: Active Development](https://img.shields.io/badge/status-active%20development-orange.svg)](https://github.com/dheerajstvpm/supercollider-headless-mcp)

> ⚠️ **Active Development** — This project is under active development. APIs may change between versions. Use in production at your own risk.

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
5. Exposes 6 MCP tools + 2 reusable prompts for audio synthesis and algorithmic composition

## 📦 Supported MCP Clients

| Client | Configuration |
|--------|---------------|
| **Claude Code** | `claude mcp add supercollider -- npx -y supercollider-headless-mcp` |
| **VS Code (Copilot)** | Add to `.vscode/mcp.json` (see below) |
| **Cursor** | Settings → MCP → Add server |
| **Cline** | Settings → MCP Servers → Add |
| **Windsurf** | Settings → MCP → Add server |

### VS Code / Copilot Configuration (`.vscode/mcp.json`)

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

### Cursor Configuration (`.cursor/mcp.json`)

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

### Cline Configuration (`.cline/mcp_settings.json`)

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

## 🛠 Available Tools

### 1. `setup_engine`
Provision SuperCollider runtime, boot `scsynth`, load SynthDef library.

```typescript
await mcp.callTool("setup_engine", {
  forceReprovision: false,  // Force re-download
  sampleRate: 48000,        // Sample rate
  blockSize: 64,            // Block size
  device: "default"         // Audio device (optional)
});
```

**Returns:** Runtime paths, version, sample rate, audio device, block size, loaded SynthDefs.

---

### 2. `play_code`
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

### 3. `stop_all`
Immediately silence all sound (`CmdPeriod.run`) while keeping `scsynth` booted.

```typescript
await mcp.callTool("stop_all", {});
```

---

### 4. `list_and_set_audio_device`
List available output devices (`ServerOptions.outDevices`). Optionally switch device and reboot `scsynth`.

```typescript
// List devices
await mcp.callTool("list_and_set_audio_device", {});

// Switch device
await mcp.callTool("list_and_set_audio_device", { setDevice: "Headphones" });
```

---

### 5. `export_wav`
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

### 6. `get_status`
Get server boot state, CPU load, active synths, loaded SynthDefs, audio device info.

```typescript
await mcp.callTool("get_status", {});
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

## 🧠 Reusable Prompts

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

## 🔧 Advanced Usage

### Environment Variables

| Variable | Description |
|----------|-------------|
| `SUPERCOLLIDER_PATH` | Override auto-detected sclang path |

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
│  │  prune)     │  │  SynthDefs)  │  │  export, status)   │  │
│  └─────────────┘  └──────────────┘  └────────────────────┘  │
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