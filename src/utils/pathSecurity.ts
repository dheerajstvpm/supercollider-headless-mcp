import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const BLOCKED_CANONICAL_SEGMENTS = new Set([
  ".supercollider-mcp",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube"
]);

const BLOCKED_RELATIVE_SEGMENTS = new Set([
  ".git"
]);

const BLOCKED_BASENAMES = new Set([
  "startup.scd"
]);

/**
 * Determine the active workspace root directory.
 * Defaults to process.cwd(), overridable via SUPERCOLLIDER_MCP_WORKSPACE.
 */
export function getWorkspaceRoot(): string {
  const configured = process.env["SUPERCOLLIDER_MCP_WORKSPACE"]?.trim();
  const base = configured ? resolve(configured) : process.cwd();
  try {
    return realpathSync(base);
  } catch {
    return resolve(base);
  }
}

/**
 * Resolve the canonical path for a candidate path even if its leaf/parent directories
 * do not exist yet, by calling realpathSync on the nearest existing ancestor.
 */
function canonicalizeWithMissingTail(targetPath: string): string {
  const resolved = resolve(targetPath);
  let probe = resolved;

  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) {
      return resolved;
    }
    probe = parent;
  }

  const realAncestor = realpathSync(probe);
  const tail = relative(probe, resolved);
  return tail ? join(realAncestor, tail) : realAncestor;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]/)[0];
  return firstSegment !== "..";
}

function hasBlockedSegmentOrTarget(candidate: string, relativePath: string): boolean {
  const base = basename(candidate).toLowerCase();
  if (BLOCKED_BASENAMES.has(base)) {
    return true;
  }

  const normalized = candidate.replace(/\\/g, "/").toLowerCase();
  if (
    normalized.includes("/.config/supercollider") ||
    normalized.includes("/library/application support/supercollider") ||
    normalized.includes("/appdata/local/supercollider")
  ) {
    return true;
  }

  const canonicalSegments = normalized.split("/").filter(Boolean);
  if (canonicalSegments.some(seg => BLOCKED_CANONICAL_SEGMENTS.has(seg))) {
    return true;
  }

  const relSegments = relativePath.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  return relSegments.some(seg => BLOCKED_RELATIVE_SEGMENTS.has(seg));
}

export interface ResolveSafePathOptions {
  /** Required file extension (e.g. ".scd" or ".wav"), appended if missing. */
  ensureExtension?: string;
  /** Allow resolving to the workspace root directory itself (e.g. for directory arguments). */
  allowRoot?: boolean;
}

/**
 * Resolve a user-supplied relative or absolute path and verify it stays strictly
 * inside the workspace root (following symlinks safely) and does not target
 * sensitive SuperCollider startup or dotfile directories.
 */
export function resolveSafeWorkspacePath(
  inputPath: string,
  options: ResolveSafePathOptions = {}
): { workspaceRoot: string; fullPath: string; relativePath: string } {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error("File path cannot be empty.");
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("File path contains invalid control characters.");
  }

  const workspaceRoot = getWorkspaceRoot();

  let target = trimmed;
  if (options.ensureExtension && !target.toLowerCase().endsWith(options.ensureExtension.toLowerCase())) {
    target += options.ensureExtension;
  }

  const rawResolved =
    isAbsolute(target) || /^[A-Za-z]:/.test(target)
      ? resolve(target)
      : resolve(workspaceRoot, target);

  const canonical = canonicalizeWithMissingTail(rawResolved);

  if (!isWithinRoot(workspaceRoot, canonical)) {
    throw new Error(
      `Access denied: path '${inputPath}' resolves outside the workspace root (${workspaceRoot}).`
    );
  }

  if (!options.allowRoot && canonical === workspaceRoot) {
    throw new Error("Access denied: file path cannot point to the workspace root directory itself.");
  }

  const relPath = relative(workspaceRoot, canonical);

  if (hasBlockedSegmentOrTarget(canonical, relPath)) {
    throw new Error(`Access denied: path '${inputPath}' targets a restricted directory or file.`);
  }

  return {
    workspaceRoot,
    fullPath: canonical,
    relativePath: relPath
  };
}
