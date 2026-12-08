/**
 * Static safety guard for SuperCollider (sclang) code evaluated by the MCP server.
 * Blocks OS command execution, arbitrary filesystem I/O, external networking, and
 * dynamic code evaluation / reflection bypasses unless explicitly opted in via
 * SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true.
 */

interface BlockedRule {
  label: string;
  pattern: RegExp;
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
    label: "Filesystem or config class (File/PathName/LanguageConfig/Quarks)",
    pattern: /\b(File|UnixFILE|FileReader|TabFileReader|CSVFileReader|SemiColonFileReader|PathName|LanguageConfig|Quarks|Quark|Archive)\b/
  },
  {
    label: "Unconstrained audio/SynthDef file write primitive",
    pattern: /\b(writeDefFile|prepareForRecord|recordNRT)\b/
  },
  {
    label: "Network, hardware, IDE, or interpreter control primitive",
    pattern: /\b(NetAddr|SerialPort|HID|HIDFunc|Document|thisProcess|Interpreter)\b/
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
  const val = process.env["SUPERCOLLIDER_MCP_ALLOW_UNSAFE"]?.trim().toLowerCase();
  return val === "1" || val === "true";
}

/**
 * Verify that user- or file-supplied sclang code does not invoke dangerous OS,
 * filesystem, network, or dynamic evaluation primitives unless explicitly opted in.
 */
export function assertSafeSclangCode(code: string, contextLabel: string = "sclang code"): void {
  if (isUnsafeSclangAllowed()) {
    return;
  }

  const stripped = stripSclangComments(code);

  for (const rule of BLOCKED_SCLANG_RULES) {
    const match = stripped.match(rule.pattern);
    if (match) {
      throw new Error(
        `Security policy blocked ${contextLabel}: disallowed ${rule.label} ('${match[0]}'). ` +
        `Set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true to permit unrestricted sclang execution.`
      );
    }
  }
}
