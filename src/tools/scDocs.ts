import { z } from "zod";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, basename } from "node:path";
import { SCSession, getGlobalSession, escapeSclangString } from "../engine/scSession.js";
import { getHelpSourceDir } from "../runtime/provisioner.js";

const INSPECT_SC_CLASS_SCHEMA = z.object({
  className: z.string().describe("SuperCollider class name (e.g., 'SinOsc', 'RLPF', 'Pbind', 'Env', 'Scale', 'UGen')")
});

const LOOKUP_SC_DOCS_SCHEMA = z.object({
  query: z.string().describe("Search query for documentation (e.g., 'SinOsc', 'PmonoArtic', 'Granular Synthesis', 'Ndef')")
});

async function ensureSession(): Promise<SCSession> {
  const session = getGlobalSession();
  if (!session || !session.isRunning()) {
    throw new Error("SuperCollider engine not running. Call setup_engine first.");
  }
  return session;
}

/**
 * Convert SuperCollider .schelp markup into clean, readable Markdown.
 */
export function stripSchelpTags(text: string): string {
  let out = text.replace(/\r\n/g, "\n");

  // Header metadata
  out = out
    .replace(/^class::\s*(.+)$/gm, "# $1\n")
    .replace(/^title::\s*(.+)$/gm, "# $1\n")
    .replace(/^summary::\s*(.+)$/gm, "> $1\n")
    .replace(/^categories::\s*(.+)$/gm, "**Categories:** $1")
    .replace(/^category::\s*(.+)$/gm, "**Category:** $1")
    .replace(/^related::\s*(.+)$/gm, "**Related:** $1")
    .replace(/^redirect::\s*(.+)$/gm, "**Redirect:** $1");

  // Section headings (line-level tags)
  out = out
    .replace(/^description::\s*$/gim, "## Description")
    .replace(/^classmethods::\s*$/gim, "## Class Methods")
    .replace(/^instancemethods::\s*$/gim, "## Instance Methods")
    .replace(/^examples::\s*$/gim, "## Examples")
    .replace(/^discussion::\s*$/gim, "### Discussion")
    .replace(/^returns::\s*(.*)$/gim, "**Returns:** $1")
    .replace(/^section::\s*(.+)$/gim, "## $1")
    .replace(/^subsection::\s*(.+)$/gim, "### $1")
    .replace(/^subsubsection::\s*(.+)$/gim, "#### $1")
    .replace(/^method::\s*(.+)$/gim, "\n### `$1`")
    .replace(/^copymethod::\s*(.+)$/gim, "\n### `$1` *(inherited)*")
    .replace(/^private::.*$/gm, "")
    .replace(/^argument::\s*(.+)$/gim, "\n- **`$1`**:");

  // Block code:: ... :: (multiline)
  out = out.replace(/code::([\s\S]*?)::/g, (_match, body: string) => {
    const trimmed = body.replace(/^\n+|\n+$/g, "");
    if (trimmed.includes("\n")) {
      return `\n\`\`\`supercollider\n${trimmed}\n\`\`\`\n`;
    }
    return `\`${trimmed}\``;
  });

  // Inline and block tags with :: delimiters
  out = out
    .replace(/teletype::([\s\S]*?)::/g, "`$1`")
    .replace(/strong::([\s\S]*?)::/g, "**$1**")
    .replace(/emphasis::([\s\S]*?)::/g, "*$1*")
    .replace(/soft::([\s\S]*?)::/g, "$1")
    .replace(/link::([^:]+?)::/g, (_m, target: string) => {
      const hashSplit = target.split("#");
      const label = hashSplit[1] ? `${basename(hashSplit[0] || target)}.${hashSplit[1]}` : basename(target);
      return `\`${label}\``;
    })
    .replace(/url::([^:]+?)::/g, "<$1>")
    .replace(/note::([\s\S]*?)::/g, (_m, body: string) => `\n> **Note:** ${body.trim()}\n`)
    .replace(/warning::([\s\S]*?)::/g, (_m, body: string) => `\n> **Warning:** ${body.trim()}\n`)
    .replace(/footnote::([\s\S]*?)::/g, " ($1)")
    .replace(/image::([^:]+?)::/g, "")
    .replace(/anchor::([^:]+?)::/g, "");

  // Lists / definition lists / tables
  out = out
    .replace(/(?:definitionlist|numberedlist|list|tree|table)::/gi, "")
    .replace(/^\s*::\s*$/gm, "")
    .replace(/^\s*##\s*(.+?)\s*\|\|\s*/gm, "- **$1**: ")
    .replace(/^\s*##\s*/gm, "- ")
    .replace(/^\s*\*\s*/gm, "- ");

  // Collapse excessive blank lines
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out;
}

const SC_CLASS_NAME_REGEX = /^[A-Z][A-Za-z0-9_]*$/;

export async function inspectScClass(args: z.infer<typeof INSPECT_SC_CLASS_SCHEMA>) {
  const className = args.className.trim();
  if (!SC_CLASS_NAME_REGEX.test(className)) {
    throw new Error(
      `Invalid SuperCollider class name '${className}'. Expected an identifier starting with an uppercase letter (A-Z, a-z, 0-9, _).`
    );
  }
  const session = await ensureSession();
  const escapedClassName = escapeSclangString(className);

  const code = `
var sym = "${escapedClassName}".asSymbol;
var klass = sym.asClass;
if (klass.isNil) {
  "CLASS_NOT_FOUND: ${escapedClassName}".postln;
  nil;
} {
  var formatMethod = { |meth, defClass|
    var rawArgs = meth.argNames;
    var proto = meth.prototypeFrame;
    var argNames = Array.new;
    var defaults = Array.new;
    if (rawArgs.notNil and: { rawArgs.size > 1 }) {
      (1 .. (rawArgs.size - 1)).do { |i|
        var defVal = nil;
        argNames = argNames.add(rawArgs[i].asString);
        if (proto.notNil and: { i < proto.size } and: { proto[i].notNil }) {
          defVal = proto[i].asCompileString;
        };
        defaults = defaults.add(defVal);
      };
    };
    (
      name: meth.name.asString,
      argNames: argNames,
      defaults: defaults,
      numArgs: argNames.size,
      definingClass: defClass.name.asString
    )
  };
  var classMethods = Array.new;
  var instanceMethods = Array.new;
  var seenClassMethods = Set.new;
  var seenInstanceMethods = Set.new;
  var currentMeta = klass.class;
  var currentClass = klass;
  var ugenSubs = Array.new;

  while { currentMeta.notNil and: { currentMeta != Class } } {
    if (currentMeta.methods.notNil) {
      currentMeta.methods.do { |meth|
        if (seenClassMethods.includes(meth.name).not) {
          seenClassMethods.add(meth.name);
          classMethods = classMethods.add(formatMethod.value(meth, currentMeta));
        };
      };
    };
    currentMeta = currentMeta.superclass;
  };

  while { currentClass.notNil } {
    if (currentClass.methods.notNil) {
      currentClass.methods.do { |meth|
        if (seenInstanceMethods.includes(meth.name).not) {
          seenInstanceMethods.add(meth.name);
          instanceMethods = instanceMethods.add(formatMethod.value(meth, currentClass));
        };
      };
    };
    currentClass = currentClass.superclass;
  };

  if (klass == UGen) {
    ugenSubs = UGen.allSubclasses.collect(_.name.asString).sort;
  };

  (
    className: klass.name.asString,
    superclass: if (klass.superclass.notNil) { klass.superclass.name.asString } { "nil" },
    isUGen: klass.isSubclassOf(UGen),
    classMethods: classMethods,
    instanceMethods: instanceMethods,
    allUGenSubclasses: ugenSubs
  );
}
  `;

  const result = await session.evaluate(code);

  if (result.error) {
    throw new Error(result.error);
  }

  if (result.output.includes("CLASS_NOT_FOUND") || result.returnValue === null) {
    throw new Error(`Class '${className}' not found in SuperCollider`);
  }

  return {
    success: true,
    className,
    data: result.returnValue
  };
}

function collectSchelpFiles(dir: string, out: string[] = []): string[] {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        collectSchelpFiles(fullPath, out);
      } else if (entry.isFile() && entry.name.endsWith(".schelp")) {
        out.push(fullPath);
      }
    }
  } catch {
    // ignore unreadable dirs
  }
  return out;
}

