/**
 * Static safety guard for SuperCollider (sclang) code evaluated by the MCP server.
 * Blocks OS command execution, arbitrary filesystem I/O, external networking, and
 * dynamic code evaluation / reflection bypasses unless explicitly opted in via
 * SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true or scoped capability flags.
 */

export type SecurityCapability = "osc" | "quarks" | "hid" | "score";

const UNSAFE_AUDIO_DEVICE_CHARS = /[\x00-\x1f\x7f"'\\`$%;&|><!*?{}~^]/;

/**
 * Validate an audio device name or index passed to ServerOptions (-H) before
 * interpolating it into sclang startup/reboot code (ServerOptions.asOptionsString
 * wraps device names with String.quote and passes them to unixCmd).
 */
export function assertSafeAudioDeviceName(value: string, fieldName: string = "device"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${fieldName}: audio device name cannot be empty.`);
  }
  if (value.length > 256) {
    throw new Error(`Invalid ${fieldName}: audio device name exceeds 256 characters.`);
  }
  if (UNSAFE_AUDIO_DEVICE_CHARS.test(value)) {
    throw new Error(
      `Security policy blocked ${fieldName}: audio device name contains disallowed quote, escape, or shell metacharacters.`
    );
  }
  return value;
}

export function isUnverifiedDownloadAuthorized(): boolean {
  if (isUnsafeSclangAllowed()) {
    return true;
  }
  const val = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"]?.trim().toLowerCase();
  return val === "0" || val === "false";
}

export function assertChecksumDownloadPolicy(
  options: { requireChecksum?: boolean; expectedSha256?: string },
  contextLabel: string
): void {
  const configuredSha = (options.expectedSha256 ?? process.env["SUPERCOLLIDER_EXPECTED_SHA256"])?.trim();
  if (configuredSha) {
    return;
  }
  const requireChecksum = options.requireChecksum ?? true;
  if (!requireChecksum && !isUnverifiedDownloadAuthorized()) {
    throw new Error(
      `Security policy blocked ${contextLabel}: 'requireChecksum: false' requires host environment authorization (set SUPERCOLLIDER_REQUIRE_CHECKSUM=false or SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true in your MCP server env, or provide expectedSha256).`
    );
  }
}

export interface SecurityCapabilityFlags {
  allowOSC?: boolean;
  allowQuarks?: boolean;
  allowHID?: boolean;
  allowScore?: boolean;
}

let sessionCapabilities: SecurityCapabilityFlags = {};

export function setSessionSecurityCapabilities(flags: SecurityCapabilityFlags): void {
  sessionCapabilities = {
    allowOSC: flags.allowOSC ?? false,
    allowQuarks: flags.allowQuarks ?? false,
    allowHID: flags.allowHID ?? false
  };
}

export function isHostCapabilityAuthorized(capability: SecurityCapability): boolean {
  if (isUnsafeSclangAllowed()) {
    return true;
  }
  switch (capability) {
    case "osc":
      return isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_OSC");
    case "quarks":
      return isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_QUARKS");
    case "hid":
      return isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_HID");
    case "score":
      return false;
  }
}

export function assertHostCapabilityAuthorized(
  capability: Exclude<SecurityCapability, "score">,
  contextLabel: string,
  requirementLabel?: string,
  options: { allowSessionFlag?: boolean } = {}
): void {
  const authorized = options.allowSessionFlag
    ? isUnsafeSclangAllowed() || isCapabilityEnabled(capability)
    : isHostCapabilityAuthorized(capability);
  if (authorized) {
    return;
  }
  const envVar = `SUPERCOLLIDER_MCP_ALLOW_${capability.toUpperCase()}=true`;
  const setupParamMap: Record<Exclude<SecurityCapability, "score">, string> = {
    osc: "allowOSC",
    quarks: "allowQuarks",
    hid: "allowHID"
  };
  const target = requirementLabel ?? `'${setupParamMap[capability]}'`;
  throw new Error(
    `Security policy blocked ${contextLabel}: ${target} requires host environment authorization (set ${envVar} or SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true in your MCP server env).`
  );
}

export function getSessionSecurityCapabilities(): SecurityCapabilityFlags {
  return {
    allowOSC: sessionCapabilities.allowOSC === true || isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_OSC"),
    allowQuarks: sessionCapabilities.allowQuarks === true || isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_QUARKS"),
    allowHID: sessionCapabilities.allowHID === true || isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_HID")
  };
}

function isEnvFlagEnabled(name: string): boolean {
  const val = process.env[name]?.trim().toLowerCase();
  return val === "1" || val === "true";
}

interface BlockedRule {
  label: string;
  pattern: RegExp;
  capability?: SecurityCapability;
  alternative?: string;
  allowSymbolOptIn?: boolean;
}

const VALID_SYMBOL_TOKEN_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse host-configured comma-separated sclang symbol exemptions from
 * SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS (for resolving false positives without
 * disabling all sandboxing via SUPERCOLLIDER_MCP_ALLOW_UNSAFE).
 */
export function getAllowedSclangSymbols(): Set<string> {
  const raw = process.env["SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS"]?.trim();
  if (!raw) return new Set();
  const allowed = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (!VALID_SYMBOL_TOKEN_REGEX.test(token)) {
      throw new Error(
        `Invalid symbol '${token}' in SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS (expected identifier matching ${VALID_SYMBOL_TOKEN_REGEX}).`
      );
    }
    allowed.add(token);
  }
  return allowed;
}

/**
 * Parse host-configured extra NRT Score OSC commands from
 * SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS (comma-separated, optional leading '/').
 */
export function getAllowedScoreCommands(): string[] {
  const raw = process.env["SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS"]?.trim();
  if (!raw) return [];
  const cmds: string[] = [];
  for (const part of raw.split(",")) {
    const cmd = part.trim().replace(/^\/+/, "");
    if (!cmd) continue;
    if (!VALID_SYMBOL_TOKEN_REGEX.test(cmd)) {
      throw new Error(
        `Invalid OSC command '${part.trim()}' in SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS (expected identifier like 'b_read').`
      );
    }
    cmds.push(cmd);
  }
  return cmds;
}

const BLOCKED_SCLANG_RULES: BlockedRule[] = [
  {
    label: "OS process execution (unixCmd/systemCmd/runInTerminal/Git)",
    pattern: /\b(unixCmd|prUnixCmd|systemCmd|unixCmdGetStdOut|unixCmdGetStdOutLines|runInTerminal|Git)\b/
  },
  {
    label: "OS pipe execution (Pipe)",
    pattern: /\bPipe\b/
  },
  {
    label: "Filesystem, archive, History, or SoundFile class (File/PathName/Archive/History/SoundFile)",
    pattern: /\b(File|UnixFILE|FileReader|TabFileReader|CSVFileReader|SemiColonFileReader|PathName|Archive|SoundFile|History|SCDoc|SCDocHTMLRenderer|SCDocParser|SCDocEntry|SCDocNode)\b/,
    alternative: "Use list_audio_files, load_audio_buffer (~mcpBuffers), analyze_audio, or create_scd_file for workspace-safe file access.",
    allowSymbolOptIn: true
  },
  {
    label: "Archive, History, file-parsing, or path-standardization method",
    pattern: /\b(writeArchive|readArchive|loadArchive|writeTextArchive|readTextArchive|writeBinaryArchive|readBinaryArchive|asTextArchive|asBinaryArchive|standardizePath|realPath|absolutePath|pathMatch|saveCS|loadCS|saveStory|loadStory|parseYAMLFile|parseJSONFile|cachedBuffersDo)\b|\.\s*(mkdir|path_)\b|\b(mkdir|path_)\s*\(|\.\s*path\s*=(?!=)/,
    allowSymbolOptIn: true
  },
  {
    label: "Direct disk read/write method (.read/.write)",
    pattern: /\b(read|readChannel|readNoUpdate|cueSoundFile|write|allocRead|allocReadChannel)\s*\(|\.\s*(read|readChannel|readNoUpdate|cueSoundFile|write|allocRead|allocReadChannel)\b/,
    alternative: "Use load_audio_buffer (for samples into ~mcpBuffers) or export_wav / export_scd_to_wav (for audio output).",
    allowSymbolOptIn: true
  },
  {
    label: "Environment variable access (getenv/setenv)",
    pattern: /\b(getenv|setenv|unsetenv)\b/,
    allowSymbolOptIn: true
  },
  {
    label: "Quarks or LanguageConfig class",
    pattern: /\b(LanguageConfig|Quarks|Quark)\b|\.\s*(include|exclude)\b|\b(include|exclude)\s*\(/,
    capability: "quarks",
    alternative: "Use the manage_extensions tool (list, install_sc3_plugins, add_include_path, install_quark) instead.",
    allowSymbolOptIn: true
  },
  {
    label: "Unconstrained audio/SynthDef/Score file write primitive",
    pattern: /\b(writeDefFile|prepareForRecord|recordNRT|recordNRTThen|writeOnce|Recorder|saveToFile|writeOSCFile|writeFromFile)\b|\.\s*(record|store)\b|\b(record|store)\s*\(/,
    alternative: "Use SynthDef(...).add for live synthesis and export_wav / export_scd_to_wav for workspace-safe audio rendering.",
    allowSymbolOptIn: true
  },
  {
    label: "Score live OSC bundle playback outside offline NRT export",
    pattern: /\bScore\b/,
    capability: "score",
    alternative: "Save or pass Score code to export_wav / export_scd_to_wav for offline NRT rendering."
  },
  {
    label: "External network OSC primitive (NetAddr)",
    pattern: /\bNetAddr\b/,
    capability: "osc"
  },
  {
    label: "Raw OSC messaging or UDP port control (sendMsg/sendBundle/addr/openUDPPort)",
    pattern: /\b(sendMsg|listSendMsg|sendBundle|listSendBundle|sendRaw|sendStatusMsg|openUDPPort|prOpenOSCUDPPort|prOpenRawUDPPort)\b|\.\s*addr\b|\baddr\s*\(/,
    capability: "osc",
    alternative: "Use set_control for live node/group/bus/Ndef parameter updates."
  },
  {
    label: "Server OSC filesystem command (b_read/b_write/d_load/loadDirectory)",
    pattern: /\b(b_read|b_readChannel|b_allocRead|b_allocReadChannel|b_write|d_load|d_loadDir|loadDirectory)\b/,
    alternative: "Use load_audio_buffer (~mcpBuffers) to load workspace audio samples safely.",
    allowSymbolOptIn: true
  },
  {
    label: "Hardware I/O primitive (SerialPort/HID)",
    pattern: /\b(SerialPort|HID|HIDFunc)\b/,
    capability: "hid"
  },
  {
    label: "IDE, process, or interpreter control primitive",
    pattern: /\b(Document|thisProcess|thisMethod|Interpreter|Process|topEnvironment|currentEnvironment|envirGet|envirPut)\b/
  },
  {
    label: "Internal MCP session environment symbol",
    pattern: /~mcp(?!Buffers\b|MidiOut\b)[A-Za-z0-9_]*/
  },
  {
    label: "Server or Score executable/options override (.program/.bindAddress/.ugenPluginsPath)",
    pattern: /\b(Server|Score)\s*\.\s*(program|new|remote|fromName)\b|\bServer\s*\(|\.\s*(program|bindAddress|ugenPluginsPath|restrictedPath|inputStreamsEnabled|outputStreamsEnabled|device|outDevice|inDevice|protocol)\s*=(?!=)|\b(program_|bindAddress_|ugenPluginsPath_|restrictedPath_|inputStreamsEnabled_|outputStreamsEnabled_|device_|outDevice_|inDevice_|protocol_)\s*\(/
  },
  {
    label: "Main/Server/process lifecycle or OS control",
    pattern: /\bMain\s*\.\s*(recompile|shutdown|open|openTextFile|openUDPPort|prOpenOSCUDPPort|prOpenRawUDPPort)\b|\b(recompile|shutdown|prHalt|crash|openTextFile|openOS|openDocument|openHTMLFile)\b|\bopen\s*\(|\.\s*(exit|quit|boot|reboot|bootServerApp|bootInProcess)\b|\b(exit|quit|boot|reboot|bootServerApp|bootInProcess)\s*\(/,
    alternative: "Use stop_all to silence audio or shutdown_engine to stop the server cleanly.",
    allowSymbolOptIn: true
  },
  {
    label: "Platform directory or process control",
    pattern: /\bPlatform\s*\.\s*(killAll|killProcessByID|clearMetadata|userHomeDir|userAppSupportDir|systemAppSupportDir|userConfigDir|resourceDir)\b|\b(killAll|killProcessByID|clearMetadata|userHomeDir|userAppSupportDir|systemAppSupportDir|userConfigDir|resourceDir)\b/
  },
  {
    label: "Dynamic code evaluation (compile/interpret/executeFile/load)",
    pattern: /\b(compile|compileFile|interpret|interpretPrint|executeFile|loadPaths|loadRelative)\b|\.\s*load\b|\bload\s*\(/,
    alternative: "Use '// @include \"other.scd\"' or includeFiles in play_scd_file / export_scd_to_wav instead.",
    allowSymbolOptIn: true
  },
  {
    label: "Dynamic class or method reflection (asClass/Class/allClasses/findMethod/ObjectTable)",
    pattern: /\b(asClass|findMethod|findRespondingMethodFor|findOverriddenMethod|allClasses|allSubclasses|subclasses|superclasses|superclassesDo|nextclass|ownerClass|classVars|instVarAt|instVarPut|instVarSize|slotAt|slotPut|slotKey|slotIndex|slotsDo|slotValuesDo|getSlots|setSlots|getBackTrace|dumpBackTrace|dumpDetailedBackTrace|dumpByteCodes|dumpClassSubtree|Class|Meta_Class|ObjectTable)\b|\.\s*methods\b/,
    alternative: "Use the inspect_sc_class tool for class and method introspection."
  },
  {
    label: "Dynamic method dispatch (perform/Message/MethodQuote/applyTo)",
    pattern: /\b(perform|performList|performMsg|performArgs|tryPerform|objectPerform|objPerform|performInPlace|doFunctionPerform|performWithEnvir|performKeyValuePairs|superPerform|superPerformList|superPerformArgs|multiChannelPerform|functionPerformList|doListOp|applyTo|Message|MethodQuote)\b/
  },
  {
    label: "Unsafe Event dispatch or buffer I/O event type",
    pattern: /\b(allocWrite|allocRead|setProperties|midiEventFunctions|schedBundle|schedBundleArray)\b|\btype\s*:\s*\\(cue|load|read)\b|\\type\s*,\s*\\(cue|load|read)\b/
  },
  {
    label: "Function.newFrom",
    pattern: /\bFunction\s*\.\s*newFrom\b/
  }
];

/**
 * Strip SuperCollider // line comments and nested /* ... *\/ block comments
 * while preserving "..." string literals, '...' symbol literals, and $x char literals.
 * Fails closed on unterminated strings, symbols, or block comments.
 */
export function stripSclangComments(code: string): string {
  let out = "";
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1] : "";

    // Character literal ($x or $\x, e.g. $", $', $\", $\\)
    if (ch === "$") {
      out += ch;
      i++;
      if (i < len) {
        const c = code[i]!;
        out += c;
        i++;
        if (c === "\\" && i < len) {
          out += code[i]!;
          i++;
        }
      }
      continue;
    }

    // Double-quoted string literal
    if (ch === "\"") {
      let closed = false;
      out += ch;
      i++;
      while (i < len) {
        const c = code[i]!;
        out += c;
        if (c === "\\" && i + 1 < len) {
          i++;
          out += code[i]!;
          i++;
          continue;
        }
        i++;
        if (c === "\"") {
          closed = true;
          break;
        }
      }
      if (!closed) {
        throw new Error("Security policy blocked sclang code: unterminated string literal.");
      }
      continue;
    }

    // Single-quoted symbol literal
    if (ch === "'") {
      let closed = false;
      out += ch;
      i++;
      while (i < len) {
        const c = code[i]!;
        out += c;
        if (c === "\\" && i + 1 < len) {
          i++;
          out += code[i]!;
          i++;
          continue;
        }
        i++;
        if (c === "'") {
          closed = true;
          break;
        }
      }
      if (!closed) {
        throw new Error("Security policy blocked sclang code: unterminated symbol literal.");
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      out += " ";
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") {
        i++;
      }
      continue;
    }

    // Nested block comment
    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        const c = code[i]!;
        const n = i + 1 < len ? code[i + 1] : "";
        if (c === "/" && n === "*") {
          depth++;
          i += 2;
        } else if (c === "*" && n === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) {
        throw new Error("Security policy blocked sclang code: unterminated block comment.");
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

export function isUnsafeSclangAllowed(): boolean {
  return isEnvFlagEnabled("SUPERCOLLIDER_MCP_ALLOW_UNSAFE");
}

export function isCapabilityEnabled(capability: SecurityCapability, overrides?: SecurityCapabilityFlags): boolean {
  const effective = { ...getSessionSecurityCapabilities(), ...overrides };
  switch (capability) {
    case "osc":
      return effective.allowOSC === true;
    case "quarks":
      return effective.allowQuarks === true;
    case "hid":
      return effective.allowHID === true;
    case "score":
      return overrides?.allowScore === true;
  }
}

function formatBlockedSclangError(
  contextLabel: string,
  rule: BlockedRule,
  rawMatch: string,
  normalizedToken: string
): Error {
  const parts: string[] = [
    `Security policy blocked ${contextLabel}: disallowed ${rule.label} ('${rawMatch}').`
  ];
  if (rule.alternative) {
    parts.push(rule.alternative);
  }
  if (rule.capability === "score") {
    parts.push(
      `Use export_wav or export_scd_to_wav for offline Score NRT rendering, or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true in your MCP server env.`
    );
  } else if (rule.capability) {
    const envVar = `SUPERCOLLIDER_MCP_ALLOW_${rule.capability.toUpperCase()}=true`;
    const setupParamMap: Record<Exclude<SecurityCapability, "score">, string> = {
      osc: "allowOSC",
      quarks: "allowQuarks",
      hid: "allowHID"
    };
    const setupParam = `${setupParamMap[rule.capability]}: true`;
    parts.push(
      `To allow this capability, set ${envVar} in your MCP server env and pass ${setupParam} to setup_engine (or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true).`
    );
  } else if (rule.allowSymbolOptIn && VALID_SYMBOL_TOKEN_REGEX.test(normalizedToken)) {
    parts.push(
      `If you intentionally need '${normalizedToken}', add '${normalizedToken}' to SUPERCOLLIDER_MCP_ALLOW_SCLANG_SYMBOLS in your MCP server env (or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true).`
    );
  } else {
    parts.push(`Set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true in your MCP server env to permit unrestricted sclang execution.`);
  }
  return new Error(parts.join(" "));
}

/**
 * Verify that user- or file-supplied sclang code does not invoke dangerous OS,
 * filesystem, network, or dynamic evaluation primitives unless explicitly opted in.
 */
export function assertSafeSclangCode(
  code: string,
  contextLabel: string = "sclang code",
  overrides?: SecurityCapabilityFlags
): void {
  if (isUnsafeSclangAllowed()) {
    return;
  }

  const stripped = stripSclangComments(code);
  const allowedSymbols = getAllowedSclangSymbols();

  for (const rule of BLOCKED_SCLANG_RULES) {
    if (rule.capability && isCapabilityEnabled(rule.capability, overrides)) {
      if (rule.capability === "score" && /\bScore\b/.test(stripped) && /(\.\s*play\b|\bplay\s*\()/.test(stripped)) {
        throw new Error(
          `Security policy blocked ${contextLabel}: Score live playback (.play) is disallowed; return the Score object for NRT rendering instead, or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true in your MCP server env.`
        );
      }
      continue;
    }

    const flags = rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`;
    const globalRegex = new RegExp(rule.pattern.source, flags);
    for (const match of stripped.matchAll(globalRegex)) {
      const rawMatch = match[0];
      const normalizedToken = rawMatch.replace(/^[\s.]+|[\s(=]+$/g, "");
      if (rule.allowSymbolOptIn && allowedSymbols.has(normalizedToken)) {
        continue;
      }
      throw formatBlockedSclangError(contextLabel, rule, rawMatch, normalizedToken);
    }
  }
}
