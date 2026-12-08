import { z } from "zod";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";

const ADD_SKILL_FILE_SCHEMA = z.object({
  targetPath: z
    .string()
    .optional()
    .describe("Target project directory or full path for SKILL.md (defaults to SKILL.md in current working directory)"),
  overwrite: z
    .boolean()
    .optional()
    .default(false)
    .describe("Overwrite an existing SKILL.md file if present")
});

export const SKILL_FILE_SCHEMAS = {
  ADD_SKILL_FILE_SCHEMA
};

export const SKILL_FILE_TOOLS = [
  {
    name: "add_skill_file",
    description:
      "Copy the bundled SuperCollider Headless MCP SKILL.md guide into a project directory so AI assistants automatically follow the verified .scd workflow.",
    inputSchema: {
      type: "object",
      properties: {
        targetPath: {
          type: "string",
          description:
            "Target project directory or full path for SKILL.md (defaults to SKILL.md in current working directory)"
        },
        overwrite: {
          type: "boolean",
          description: "Overwrite an existing SKILL.md file if present",
          default: false
        }
      },
      required: []
    }
  }
];

function resolveSkillDestination(targetPath?: string): string {
  if (!targetPath || !targetPath.trim()) {
    return resolveSafeWorkspacePath("SKILL.md").fullPath;
  }

  const trimmed = targetPath.trim();
  const { fullPath: resolved } = resolveSafeWorkspacePath(trimmed, { allowRoot: true });

  if (
    trimmed.endsWith("/") ||
    trimmed.endsWith("\\") ||
    (existsSync(resolved) && statSync(resolved).isDirectory()) ||
    !basename(resolved).toLowerCase().endsWith(".md")
  ) {
    return resolveSafeWorkspacePath(join(resolved, "SKILL.md")).fullPath;
  }

  if (basename(resolved).toLowerCase() !== "skill.md") {
    throw new Error("Access denied: add_skill_file can only write files named SKILL.md.");
  }

  return resolved;
}

export function readBundledSkillMd(): string {
  const skillUrl = new URL("../../SKILL.md", import.meta.url);
  return readFileSync(skillUrl, "utf-8");
}

export async function addSkillFile(args: z.infer<typeof ADD_SKILL_FILE_SCHEMA>) {
  const destPath = resolveSkillDestination(args.targetPath);

  if (existsSync(destPath) && !args.overwrite) {
    return {
      success: false,
      alreadyExists: true,
      filePath: destPath,
      message: `SKILL.md already exists at ${destPath}. Pass overwrite: true to replace it.`
    };
  }

  assertNotSymlink(destPath);
  const content = readBundledSkillMd();
  mkdirSync(dirname(destPath), { recursive: true });
  assertNotSymlink(destPath);
  writeFileSync(destPath, content, "utf-8");

  return {
    success: true,
    filePath: destPath,
    bytesWritten: Buffer.byteLength(content, "utf-8"),
    message: `Added SKILL.md to ${destPath}`
  };
}