function findBestSchelpMatch(helpSourceDir: string, query: string): { filePath: string; matches: string[] } | null {
  const files = collectSchelpFiles(helpSourceDir);
  if (files.length === 0) return null;

  const trimmed = query.trim();
  const normalizedQuery = trimmed.replace(/\\/g, "/").replace(/\.schelp$/i, "").toLowerCase();

  // 1. Exact relative path match (e.g., "Classes/SinOsc" or "Guides/Tour_of_UGens")
  for (const file of files) {
    const rel = relative(helpSourceDir, file).replace(/\\/g, "/").replace(/\.schelp$/i, "").toLowerCase();
    if (rel === normalizedQuery) {
      return { filePath: file, matches: [rel] };
    }
  }

  // 2. Exact filename match (prefer Classes/ over others)
  const exactNameMatches = files.filter(f => basename(f, ".schelp").toLowerCase() === normalizedQuery);
  if (exactNameMatches.length > 0) {
    exactNameMatches.sort((a, b) => {
      const aClass = a.replace(/\\/g, "/").includes("/Classes/") ? 0 : 1;
      const bClass = b.replace(/\\/g, "/").includes("/Classes/") ? 0 : 1;
      return aClass - bClass;
    });
    return {
      filePath: exactNameMatches[0]!,
      matches: exactNameMatches.slice(0, 5).map(f => relative(helpSourceDir, f).replace(/\\/g, "/"))
    };
  }

  // 3. Partial filename or content keyword search
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  const scored: Array<{ file: string; score: number }> = [];

  for (const file of files) {
    const nameLower = basename(file, ".schelp").toLowerCase();
    const relLower = relative(helpSourceDir, file).replace(/\\/g, "/").toLowerCase();
    let score = 0;

    if (nameLower.includes(normalizedQuery)) score += 100;
    if (relLower.includes(normalizedQuery)) score += 40;

    let contentLower = "";
    try {
      contentLower = readFileSync(file, "utf-8").toLowerCase();
    } catch {
      continue;
    }

    if (contentLower.includes(normalizedQuery)) {
      score += 50;
      const headerSlice = contentLower.slice(0, 400);
      if (headerSlice.includes(normalizedQuery)) score += 40;
    } else if (terms.length > 1 && terms.every(t => contentLower.includes(t) || relLower.includes(t))) {
      score += 25;
    }

    if (score > 0) {
      scored.push({ file, score });
    }
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => b.score - a.score);
  return {
    filePath: scored[0]!.file,
    matches: scored.slice(0, 5).map(s => relative(helpSourceDir, s.file).replace(/\\/g, "/"))
  };
}

