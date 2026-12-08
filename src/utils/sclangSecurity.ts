/**
 * Static safety guard for SuperCollider (sclang) code evaluated by the MCP server.
 * Blocks OS command execution, arbitrary filesystem I/O, external networking, and
 * dynamic code evaluation / reflection bypasses unless explicitly opted in via
 * SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true or scoped capability flags.
 */

export type SecurityCapability = "osc" | "quarks" | "hid";

export interface SecurityCapabilityFlags {
  allowOSC?: boolean;
  allowQuarks?: boolean;
  allowHID?: boolean;
}

let sessionCapabilities: SecurityCapabilityFlags = {};

export function setSessionSecurityCapabilities(flags: SecurityCapabilityFlags): void {
  sessionCapabilities = {
    allowOSC: flags.allowOSC ?? false,
    allowQuarks: flags.allowQuarks ?? false,
    allowHID: flags.allowHID ?? false
  };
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
    label: "OS process execution (unixCmd/systemCmd)",
    pattern: /\b(unixCmd|systemCmd|unixCmdGetStdOut|unixCmdGetStdOutLines)\b/
  },
  {
    label: "OS pipe execution (Pipe)",
    pattern: /\bPipe\b/
  },
  {
    label: "Filesystem or archive class (File/PathName/FileReader/Archive)",
    pattern: /\b(File|UnixFILE|FileReader|TabFileReader|CSVFileReader|SemiColonFileReader|PathName|Archive)\b/
  },
  {
    label: "Quarks or LanguageConfig class",
    pattern: /\b(LanguageConfig|Quarks|Quark)\b/,
    capability: "quarks"
  },
  {
    label: "Unconstrained audio/SynthDef file write primitive",
    pattern: /\b(writeDefFile|prepareForRecord|recordNRT)\b/
  },
  {
    label: "External network OSC primitive (NetAddr)",
    pattern: /\bNetAddr\b/,
    capability: "osc"
  },
  {
    label: "Hardware I/O primitive (SerialPort/HID)",
    pattern: /\b(SerialPort|HID|HIDFunc)\b/,
    capability: "hid"
  },
  {
    label: "IDE or interpreter control primitive",
    pattern: /\b(Document|thisProcess|Interpreter)\b/
  },
  {
    label: "Main lifecycle/file control",
    pattern: /\bMain\s*\.\s*(recompile|shutdown|open|openTextFile)\b/
  },
  {
    label: "Platform directory or process control",
    pattern: /\bPlatform\s*\.\s*(killAll|userHomeDir|userAppSupportDir|systemAppSupportDir|userConfigDir|resourceDir)\b/
  },
  {
    label: "Dynamic code evaluation (compile/interpret/executeFile/loadPaths)",
    pattern: /\b(compile|compileFile|interpret|interpretPrint|executeFile|loadPaths|loadRelative)\b/
  },
  {
    label: "Dynamic method dispatch (perform/tryPerform)",
    pattern: /\b(perform|performList|performMsg|tryPerform|objectPerform|performWithEnvir|performKeyValuePairs)\b/
  },
  {
    label: "Function.newFrom",
    pattern: /\bFunction\s*\.\s*newFrom\b/
  }
];

/**
 * Strip SuperCollider // line comments and nested /* ... *\/ block comments
 * while preserving "..." string literals and '...' symbol literals.
 */
export function stripSclangComments(code: string): string {
  let out = "";
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1] : "";

    // Double-quoted string literal
    if (ch === "\"") {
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
        if (c === "\"") break;
      }
      continue;
    }

    // Single-quoted symbol literal
    if (ch === "'") {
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
        if (c === "'") break;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      out += " ";
      i += 2;
      while (i < len && code[i] !== "\n") {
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

function isCapabilityEnabled(capability: SecurityCapability, overrides?: SecurityCapabilityFlags): boolean {
  const effective = { ...getSessionSecurityCapabilities(), ...overrides };
  switch (capability) {
    case "osc":
      return effective.allowOSC === true;
    case "quarks":
      return effective.allowQuarks === true;
    case "hid":
      return effective.allowHID === true;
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
