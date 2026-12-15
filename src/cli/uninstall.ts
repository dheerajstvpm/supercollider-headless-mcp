import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

export interface UninstallOptions {
  homeDir?: string;
  cwd?: string;
  removeLocalConfig?: boolean;
}

export interface UninstallReport {
  managedDir: string;
  removedManagedDir: boolean;
  updatedConfigs: string[];
  removedSkillFile: string | null;
  warnings: string[];
}

interface LocalMcpConfigTarget {
  relPath: string;
  rootKey: "servers" | "mcpServers";
}

const LOCAL_MCP_CONFIG_TARGETS: LocalMcpConfigTarget[] = [
  { relPath: join(".vscode", "mcp.json"), rootKey: "servers" },
  { relPath: join(".cursor", "mcp.json"), rootKey: "mcpServers" },
  { relPath: join(".cline", "mcp_settings.json"), rootKey: "mcpServers" }
];

function isSuperColliderMcpEntry(key: string, entry: unknown): boolean {
  if (key === "supercollider") return true;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const rec = entry as Record<string, unknown>;
  if (typeof rec["command"] === "string" && rec["command"].includes("supercollider-headless-mcp")) {
    return true;
  }
  if (Array.isArray(rec["args"])) {
    return rec["args"].some(arg => typeof arg === "string" && arg.includes("supercollider-headless-mcp"));
  }
  return false;
}

function hasSymlinkInRelativePath(baseDir: string, relPath: string): boolean {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  let current = baseDir;
  for (const part of parts) {
    current = join(current, part);
    if (!existsSync(current)) return false;
    if (lstatSync(current).isSymbolicLink()) return true;
  }
  return false;
}

function isContainedWithinDir(baseDir: string, targetPath: string): boolean {
  const realBase = realpathSync(baseDir);
  const realTarget = realpathSync(targetPath);
  const rel = relative(realBase, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function removeFromLocalMcpConfig(
  cwd: string,
  target: LocalMcpConfigTarget,
  report: UninstallReport
): void {
  const fullPath = join(cwd, target.relPath);
  if (!existsSync(fullPath)) return;

  try {
    if (hasSymlinkInRelativePath(cwd, target.relPath) || !isContainedWithinDir(cwd, fullPath)) {
      report.warnings.push(`Skipped symbolic link config: ${target.relPath.replace(/\\/g, "/")}`);
      return;
    }

    const raw = readFileSync(fullPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

    const container = parsed[target.rootKey];
    if (!container || typeof container !== "object" || Array.isArray(container)) return;

    const serverMap = container as Record<string, unknown>;
    const keysToRemove = Object.keys(serverMap).filter(k => isSuperColliderMcpEntry(k, serverMap[k]));
    if (keysToRemove.length === 0) return;

    for (const k of keysToRemove) {
      delete serverMap[k];
    }

    writeFileSync(fullPath, JSON.stringify(parsed, null, 2) + "\n", "utf-8");
    report.updatedConfigs.push(target.relPath.replace(/\\/g, "/"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.warnings.push(`Could not update ${target.relPath.replace(/\\/g, "/")}: ${msg}`);
  }
}

function removeBundledSkillIfPresent(cwd: string, report: UninstallReport): void {
  const skillPath = join(cwd, "SKILL.md");
  if (!existsSync(skillPath)) return;

  try {
    if (lstatSync(skillPath).isSymbolicLink()) {
      report.warnings.push("Skipped symbolic link: SKILL.md");
      return;
    }

    const content = readFileSync(skillPath, "utf-8");
    if (
      content.includes("name: supercollider-headless-mcp") ||
      content.includes("# SuperCollider Headless MCP")
    ) {
      rmSync(skillPath, { force: true });
      report.removedSkillFile = "SKILL.md";
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.warnings.push(`Could not inspect/remove SKILL.md: ${msg}`);
  }
}

export function uninstallManagedData(options: UninstallOptions = {}): UninstallReport {
  const home = options.homeDir ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const managedDir = join(home, ".supercollider-mcp");

  const report: UninstallReport = {
    managedDir,
    removedManagedDir: false,
    updatedConfigs: [],
    removedSkillFile: null,
    warnings: []
  };

  let managedStat: ReturnType<typeof lstatSync> | null = null;
  try {
    managedStat = lstatSync(managedDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (managedStat) {
    rmSync(managedDir, { recursive: true, force: true });
    report.removedManagedDir = true;
  }

  if (options.removeLocalConfig) {
    for (const target of LOCAL_MCP_CONFIG_TARGETS) {
      removeFromLocalMcpConfig(cwd, target, report);
    }
    removeBundledSkillIfPresent(cwd, report);
  }

  return report;
}

export function formatUninstallReport(
  report: UninstallReport,
  options: { removeLocalConfig?: boolean } = {}
): string {
  const lines: string[] = [];

  if (report.removedManagedDir) {
    lines.push(`Removed managed SuperCollider runtime, synthdefs, and extensions: ${report.managedDir}`);
  } else {
    lines.push(`No managed data found at ${report.managedDir} (already clean).`);
  }

  if (report.updatedConfigs.length > 0) {
    lines.push(`Removed MCP server entry from: ${report.updatedConfigs.join(", ")}`);
  }
  if (report.removedSkillFile) {
    lines.push(`Removed project skill guide: ${report.removedSkillFile}`);
  }
  for (const warning of report.warnings) {
    lines.push(`Warning: ${warning}`);
  }

  lines.push("");
  lines.push("Next steps (if registered in an MCP client):");
  lines.push("  - Claude Code: claude mcp remove supercollider");
  if (!options.removeLocalConfig) {
    lines.push(
      "  - VS Code / Cursor / Cline / Windsurf: re-run with --remove-local-config to clean project configs, or remove \"supercollider\" from your MCP JSON settings"
    );
  } else {
    lines.push("  - Global client configs (Claude Desktop / Windsurf / global settings): remove \"supercollider\" if configured globally");
  }
  lines.push("  - Global npm install (only if installed with -g): npm uninstall -g supercollider-headless-mcp");

  return lines.join("\n");
}

export function printCliHelp(): string {
  return [
    "supercollider-headless-mcp",
    "",
    "Usage:",
    "  supercollider-headless-mcp                       Start MCP server over stdio (default)",
    "  supercollider-headless-mcp --uninstall           Remove ~/.supercollider-mcp (runtime, synthdefs, extensions)",
    "  supercollider-headless-mcp --uninstall --remove-local-config",
    "                                                   Also remove supercollider entries from local .vscode/.cursor/.cline MCP configs & SKILL.md",
    "  supercollider-headless-mcp --help                Show this help message"
  ].join("\n");
}

export function handleCliFlags(argv: string[]): { handled: boolean; exitCode: number } {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(printCliHelp());
    return { handled: true, exitCode: 0 };
  }

  if (argv.includes("--uninstall") || argv.includes("--clean")) {
    const removeLocalConfig = argv.includes("--remove-local-config");
    const report = uninstallManagedData({ removeLocalConfig });
    console.log(formatUninstallReport(report, { removeLocalConfig }));
    return { handled: true, exitCode: 0 };
  }

  return { handled: false, exitCode: 0 };
}
