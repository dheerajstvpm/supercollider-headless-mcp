# Changelog

All notable changes to `supercollider-headless-mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.13] - 2026-12-17

### Changed
- Add Glama MCP server badge and listing link to README
- Add mcp:validate and mcp:publish npm scripts

## [0.3.12] - 2026-12-17

### Added
- Add server.json manifest for MCP Registry discovery

## [0.3.11] - 2026-12-16

### Changed
- Restructure README with agent-first guidance and collapsible reference sections
- Restructure MCP client config section with agent-first guidance and collapsible details

## [0.3.10] - 2026-12-16

### Changed
- Restructure MCP client config table and add Google Antigravity support

## [0.3.9] - 2026-12-16

### Added
- Support MCP client roots/list for dynamic workspace resolution

## [0.3.8] - 2026-12-16

### Added
- Adopt main.scd + render/ song layout and support loadRelative in .scd tools
- Adopt main.scd + render/ song layout and support loadRelative in .scd tools

### Changed
- Escape bare `@tokens` in release changelog to prevent GitHub `@mentions`

## [0.3.7] - 2026-12-15

### Security
- Update zip extraction test to match existing symlink error message
- Fix `@include` ReDoS, reorder zip symlink check, and document accepted risks
- Restrict tar file types, enforce manifest filenames, and fail closed on `@include`
- Harden tar parsing/pre-checks, shutdown tree kill, and Windows root check
- Stream zip extraction, enforce releaseTag pin, and bound API/file reads
- Scope sc3-plugins checksum pre-check, harden UNC regex, and pin CI actions

## [0.3.6] - 2026-12-15

### Changed
- Enhance release-changelog script with Deprecated/Removed sections and fix regex

## [0.3.5] - 2026-12-15

### Added
- Added automatic git-commit fallback to `scripts/release-changelog.mjs` when `## [Unreleased]` is empty during `npm version` / `pnpm release`.

## [0.3.4] - 2026-12-15

### Added
- Added automated `CHANGELOG.md` promotion script for version bumps (`scripts/release-changelog.mjs` and `package.json` `version` hook).

## [0.3.3] - 2026-12-15

### Added
- Added `CHANGELOG.md` and automated GitHub Release creation on `v*` tag pushes in `.github/workflows/publish-npm.yml`.

## [0.3.2] - 2026-12-12

### Added
- Included `mcpVersion` (read from `package.json`) in `get_status` responses for both running and stopped engine states.

## [0.3.1] - 2026-12-12

