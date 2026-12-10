/**
 * Static safety guard for SuperCollider (sclang) code evaluated by the MCP server.
 * Blocks OS command execution, arbitrary filesystem I/O, external networking, and
 * dynamic code evaluation / reflection bypasses unless explicitly opted in via
 * SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true or scoped capability flags.
 */

export type SecurityCapability = "osc" | "quarks" | "hid" | "score";

export function isUnverifiedDownloadAuthorized(): boolean {
  if (isUnsafeSclangAllowed()) {
    return true;
  }
  const val = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"]?.trim().toLowerCase();
  return val === "0" || val === "false";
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
}

const BLOCKED_SCLANG_RULES: BlockedRule[] = [
  {
    label: "OS process execution (unixCmd/systemCmd/runInTerminal)",
    pattern: /\b(unixCmd|prUnixCmd|systemCmd|unixCmdGetStdOut|unixCmdGetStdOutLines|runInTerminal)\b/
  },
  {
    label: "OS pipe execution (Pipe)",
    pattern: /\bPipe\b/
  },
  {
    label: "Filesystem, archive, History, or SoundFile class (File/PathName/Archive/History/SoundFile)",
    pattern: /\b(File|UnixFILE|FileReader|TabFileReader|CSVFileReader|SemiColonFileReader|PathName|Archive|SoundFile|History|SCDoc)\b/
  },
  {
    label: "Archive, History, file-parsing, or path-standardization method",
    pattern: /\b(writeArchive|readArchive|loadArchive|writeTextArchive|readTextArchive|writeBinaryArchive|readBinaryArchive|asTextArchive|asBinaryArchive|standardizePath|realPath|absolutePath|pathMatch|saveCS|loadCS|saveStory|loadStory|parseYAMLFile|parseJSONFile|cachedBuffersDo)\b|\.\s*(mkdir|path_)\b|\b(mkdir|path_)\s*\(|\.\s*path\s*=(?!=)/
  },
  {
    label: "Direct disk read/write method (.read/.write)",
    pattern: /\b(read|readChannel|readNoUpdate|cueSoundFile|write|allocRead|allocReadChannel)\s*\(/
  },
  {
    label: "Environment variable access (getenv/setenv)",
    pattern: /\b(getenv|setenv|unsetenv)\b/
  },
  {
    label: "Quarks or LanguageConfig class",
    pattern: /\b(LanguageConfig|Quarks|Quark)\b|\.\s*(include|exclude)\b|\b(include|exclude)\s*\(/,
    capability: "quarks"
  },
  {
    label: "Unconstrained audio/SynthDef/Score file write primitive",
    pattern: /\b(writeDefFile|prepareForRecord|recordNRT|recordNRTThen|writeOnce|Recorder|saveToFile|writeOSCFile|writeFromFile)\b|\.\s*(record|store)\b|\b(record|store)\s*\(/
  },
  {
    label: "Score live OSC bundle playback outside offline NRT export",
    pattern: /\bScore\b/,
    capability: "score"
  },
  {
    label: "External network OSC primitive (NetAddr)",
    pattern: /\bNetAddr\b/,
    capability: "osc"
  },
  {
    label: "Raw OSC messaging (sendMsg/sendBundle/addr)",
    pattern: /\b(sendMsg|listSendMsg|sendBundle|listSendBundle|sendRaw|sendStatusMsg)\b|\.\s*addr\b|\baddr\s*\(/,
    capability: "osc"
  },
  {
    label: "Server OSC filesystem command (b_read/b_write/d_load/loadDirectory)",
    pattern: /\b(b_read|b_readChannel|b_allocRead|b_allocReadChannel|b_write|d_load|d_loadDir|loadDirectory)\b/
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
    label: "Server or Score executable override (.program)",
    pattern: /\b(Server|Score)\s*\.\s*program\b|\.\s*program\s*=|\bprogram_\s*\(/
  },
  {
    label: "Main/Server/process lifecycle or OS control",
    pattern: /\bMain\s*\.\s*(recompile|shutdown|open|openTextFile)\b|\b(recompile|shutdown|prHalt|crash|openTextFile|openOS)\b|\bopen\s*\(|\.\s*(exit|quit)\b|\b(exit|quit)\s*\(/
  },
  {
    label: "Platform directory or process control",
    pattern: /\bPlatform\s*\.\s*(killAll|killProcessByID|clearMetadata|userHomeDir|userAppSupportDir|systemAppSupportDir|userConfigDir|resourceDir)\b|\b(killAll|killProcessByID|clearMetadata|userHomeDir|userAppSupportDir|systemAppSupportDir|userConfigDir|resourceDir)\b/
  },
  {
    label: "Dynamic code evaluation (compile/interpret/executeFile/load)",
    pattern: /\b(compile|compileFile|interpret|interpretPrint|executeFile|loadPaths|loadRelative)\b|\.\s*load\b|\bload\s*\(/
  },
  {
    label: "Dynamic class or method reflection (asClass/Class/allClasses/findMethod)",
    pattern: /\b(asClass|findMethod|findRespondingMethodFor|findOverriddenMethod|allClasses|allSubclasses|subclasses|superclasses|superclassesDo|nextclass|ownerClass|classVars|instVarAt|instVarPut|instVarSize|slotAt|slotPut|slotKey|slotIndex|slotsDo|slotValuesDo|getSlots|setSlots|getBackTrace|dumpBackTrace|dumpDetailedBackTrace|dumpByteCodes|dumpClassSubtree|Class|Meta_Class)\b|\.\s*methods\b/
  },
  {
    label: "Dynamic method dispatch (perform/Message/MethodQuote/applyTo)",
    pattern: /\b(perform|performList|performMsg|performArgs|tryPerform|objectPerform|performWithEnvir|performKeyValuePairs|superPerform|superPerformList|superPerformArgs|multiChannelPerform|functionPerformList|doListOp|applyTo|Message|MethodQuote)\b/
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

  for (const rule of BLOCKED_SCLANG_RULES) {
    if (rule.capability && isCapabilityEnabled(rule.capability, overrides)) {
      if (rule.capability === "score" && /\bScore\b/.test(stripped) && /(\.\s*play\b|\bplay\s*\()/.test(stripped)) {
        throw new Error(
          `Security policy blocked ${contextLabel}: Score live playback (.play) is disallowed; return the Score object for NRT rendering instead.`
        );
      }
      continue;
    }
    const match = stripped.match(rule.pattern);
    if (match) {
      const hint = rule.capability
        ? `Enable capability '${rule.capability}' in setup_engine or set SUPERCOLLIDER_MCP_ALLOW_${rule.capability.toUpperCase()}=true (or SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true).`
        : `Set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true to permit unrestricted sclang execution.`;
      throw new Error(
        `Security policy blocked ${contextLabel}: disallowed ${rule.label} ('${match[0]}'). ${hint}`
      );
    }
  }
}