export async function lookupScDocs(args: z.infer<typeof LOOKUP_SC_DOCS_SCHEMA>) {
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(args.query)) {
    throw new Error("Documentation query contains invalid control characters.");
  }
  const query = args.query.trim();
  if (!query) {
    throw new Error("Documentation query cannot be empty.");
  }

  const session = getGlobalSession();
  let helpSourceDir = getHelpSourceDir(session?.isRunning() ? session.getRuntime().scDir : undefined);

  // If HelpSource wasn't found via filesystem heuristics, ask running sclang for SCDoc.helpSourceDir
  if (!existsSync(helpSourceDir)) {
    const activeSession = await ensureSession();
    const dirRes = await activeSession.evaluate("SCDoc.helpSourceDir");
    if (!dirRes.error && typeof dirRes.returnValue === "string" && existsSync(dirRes.returnValue)) {
      helpSourceDir = dirRes.returnValue;
    }
  }

  if (!existsSync(helpSourceDir)) {
    throw new Error(`HelpSource directory not found at ${helpSourceDir}`);
  }

  const match = findBestSchelpMatch(helpSourceDir, query);
  if (!match) {
    // Also try SCDoc.findHelpFile via sclang if available and running
    if (session && session.isRunning()) {
      const escapedQuery = escapeSclangString(query);
      const scdocRes = await session.evaluate(`SCDoc.findHelpFile("${escapedQuery}")`);
      if (!scdocRes.error && typeof scdocRes.returnValue === "string") {
        throw new Error(`No .schelp match for '${query}' in ${helpSourceDir}, though SCDoc points to ${scdocRes.returnValue}`);
      }
    }
    throw new Error(`No documentation found for '${query}'`);
  }

  const rawContent = readFileSync(match.filePath, "utf-8");
  const cleanedMarkdown = stripSchelpTags(rawContent);

  return {
    success: true,
    query,
    sourceFile: relative(helpSourceDir, match.filePath).replace(/\\/g, "/"),
    relatedMatches: match.matches,
    markdown: cleanedMarkdown,
    rawContent
  };
}

export const SC_DOCS_TOOLS = [
  {
    name: "inspect_sc_class",
    description: "Inspect a SuperCollider class via reflection — returns class hierarchy, all class/instance methods with exact argument names and default values. Also lists all UGen subclasses if querying 'UGen'.",
    inputSchema: {
      type: "object",
      properties: {
        className: { type: "string", description: "SuperCollider class name (e.g., 'SinOsc', 'RLPF', 'Pbind', 'Env', 'Scale', 'UGen')" }
      },
      required: ["className"]
    }
  },
  {
    name: "lookup_sc_docs",
    description: "Look up official SuperCollider documentation (.schelp files) via SCDoc/HelpSource. Parses and strips .schelp tags into clean Markdown with summary, arguments, and runnable examples.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (e.g., 'SinOsc', 'PmonoArtic', 'Granular Synthesis', 'Ndef')" }
      },
      required: ["query"]
    }
  }
];

export const SC_DOCS_SCHEMAS = {
  INSPECT_SC_CLASS_SCHEMA,
  LOOKUP_SC_DOCS_SCHEMA
};
