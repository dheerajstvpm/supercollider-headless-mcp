import { z } from "zod";
import { SCSession, getGlobalSession } from "../engine/scSession.js";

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

function stripSchelpTags(text: string): string {
  return text
    .replace(/code::\s*/g, "```supercollider\n")
    .replace(/::code\s*/g, "\n```\n")
    .replace(/link::\s*([^\s]+)\s*/g, "[$1]($1)")
    .replace(/method::\s*([^\s]+)\s*/g, "`$1`")
    .replace(/class::\s*([^\s]+)\s*/g, "`$1`")
    .replace(/arg::\s*([^\s]+)\s*/g, "**$1**")
    .replace(/description::\s*/g, "")
    .replace(/seealso::\s*([^\s]+)\s*/g, "*See also: $1*")
    .replace(/category::\s*([^\s]+)\s*/g, "**Category:** $1\n")
    .replace(/related::\s*([^\s]+)\s*/g, "**Related:** $1\n")
    .replace(/^\s*\*\s*/gm, "- ")
    .trim();
}

export async function inspectScClass(args: z.infer<typeof INSPECT_SC_CLASS_SCHEMA>) {
  const session = await ensureSession();
  const className = args.className;

  const code = `
var klass = Class.findClass("${className}".asSymbol);
if (klass.isNil) {
  "CLASS_NOT_FOUND: ${className}".postln;
  nil;
} {
  var result = (
    className: klass.name.asString,
    superclass: (klass.superclass ? klass.superclass.name.asString : "Object"),
    isUGen: klass.isSubclassOf(UGen),
    classMethods: [],
    instanceMethods: [],
    allUGenSubclasses: []
  );

  // Class methods
  klass.classMethods.values.do { |meth|
    var sig = meth.prototypeFrame;
    var argNames = meth.argNames;
    var defaults = meth.defaultArgValues;
    result.classMethods = result.classMethods.add((
      name: meth.selector.asString,
      argNames: argNames ? argNames.collect(_.asString) : [],
      defaults: defaults ? defaults.collect(_.asCompileString) : [],
      numArgs: argNames ? argNames.size : 0
    ));
  };

  // Instance methods (including inherited)
  var currentClass = klass;
  while { currentClass.notNil } {
    currentClass.instanceMethods.values.do { |meth|
      var sig = meth.prototypeFrame;
      var argNames = meth.argNames;
      var defaults = meth.defaultArgValues;
      result.instanceMethods = result.instanceMethods.add((
        name: meth.selector.asString,
        argNames: argNames ? argNames.collect(_.asString) : [],
        defaults: defaults ? defaults.collect(_.asCompileString) : [],
        numArgs: argNames ? argNames.size : 0,
        definingClass: currentClass.name.asString
      ));
    };
    currentClass = currentClass.superclass;
  };

  // If querying UGen, list all UGen subclasses
  if (klass == UGen) {
    UGen.subclasses.do { |sub|
      result.allUGenSubclasses = result.allUGenSubclasses.add(sub.name.asString);
    };
  };

  result.asJSON;
}
  `;

  const result = await session.evaluate(code);

  if (result.error) {
    throw new Error(result.error);
  }

  if (result.output.includes("CLASS_NOT_FOUND")) {
    throw new Error(`Class '${className}' not found in SuperCollider`);
  }

  return {
    success: true,
    className,
    data: result.returnValue
  };
}

export async function lookupScDocs(args: z.infer<typeof LOOKUP_SC_DOCS_SCHEMA>) {
  const session = await ensureSession();
  const query = args.query;

  const code = `
var query = "${query}";
var helpFile = SCDoc.findHelpFile(query);
if (helpFile.isNil) {
  // Fallback: search HelpSource directory
  var helpDir = FileName.new("HelpSource").resolveRelative("");
  var files = helpDir.glob("*.schelp");
  var matches = [];
  files.do { |f|
    var content = f.readAllString;
    if (content.matchRegexp(query, nil, true).notNil) {
      matches = matches.add(f.pathOnly);
    };
  };
  if (matches.isEmpty) {
    "DOC_NOT_FOUND: ".post; query.postln;
    nil;
  } {
    // Return first match's content
    var firstMatch = matches[0];
    var f = File(firstMatch);
    var content = f.readAllString;
    f.close;
    content;
  };
} {
  var f = File(helpFile);
  var content = f.readAllString;
  f.close;
  content;
}
  `;

  const result = await session.evaluate(code);

  if (result.error) {
    throw new Error(result.error);
  }

  if (result.output.includes("DOC_NOT_FOUND")) {
    throw new Error(`No documentation found for '${query}'`);
  }

  const rawContent = result.returnValue as string;
  const cleanedMarkdown = stripSchelpTags(rawContent);

  return {
    success: true,
    query,
    markdown: cleanedMarkdown,
    rawContent: rawContent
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
    description: "Look up official SuperCollider documentation (.schelp files) via SCDoc. Parses and strips .schelp tags into clean Markdown with summary, arguments, and runnable examples.",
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