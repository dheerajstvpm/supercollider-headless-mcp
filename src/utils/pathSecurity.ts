import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

const MAX_SYMLINK_DEPTH = 32;

function isUncOrDevicePath(targetPath: string): boolean {
  return /^[\\/]{2}/.test(targetPath);
}

function getUncShareRoot(targetPath: string): string | null {
  const normalized = targetPath.replace(/\//g, "\\");
  const match = normalized.match(/^\\\\([^\\]+)\\([^\\]+)/);
  if (!match) return null;
  const server = match[1]!;
  if (server === "?" || server === ".") return null;
  return `\\\\${server.toLowerCase()}\\${match[2]!.toLowerCase()}`;
}

function assertNoUnsafeUncAccess(workspaceRoot: string, candidatePath: string, originalInput: string): void {
  if (!isUncOrDevicePath(candidatePath)) return;
  const wsShare = getUncShareRoot(workspaceRoot);
  const candShare = getUncShareRoot(candidatePath);
  if (!wsShare || !candShare || wsShare !== candShare) {
    throw new Error(
      `Access denied: UNC or device-namespace path '${originalInput}' is outside the workspace root (${workspaceRoot}).`
    );
  }
}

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
  "startup.scd",
  "startup.sc"
]);

const RESERVED_WINDOWS_DEVICE_NAME_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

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

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Reject symbolic links explicitly as defense-in-depth before filesystem reads/writes.
 */
export function assertNotSymlink(targetPath: string): void {
  const st = lstatIfExists(targetPath);
  if (st?.isSymbolicLink()) {
    throw new Error(`Access denied: refusing to operate on symbolic link '${targetPath}'.`);
  }
}

/**
 * Resolve the canonical path for a candidate path even if its leaf/parent directories
 * do not exist yet, using lstatSync so dangling symlinks cannot bypass containment.
 */
function canonicalizeWithMissingTail(targetPath: string, workspaceRoot: string, depth: number = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Access denied: too many levels of symbolic links while resolving '${targetPath}'.`);
  }

  assertNoUnsafeUncAccess(workspaceRoot, targetPath, targetPath);
  const resolved = resolve(targetPath);
  assertNoUnsafeUncAccess(workspaceRoot, resolved, targetPath);
  let probe = resolved;
  let probeStat = lstatIfExists(probe);

  while (!probeStat) {
    const parent = dirname(probe);
    if (parent === probe) {
      return resolved;
    }
    probe = parent;
    probeStat = lstatIfExists(probe);
  }

  if (probeStat.isSymbolicLink()) {
    const linkTarget = readlinkSync(probe);
    assertNoUnsafeUncAccess(workspaceRoot, linkTarget, targetPath);
    const nextTarget = resolve(dirname(probe), linkTarget);
    assertNoUnsafeUncAccess(workspaceRoot, nextTarget, targetPath);
    try {
      const realTarget = realpathSync(probe);
      const tail = relative(probe, resolved);
      return tail ? join(realTarget, tail) : realTarget;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      const canonicalTarget = canonicalizeWithMissingTail(nextTarget, workspaceRoot, depth + 1);
      const tail = relative(probe, resolved);
      return tail ? join(canonicalTarget, tail) : canonicalTarget;
    }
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
  const baseName = basename(candidate);
  const base = baseName.toLowerCase();
  if (BLOCKED_BASENAMES.has(base) || RESERVED_WINDOWS_DEVICE_NAME_REGEX.test(baseName)) {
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
  /** Allowed file extensions (e.g. [".wav", ".aiff", ".flac"]); appends ensureExtension if missing or rejects mismatched extension. */
  allowedExtensions?: string[];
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
  assertNoUnsafeUncAccess(workspaceRoot, target, inputPath);
  const targetWithoutDrive = target.replace(/^[A-Za-z]:/, "");
  if (targetWithoutDrive.includes(":")) {
    throw new Error(`Access denied: file path '${inputPath}' contains disallowed ':' character.`);
  }
  if (options.allowedExtensions && options.allowedExtensions.length > 0) {
    const ext = extname(target).toLowerCase();
    const allowed = options.allowedExtensions.map(e => e.toLowerCase());
    if (!ext) {
      target += options.ensureExtension ?? allowed[0]!;
    } else if (!allowed.includes(ext)) {
      throw new Error(`Invalid file extension '${ext}'. Allowed extensions: ${allowed.join(", ")}.`);
    }
  } else if (options.ensureExtension && !target.toLowerCase().endsWith(options.ensureExtension.toLowerCase())) {
    target += options.ensureExtension;
  }

  assertNoUnsafeUncAccess(workspaceRoot, target, inputPath);

  const rawResolved =
    isAbsolute(target) || /^[A-Za-z]:/.test(target)
      ? resolve(target)
      : resolve(workspaceRoot, target);

  assertNoUnsafeUncAccess(workspaceRoot, rawResolved, inputPath);

  const canonical = canonicalizeWithMissingTail(rawResolved, workspaceRoot);

  if (!isWithinRoot(workspaceRoot, canonical)) {
    throw new Error(
      `Access denied: path '${inputPath}' resolves outside the workspace root (${workspaceRoot}).`
    );
  }

  const relPath = relative(workspaceRoot, canonical);
  if (!options.allowRoot && relPath === "") {
    throw new Error("Access denied: file path cannot point to the workspace root directory itself.");
  }

  if (relPath.includes(":")) {
    throw new Error(`Access denied: path '${inputPath}' contains disallowed ':' character.`);
  }

  if (hasBlockedSegmentOrTarget(canonical, relPath)) {
    throw new Error(`Access denied: path '${inputPath}' targets a restricted directory or file.`);
  }

  return {
    workspaceRoot,
    fullPath: canonical,
    relativePath: relPath
  };
}

export interface WorkspaceFileEntry {
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  extension: string;
}

const DEFAULT_AUDIO_EXTENSIONS = new Set([".wav", ".aiff", ".aif", ".flac", ".ogg"]);

/**
 * Safely list files with matching extensions inside a workspace directory,
 * skipping symlinks and restricted directories (.git, dotfiles, etc.).
 */
export function listWorkspaceFiles(
  dirPath: string = ".",
  extensions: Set<string> = DEFAULT_AUDIO_EXTENSIONS,
  maxFiles: number = 500
): WorkspaceFileEntry[] {
  const { workspaceRoot, fullPath } = resolveSafeWorkspacePath(dirPath || ".", { allowRoot: true });
  const results: WorkspaceFileEntry[] = [];

  function walk(currentDir: string, depth: number): void {
    if (depth > 12 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;

      const childPath = join(currentDir, entry.name);
      const rel = relative(workspaceRoot, childPath);
      if (hasBlockedSegmentOrTarget(childPath, rel)) continue;

      if (entry.isDirectory()) {
        walk(childPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (extensions.has(ext)) {
          try {
            const st = lstatSync(childPath);
            if (!st.isSymbolicLink()) {
              results.push({
                relativePath: rel.replace(/\\/g, "/"),
                absolutePath: childPath,
                sizeBytes: st.size,
                extension: ext
              });
            }
          } catch {
            // ignore unreadable file
          }
        }
      }
    }
  }

  walk(fullPath, 0);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}
