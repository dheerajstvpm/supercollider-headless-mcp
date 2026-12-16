# Security Model & Threat Boundaries

`supercollider-headless-mcp` is an MCP server designed to give an LLM **full, idiomatic access to SuperCollider (`sclang` and `scsynth`/`supernova`)** for composition, synthesis, live coding, and audio rendering.

Because SuperCollider itself provides no language-level sandbox, this project follows the same security model as SuperCollider IDE and local code-execution MCP servers (e.g., Python/Node/CLI MCP servers).

---

## Trust Boundary (Read Before Running a Security Review)

### 1. Intentionally Out of Scope: `sclang` Code-Content Sandboxing

`sclang` is a dynamic Smalltalk-derived language whose standard `SCClassLibrary` exposes OS process execution (`unixCmd`, `Pipe`, `Git`), filesystem I/O (`File`, `SoundFile`, `SCDocHTMLRenderer`), networking (`NetAddr`), dynamic reflection/dispatch (`perform`, `ObjectTable`, `Event`), and server configuration (`ServerOptions`).

**By design, `supercollider-headless-mcp` does NOT attempt to sandbox `sclang` code:**
- Tools that evaluate or load SuperCollider code (`play_code`, `create_scd_file`, `update_scd_file`, `play_scd_file`, `export_wav`, `export_scd_to_wav`) execute `sclang` with the **current host user's OS privileges**.
- Do **not** add regex/AST `sclang` keyword blocklists, `Score` OSC command allowlists, `Event.default` type stripping, or `allowOSC`/`allowQuarks`/`allowHID` capability gates back into this repository. Static blocklists over `sclang` create false positives on valid SuperCollider idioms while remaining bypassable via `SCClassLibrary` gadgets.

### 2. In Scope: Server, File-Tool & Supply-Chain Integrity

The MCP server **does** enforce the following non-intrusive safeguards around provisioning, file-management tools, and child-process hygiene:

1. **Supply-Chain & Archive Integrity (`src/runtime/provisioner.ts`, `src/tools/extensions.ts`)**
   - Release downloads (`supercollider/supercollider`, `supercollider/sc3-plugins`) enforce `https:`, strict GitHub host/repo prefix checks across manual redirects, and SHA-256 verification (`requireChecksum: true` by default; `SUPERCOLLIDER_REQUIRE_CHECKSUM=false` or `expectedSha256` required for unverified downloads).
   - `.zip` and `.tar.*` extraction pre-validates archive entries against path traversal (`..`), absolute paths, hardlinks, and escaping symlinks inside an isolated staging directory.
   - Note: `manage_extensions` with `action: "install_quark"` delegates to SuperCollider's built-in `Quarks.install`, which clones upstream git repositories at HEAD without commit pinning or checksum verification (consistent with unrestricted `sclang` execution above).
2. **Workspace Containment on File Tools (`src/utils/pathSecurity.ts`, `src/cli/uninstall.ts`)**
   - File-oriented MCP tools (`create_scd_file`, `update_scd_file`, `play_scd_file`, `export_scd_to_wav`, `analyze_audio`, `load_audio_buffer`, `list_audio_files`, `add_skill_file`, `manage_extensions` include paths) resolve paths safely within `SUPERCOLLIDER_MCP_WORKSPACE`, MCP client workspace roots (`roots/list` when `SUPERCOLLIDER_MCP_WORKSPACE` is unset), or `cwd`, reject symlinks/junction escapes, and block sensitive dotfiles/startup paths (`.git`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.supercollider-mcp`, `startup.scd`, `startup.sc`).
   - `// @include` directives in `.scd` files are workspace-contained and cycle-checked (whereas `.loadRelative` resolves inside `sclang` via `thisProcess.nowExecutingPath` under §1 above).
   - `--uninstall --remove-local-config` verifies non-symlink containment before editing local IDE MCP configs or removing `SKILL.md`.
3. **Subprocess & IPC Hygiene (`src/engine/scSession.ts`, `src/utils/sclangSecurity.ts`)**
   - `buildSafeChildEnv` passes only an allowlisted set of audio/OS environment variables to `sclang`/`scsynth` so unrelated host secrets (e.g., API keys, cloud tokens) are not leaked into child processes.
   - `assertSafeAudioDeviceName` rejects quotes, escapes, control bytes, and shell metacharacters on `setup_engine` / `list_and_set_audio_device` device strings before `ServerOptions` passes them to `-H`.
   - `SCSession` enforces stdout buffer caps, startup/evaluation timeouts with process-tree recovery, unpredictable private temporary fallback directories, and a `300s` cap on realtime server recording to prevent indefinite `evalQueue` starvation.

### 3. Accepted Risks & Internal Invariants (Out of Scope)

To avoid noise in future security reviews, the following are explicitly accepted or out of scope under this server's trust model:

- **Malformed workspace media / local resource exhaustion by an authorized caller:** Workspace `.wav`/audio headers passed to `analyze_audio`, transient peak memory retention during release downloads, and uncancelled 3xx redirect response bodies during GitHub/npm fetches are accepted/non-security hygiene items (authenticated callers already have `sclang` host-user execution).
- **Preconditions on internal helpers:** Helpers such as `extractZipArchive` and `validateTarVerboseEntries` are only supported via their public entry points (`extractArchive`, `provisionRuntime`, `manage_extensions`), which create fresh isolated staging directories (`mkdtempSync`).

---

## Guidance for Users

- **Keep MCP client tool-approval enabled** (or review tool arguments) when working in repositories containing untrusted `.scd` files or untrusted external prompts (prompt-injection risk).
- **Use OS-level isolation** (a container, VM, or dedicated unprivileged user account) if you need hard containment when running untrusted SuperCollider code.
- **Avoid placing secrets in `SUPERCOLLIDER_MCP_WORKSPACE`**, as `sclang` runs as your user.