### Security
- Blocked Windows NTFS Alternate Data Stream (`:`) paths in `pathSecurity` and rejected Windows UNC/device-namespace paths (`\\`, `//`, `\\?\`, `\\.\`) and escaping symlinks before `lstatSync`/`realpathSync`.
- Serialized `ensureGlobalSession`, `getOrCreateSession`, and `shutdownGlobalSession` on a single lifecycle queue and shut down active sessions before `forceReprovision`.
- Added private temp directory fallback (`prepareOscTempFilePath`) when `~/.supercollider-mcp/tmp` is unwritable.
- Hardened archive extraction and download verification: segment-by-segment symlink-chain validation for tarballs, strict ZIP Central Directory / Local File Header / Zip64 validation, 2 GiB extracted staging cap, 512 MiB asset download cap, 1 MiB checksum asset cap, 5 MiB npm registry fetch cap, manual redirect validation in `check_updates`, and host-pinned SHA-256 precedence (`SC3_PLUGINS_EXPECTED_SHA256` / `SUPERCOLLIDER_REQUIRE_CHECKSUM`).
- Gated `.github/workflows/publish-npm.yml` on `pnpm test` before publishing.

## [0.3.0] - 2026-12-12

### Changed
- Adopted an unrestricted `sclang` execution model with documented trust boundaries in `SECURITY.md`, `README.md`, `SKILL.md`, and server instructions; removed static `sclang` regex blocklists, `allowOSC`/`allowQuarks`/`allowHID` capability gates, `Event.default` type stripping, and `Score` OSC allowlists so standard SuperCollider idioms work out of the box.
- Retained supply-chain checksum verification, archive extraction checks, workspace path containment (including `startup.scd`/`startup.sc` protection), `buildSafeChildEnv` secret stripping, `assertSafeAudioDeviceName` validation, and the 300-second realtime render cap.

## [0.2.3] - 2026-12-10

### Security
- Hardened `sclang` validation, audio device input validation (`device`/`outDevice`/`inDevice`), NRT `Score` OSC message validation, checksum enforcement (`requireChecksum`), staged runtime/plugin provisioning, process-tree cleanup on recovery/shutdown, and `startup.sc` path blocking with a 300-second realtime render cap.

## [0.2.2] - 2026-12-10

### Security
- Closed additional `sclang` sandbox bypasses (`Recorder`, `SynthDef.store`, `History`, `SCDoc`, `parseYAMLFile`/`parseJSONFile`, `runInTerminal`, `superPerform`, `currentEnvironment`), gated `Score` exports behind `allowScore`, validated `.zip` Central Directory entries before extraction, ensured `-l` fallback `sclang_conf.yaml`, and verified canonical containment during `--uninstall --remove-local-config`.

## [0.2.1] - 2026-12-10

### Security
- Inlined per-call evaluation wrappers in `SCSession`, blocked functional call bypasses and raw OSC filesystem commands, gated `sc3-plugins` actions behind `SUPERCOLLIDER_MCP_ALLOW_QUARKS=true`, isolated `sclang` XDG config/data paths, and staged tar extractions with `tar -tvf` symlink/hardlink checks.

## [0.2.0] - 2026-12-10

### Added
- Added `uninstall_sc3_plugins` action to `manage_extensions` to unregister and remove managed `sc3-plugins`.
- Added `--uninstall` / `--clean` / `--remove-local-config` CLI flags to clean up `~/.supercollider-mcp` and optional project-local IDE MCP configs and `SKILL.md`.

### Security
- Hardened `sclang` lexical comment/string stripping, child process environment isolation (`buildSafeChildEnv`), evaluation timeout recovery, 512 KB code input cap, unconditional `.scd` safety validation, and `persist-credentials: false` in the npm publish workflow.

## [0.1.23] - 2026-12-10

### Added
- Added `shutdown_engine` MCP tool for explicit engine cleanup.
- Added automatic engine startup on first music/synthesis tool calls (`play_code`, `.scd` tools, `inspect_sc_class`, etc.) and simplified the `setup_and_status` prompt.

## [0.1.22] - 2026-12-08

### Added
- Added `learn_supercollider` tool plus `learn_supercollider` and `sound_recipe` MCP prompts for interactive tutorials, sound design recipes, topic search, and HelpSource guide discovery.

## [0.1.21] - 2026-12-08

### Added
- Added spatial/multichannel audio options, `supernova` support, separate input/output device selection, `TempoClock` evaluation, and toggleable multichannel lookahead limiter in `setup_engine`.
- Added true NRT pattern/`Score` rendering (`Pattern.asScore` / `Score.recordNRT`) supporting WAV/AIFF/CAF/FLAC and `// @include` / `includeFiles`.
- Added observability, audio, MIDI, and extension tools: `get_logs`, `analyze_audio`, `set_control`, `list_audio_files`, `load_audio_buffer`, `list_and_configure_midi`, and `manage_extensions`.

## [0.1.20] - 2026-12-08

### Fixed
- Hardened workspace symlink containment (`lstatSync`), runtime archive provisioning (checksum/redirect/DMG mount/tar checks and extraction rollback), `sclang` startup timeout cleanup, and stdout buffer caps.

## [0.1.19] - 2026-12-07

### Changed
- Upgraded `zod` to v4 and updated `ZodError` handling.

## [0.1.18] - 2026-12-07

### Fixed
- Enforced safe workspace path resolution (`resolveSafeWorkspacePath`) and hardened tool input validation.

## [0.1.17] - 2026-12-07

### Changed
- Automated staged npm publishing on `v*` tag pushes via `.github/workflows/publish-npm.yml` and updated the release script to use `--follow-tags`.

## [0.1.15] - 2026-12-06

### Changed
- Updated `README.md` Claude Code installation instructions (`@latest`) and removed outdated `v0.1.11` highlights.

## [0.1.14] - 2026-12-06

### Fixed
- Fixed release script tag behavior and added `release:next` for pre-releases.

## [0.1.13] - 2026-12-06

### Fixed
- Prevented unhandled `error` events in `SCSession` and improved Windows archive extraction.

## [0.1.12] - 2026-12-06

### Added
- Added `add_skill_file` tool and `setup_and_status` / `add_skill` MCP prompts.

## [0.1.11] - 2026-12-06

### Fixed
- Fixed `sclang` session lifecycle, SCDoc/class introspection, `.scd` file workflows, and WAV export.

## [0.1.10] - 2026-12-06

### Added
- Added `inspect_sc_class`, `lookup_sc_docs`, and `SKILL.md` for compiler reflection and SCDoc lookup.

## [0.1.7] - 2026-12-06

### Added
- Added `check_updates` tool to query the npm registry for newer package versions.

## [0.1.6] - 2026-12-06

### Added
- Added file-first `.scd` workflow tools (`create_scd_file`, `update_scd_file`, `play_scd_file`, `export_scd_to_wav`).

## [0.1.2] - 2026-12-06

### Added
- Initial public release of `supercollider-headless-mcp` with headless SuperCollider runtime provisioning, `setup_engine`, `play_code`, `stop_all`, `list_and_set_audio_device`, `export_wav`, and `get_status`.

[Unreleased]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.13...HEAD
[0.3.13]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.12...v0.3.13
[0.3.12]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.11...v0.3.12
[0.3.11]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.10...v0.3.11
[0.3.10]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.9...v0.3.10
[0.3.9]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.8...v0.3.9
[0.3.8]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.23...v0.2.0
[0.1.23]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.22...v0.1.23
[0.1.22]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.21...v0.1.22
[0.1.21]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.20...v0.1.21
[0.1.20]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.19...v0.1.20
[0.1.19]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.18...v0.1.19
[0.1.18]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.17...v0.1.18
[0.1.17]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.15...v0.1.17
[0.1.15]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.14...v0.1.15
[0.1.14]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.13...v0.1.14
[0.1.13]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.12...v0.1.13
[0.1.12]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/101a36d...v0.1.12
[0.1.11]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.10...101a36d
[0.1.10]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.8...v0.1.10
[0.1.7]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/dheerajstvpm/supercollider-headless-mcp/compare/v0.1.4...v0.1.6
[0.1.2]: https://github.com/dheerajstvpm/supercollider-headless-mcp/releases/tag/v0.1.2
