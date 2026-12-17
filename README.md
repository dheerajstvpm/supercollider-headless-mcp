# SuperCollider Headless MCP Server

[![npm version](https://img.shields.io/npm/v/supercollider-headless-mcp.svg)](https://www.npmjs.com/package/supercollider-headless-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![Status: Active Development](https://img.shields.io/badge/status-active%20development-orange.svg)](https://github.com/dheerajstvpm/supercollider-headless-mcp)
[![Glama MCP Server](https://glama.ai/mcp/servers/dheerajstvpm/supercollider-headless-mcp/badges/score.svg)](https://glama.ai/mcp/servers/dheerajstvpm/supercollider-headless-mcp)

A **Model Context Protocol (MCP) server** that gives any AI coding agent unrestricted access to **SuperCollider** audio synthesis (`scsynth` / `supernova`) and algorithmic composition (`sclang`) — **zero manual setup required**.

---

## 🚀 Get Started in Two Prompts

### 1. Ask Your Agent to Add the Server
In Claude Code, Cursor, Cline, Windsurf, Copilot, or Google Antigravity, ask:

> *"Add `npx -y supercollider-headless-mcp` as an MCP server."*

Reload/restart your client if required. *(Web-enabled agents can check `https://github.com/dheerajstvpm/supercollider-headless-mcp#readme` for client-specific quirks like `SUPERCOLLIDER_MCP_WORKSPACE` in Google Antigravity; chat-only clients without file/shell access like Claude Desktop require manual JSON setup below.)*

<details>
<summary><strong>Manual &amp; client-specific setup</strong> (Standard JSON, Claude Code, VS Code, Cursor, Cline, Windsurf, Google Antigravity)</summary>

#### Standard JSON (`Cursor`, `Cline`, `Windsurf`, `Claude Desktop`, `Antigravity` global)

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

### 2. Ask Your Agent to Make Music
No separate SuperCollider installation is needed. On your first music prompt, the server automatically downloads the official SuperCollider runtime for your OS (SHA-256 verified), prunes IDE/GUI bloat into `~/.supercollider-mcp/runtime/`, boots `scsynth` headless with starter SynthDefs and a master limiter, and instructs your agent to follow a **file-first `.scd` workflow** with **compiler-verified UGen code**.

---

## 🎹 What to Ask Your Agent

Just describe what you want in plain English (or use `/` slash commands in supported clients):

| Goal | Example Prompt to Your Agent |
|------|------------------------------|
| **Create a song** | *"Create a 90 BPM D minor ambient track in `my-song/` with modular synth, pattern, and arrangement `.scd` files, then play it."* |
| **Tweak live** | *"Make the bass darker and drop the tempo to 75 BPM without stopping the music."* |
| **Layer `.scd` files** | *"Play `my-song/02_drums.scd` layered on top of what's currently playing."* |
| **Design synths** | *"Design a 2-operator FM bass SynthDef with ratio, index, and ADSR, verifying the UGen args against SuperCollider's class library."* |
| **Use samples & MIDI** | *"Find `.wav` files in my workspace, load them into buffers, and sequence a beat — or list my MIDI devices and connect `MIDIOut`."* |
| **Inspect & analyze** | *"Check SuperCollider server logs and analyze the live audio output for clipping or DC offset."* |
| **Export audio** | *"Render `my-song/main.scd` to a 60-second, 24-bit / 48 kHz WAV at `my-song/render/final.wav`."* |
| **Learn SuperCollider** | *"Teach me subtractive synthesis with a playable `.scd` file and parameters I can tweak live."* |
| **Sound recipes** | *"Break down how to synthesize a shimmering granular rain pad, save it as `.scd`, and play it."* |
| **Add extensions** | *"Install `sc3-plugins` so we can use `Greyhole` and `MdaPiano`"* (or *"Install the `Vowel` Quark"*). |
| **Persist workflow** | *"Add the SuperCollider `SKILL.md` guide to this repo so future sessions follow the `.scd` workflow."* |
| **Silence / Shutdown** | *"Silence everything right now."* (keeps engine warm) — or *"Shut down the SuperCollider engine completely."* (releases audio devices & memory) |

---

## 📚 Reference (Expand for Details)

Your agent automatically discovers all **23 tools**, **7 slash-command prompts**, and **8 built-in SynthDefs** via MCP—expand any section below to inspect the exact details.

<details>
<summary><strong>⚡ Slash Commands / Reusable Prompts (7 prompts) &amp; Song Layout</strong></summary>

In MCP clients that map server prompts to `/` slash commands (Claude Code, VS Code Copilot, Cursor), you can invoke these directly:

| Slash Command | What It Does | Arguments |
|---------------|--------------|-----------|
| `/compose_track` | Compose a multi-track pattern piece | `style` (required), `duration`, `bpm`, `key`, `instruments` |
| `/design_synth` | Design a custom `SynthDef` with best practices | `type` (required), `features`, `controls`, `polyphony` |
| `/create_song_project` | Scaffold a modular `.scd` song folder + `render/` | `projectName` (required), `style`, `bpm`, `key` |
| `/learn_supercollider` | Start an interactive lesson with live `.scd` examples | `topic`, `level` (`beginner`, `intermediate`, `advanced`) |
| `/sound_recipe` | Synthesize any sound you describe and highlight live controls | `soundDescription` (required), `style` |
| `/add_skill` | Copy the bundled `SKILL.md` workflow guide into your project | `projectDir`, `overwrite` |
| `/status` | Check engine status without booting if stopped | — |

**Generated `/create_song_project` folder layout:**

```text
my-ambient-track/
├── main.scd           # Single entry point (works in both MCP & standalone SuperCollider IDE)
├── 01_synths.scd      # SynthDef definitions + shared buses
├── 02_patterns.scd    # Pdef patterns for each instrument/voice
├── 03_arrangement.scd # Song structure: intro, verse, chorus, outro, transitions
└── render/            # Exported audio files (e.g. render/my-ambient-track.wav)
```

`main.scd` uses a synchronous-when-booted guard with `loadRelative` so it works both in standalone SuperCollider IDE and in MCP (`play_scd_file` + offline NRT `export_scd_to_wav`):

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

*(Alternatively, for MCP-only entry points you can use `// @include "01_synths.scd"` directives or pass `includeFiles`.)*

</details>

<details>
<summary><strong>🎵 Built-in SynthDef Library (8 SynthDefs)</strong></summary>

Loaded automatically on boot so your agent can compose immediately:

| SynthDef | Description | Key Parameters |
|----------|-------------|----------------|
| `\warmStrings` | Rich analog-style pads | `freq`, `amp`, `gate`, `attack`, `decay`, `sustain`, `release`, `cutoff`, `res`, `pan` |
| `\soloFlute` | Expressive flute with vibrato/breath | `freq`, `amp`, `gate`, `vibratoRate`, `vibratoDepth`, `breathiness`, `pan` |
| `\subBass` | Deep sub-bass with drive | `freq`, `amp`, `gate`, `attack`, `decay`, `sustain`, `release`, `drive`, `pan` |
| `\pluckSynth` | Karplus-Strong plucked strings | `freq`, `amp`, `gate`, `attack`, `decay`, `coef`, `pan` |
| `\kick` | Punchy kick drum | `freq`, `amp`, `gate`, `attack`, `decay`, `pitchDecay`, `drive`, `pan` |
| `\snare` | Snare with tone/noise mix | `freq`, `amp`, `gate`, `attack`, `decay`, `tone`, `noiseMix`, `pan` |
| `\hihat` | Closed/open hi-hat | `freq`, `amp`, `gate`, `attack`, `decay`, `open`, `pan` |
| `\mcpLimiter` | Master safety limiter (active by default) | `threshold`, `dur` |

</details>

<details>
<summary><strong>🛠 MCP Tools Reference (All 23 Tools &amp; Options)</strong></summary>

| Category | Tools | Purpose |
|----------|-------|---------|
| **Engine & Devices** | `setup_engine`, `get_status`, `list_and_set_audio_device`, `stop_all`, `shutdown_engine`, `check_updates` | Optional custom boot (`sampleRate`, channels, `supernova`, limiter), status check, audio device switching, silence (`CmdPeriod`), full shutdown, npm update check |
| **Docs & Reflection** | `inspect_sc_class`, `lookup_sc_docs` | Live compiler reflection (exact class/instance methods, args, defaults, UGen subclasses) and `.schelp` HelpSource Markdown lookup |
| **File-First `.scd`** | `create_scd_file`, `update_scd_file`, `play_scd_file`, `export_scd_to_wav`, `add_skill_file` | Create/patch `.scd` files with live `Pdef` hot-swapping, layer multiple files, export via NRT/realtime fallback, or copy `SKILL.md` into a repo |
| **Live Eval & Render** | `play_code`, `export_wav` | Evaluate arbitrary `sclang` directly or render inline code to WAV/AIFF/CAF/FLAC |
| **Control, Audio & MIDI** | `set_control`, `get_logs`, `analyze_audio`, `list_audio_files`, `load_audio_buffer`, `list_and_configure_midi` | Live `node`/`group`/`bus`/`ndef`/`tempo`/`limiter` tweaks, buffered async logs, peak/RMS/DC/clipping/centroid analysis, workspace samples (`~mcpBuffers[\key]`), and MIDI I/O (`~mcpMidiOut`) |
| **Ecosystem & Learning** | `manage_extensions`, `learn_supercollider` | Install/uninstall `sc3-plugins` or Quarks, manage workspace extension include paths, and browse interactive curriculum & sound recipes |

#### Notable Options & Defaults
- **`setup_engine`** *(auto-starts with defaults if omitted)*: Customize `sampleRate` (`48000`), `blockSize` (`64`), `numOutputBusChannels` (`2`, or `4`/`8`/`16+` for spatial/Ambisonics), `numInputBusChannels` (`2`, or `0` to disable), `memSize` (`65536` KB), `numWireBufs` (`512`), `numBuffers` (`2048`), `maxNodes` (`2048`), `useSupernova` (`false`), `enableLimiter` (`true`, `limiterThreshold: 0.95`), `device` / `outDevice` / `inDevice`, `forceReprovision`, and pinned `releaseTag` / `expectedSha256` / `requireChecksum`.
- **`export_scd_to_wav` & `export_wav`**: Supports `headerFormat` (`wav`, `aiff`, `caf`, `flac`), `bitDepth` (`int16`, `int24`, `float`), `sampleRate`, `channels`, and `renderMode` (`auto`, `nrt`, `realtime`).
- **`manage_extensions` actions**: `list`, `install_sc3_plugins`, `uninstall_sc3_plugins`, `add_include_path`, `remove_include_path`, `install_quark`, `uninstall_quark`.
- **`learn_supercollider` topics**: `overview`, `fundamentals`, `synthesis`, `patterns`, `effects_routing`, `sampling`, `spatial`, `live_coding`, `sound_recipes` (or query by `goal`).

</details>

<details>
<summary><strong>⚙ Environment Variables, Runtime Path &amp; Architecture</strong></summary>

#### Environment Variables

| Variable | Description |
|----------|-------------|
| `SUPERCOLLIDER_PATH` | Override auto-detected `sclang` executable path |
| `SUPERCOLLIDER_MCP_WORKSPACE` | Override workspace root for file tools (`.scd`, samples, exports); defaults to MCP client `roots/list`, else `cwd` |
| `SUPERCOLLIDER_RELEASE_TAG` | Pin a specific SuperCollider release tag when provisioning |
| `SUPERCOLLIDER_EXPECTED_SHA256` | Pin an expected 64-hex SHA-256 digest for runtime archive verification |
| `SUPERCOLLIDER_REQUIRE_CHECKSUM` | Set `false` only to explicitly allow HTTPS downloads if an upstream release lacks a checksum asset |

Managed runtime path: `~/.supercollider-mcp/runtime/supercollider-{platform}-{arch}/`

```text
┌─────────────────────────────────────────────────────────────┐
│                    MCP Client (Agent)                       │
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

</details>

---

## 🔒 Security Model

`supercollider-headless-mcp` gives your agent **unrestricted SuperCollider access**—just like running the SuperCollider IDE locally. SuperCollider (`sclang` / `scsynth`) has no built-in language sandbox, so any evaluated code runs with your OS user privileges. See [SECURITY.md](SECURITY.md) for the full threat model.

- **Keep tool-approval prompts enabled** in your MCP client when working with untrusted `.scd` files or untrusted external prompts, and use an OS container/VM if you need hard isolation.
- **Built-in safeguards:** GitHub release downloads (`supercollider`, `sc3-plugins`) enforce HTTPS, strict host/repo validation, archive traversal/symlink checks, and SHA-256 verification by default; file-management tools stay scoped to the active workspace root; and `sclang`/`scsynth` child processes receive a minimal allowlisted environment (`buildSafeChildEnv`).

---

## 🗑 Uninstalling & Troubleshooting

Ask your agent first:
- **Uninstall & clean up:** *"Uninstall `supercollider-headless-mcp` (`--uninstall --remove-local-config`) and remove it from my MCP configuration."*
- **Wrong audio output device:** *"List my SuperCollider audio output devices and switch to Headphones."*
- **Corrupted or outdated runtime:** *"Force reprovision the SuperCollider runtime."*
- **Check for updates:** *"Check if there's an update for `supercollider-headless-mcp`."*

<details>
<summary><strong>Manual CLI commands &amp; OS-specific fixes</strong></summary>

#### Uninstall CLI
Remove the downloaded SuperCollider runtime, synthdefs, and managed `sc3-plugins` (`~/.supercollider-mcp`):
```bash
npx -y supercollider-headless-mcp --uninstall
```

Also strip `"supercollider"` from project-local `.vscode/mcp.json`, `.cursor/mcp.json`, `.cline/mcp_settings.json`, and remove a project `SKILL.md` in the current directory:
```bash
npx -y supercollider-headless-mcp --uninstall --remove-local-config
```

Then remove client-level registration if applicable:
- **Claude Code:** `claude mcp remove supercollider`
- **Global / Antigravity MCP settings:** Delete `"supercollider"` from your global config (e.g., `~/.gemini/config/mcp_config.json`) or remove `.agents/plugins/supercollider/` / `~/.gemini/config/plugins/supercollider/`, then reload the client.
- **Global npm package (only if installed with `-g`):** `npm uninstall -g supercollider-headless-mcp`

#### Manual Reprovisioning & Custom Binary
```bash
# Force re-download latest SuperCollider
npx -y supercollider-headless-mcp --force-reprovision

# Override sclang binary if auto-detection fails
export SUPERCOLLIDER_PATH="/path/to/sclang"
npx -y supercollider-headless-mcp
```

#### OS Permissions
- **Windows:** Ensure `~/.supercollider-mcp` is writable (or run terminal as Administrator on first run if blocked).
- **macOS Gatekeeper:** If extraction fails or is quarantined: `xattr -d com.apple.quarantine ~/.supercollider-mcp/runtime/...`

</details>

---

## 📋 Requirements & Links

- **Requirements:** **Node.js** ≥ 18 (no SuperCollider installation needed — auto-provisioned)
- **License:** MIT — see [LICENSE](LICENSE)
- **Acknowledgments:** [SuperCollider](https://supercollider.github.io/), [Model Context Protocol](https://modelcontextprotocol.io/), [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)
- **Links:** [npm](https://www.npmjs.com/package/supercollider-headless-mcp) · [GitHub](https://github.com/dheerajstvpm/supercollider-headless-mcp) · [Glama](https://glama.ai/mcp/servers/dheerajstvpm/supercollider-headless-mcp) · [Issues](https://github.com/dheerajstvpm/supercollider-headless-mcp/issues)

> Try it on [Glama](https://glama.ai/mcp/servers/dheerajstvpm/supercollider-headless-mcp) to browse all 23 tools, check its quality score, or test it online with [MCP Inspector](https://glama.ai/mcp/inspector).
