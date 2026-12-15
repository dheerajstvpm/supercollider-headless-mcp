import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Derive a GitHub HTTPS repo URL from package.json repository metadata.
 */
export function resolveRepoWebUrl(repository) {
  const raw = typeof repository === "string" ? repository : repository?.url;
  if (!raw) return null;
  return raw
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

/**
 * Wrap bare `@identifier` tokens outside Markdown inline code spans in backticks
 * so GitHub Release notes do not treat code directives like `@include` as @mentions.
 */
export function escapeReleaseMentions(text) {
  return text
    .split(/(`[^`]*`)/g)
    .map((segment, index) =>
      index % 2 === 1
        ? segment
        : segment.replace(/(^|[\s([{"'])@([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/g, "$1`@$2`")
    )
    .join("");
}

/**
 * Group commit subject lines into Keep a Changelog markdown sections.
 */
export function formatCommitsAsChangelog(subjects) {
  const buckets = {
    Added: [],
    Changed: [],
    Deprecated: [],
    Removed: [],
    Fixed: [],
    Security: []
  };

  for (const raw of subjects) {
    const subject = raw.trim();
    if (!subject || /^v?\d+\.\d+\.\d+(?:[-+].*)?$/.test(subject)) {
      continue;
    }

    const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/i);
    if (!match) {
      buckets.Changed.push(escapeReleaseMentions(subject));
      continue;
    }

    const type = match[1].toLowerCase();
    const scope = match[2]?.toLowerCase() ?? "";
    const message = match[3].trim();
    const capitalized = message.charAt(0).toUpperCase() + message.slice(1);
    const formatted = escapeReleaseMentions(capitalized);

    if (type === "security" || scope === "security") {
      buckets.Security.push(formatted);
    } else if (type === "feat") {
      buckets.Added.push(formatted);
    } else if (type === "fix") {
      buckets.Fixed.push(formatted);
    } else if (type === "deprecate" || type === "deprecated") {
      buckets.Deprecated.push(formatted);
    } else if (type === "remove" || type === "removed") {
      buckets.Removed.push(formatted);
    } else {
      buckets.Changed.push(formatted);
    }
  }

  const sections = [];
  for (const heading of ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"]) {
    if (buckets[heading].length > 0) {
      sections.push(`### ${heading}\n${buckets[heading].map((item) => `- ${item}`).join("\n")}`);
    }
  }

  if (sections.length === 0) {
    return "### Changed\n- Maintenance release.";
  }

  return sections.join("\n\n");
}

function getCommitsSinceLastTag() {
  try {
    const lastTag = execFileSync("git", ["describe", "--tags", "--abbrev=0", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const range = lastTag ? `${lastTag}..HEAD` : "HEAD";
    const output = execFileSync("git", ["log", range, "--no-merges", "--format=%s"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return output.split(/\r?\n/).filter(Boolean);
  } catch {
    try {
      const output = execFileSync("git", ["log", "--no-merges", "--format=%s"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      return output.split(/\r?\n/).filter(Boolean);
    } catch {
      return [];
    }
  }
}

/**
 * Promote `## [Unreleased]` notes (or fallback commits) into `## [<version>] - <date>` in CHANGELOG.md.
 * Returns `{ updated: boolean, content: string, reason?: string }`.
 */
export function promoteChangelog(content, { version, date, repoUrl, fallbackSubjects = [] }) {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const versionHeadingRegex = new RegExp(
    `^##\\s+(?:\\[v?${escapedVersion}\\]|v?${escapedVersion})(?:\\s|$)`
  );
  if (lines.some((line) => versionHeadingRegex.test(line))) {
    return { updated: false, content: normalized, reason: `Version ${version} already exists` };
  }

  const unreleasedIdx = lines.findIndex((line) => /^##\s+\[?Unreleased\]?(?:\s|$)/i.test(line));
  if (unreleasedIdx === -1) {
    return { updated: false, content: normalized, reason: "No ## [Unreleased] section found" };
  }

  let endIdx = lines.length;
  let nextVersion = null;
  for (let i = unreleasedIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const headingMatch = line.match(/^##\s+(?:\[v?([^\]]+)\]|v?([^\s]+))(?:\s|$)/);
    if (headingMatch) {
      endIdx = i;
      nextVersion = (headingMatch[1] ?? headingMatch[2] ?? "").trim();
      break;
    }
    if (/^\[[^\]]+\]:\s*https?:\/\//.test(line)) {
      endIdx = i;
      break;
    }
  }

  const unreleasedBody = lines.slice(unreleasedIdx + 1, endIdx).join("\n").trim();
  const releaseBody = unreleasedBody
    ? escapeReleaseMentions(unreleasedBody)
    : formatCommitsAsChangelog(fallbackSubjects);

  const updatedLines = [
    ...lines.slice(0, unreleasedIdx + 1),
    "",
    `## [${version}] - ${date}`,
    "",
    releaseBody,
    ...(endIdx < lines.length ? ["", ...lines.slice(endIdx)] : [""])
  ];

  let updatedText = updatedLines.join("\n");

  if (repoUrl) {
    const unreleasedRefRegex = /^\[Unreleased\]:\s*(https?:\/\/\S+?)\/compare\/(\S+?)\.\.\.HEAD\s*$/m;
    const refMatch = updatedText.match(unreleasedRefRegex);
    if (refMatch) {
      const baseRepo = refMatch[1];
      const prevTag = refMatch[2];
      const replacement = [
        `[Unreleased]: ${baseRepo}/compare/v${version}...HEAD`,
        `[${version}]: ${baseRepo}/compare/${prevTag}...v${version}`
      ].join("\n");
      updatedText = updatedText.replace(unreleasedRefRegex, replacement);
    } else if (nextVersion) {
      updatedText = `${updatedText.trimEnd()}\n\n[Unreleased]: ${repoUrl}/compare/v${version}...HEAD\n[${version}]: ${repoUrl}/compare/v${nextVersion}...v${version}\n`;
    }
  }

  if (!updatedText.endsWith("\n")) {
    updatedText += "\n";
  }

  return {
    updated: true,
    content: updatedText,
    source: unreleasedBody ? "unreleased" : "git-log"
  };
}

function main() {
  if (!existsSync("CHANGELOG.md") || !existsSync("package.json")) {
    return;
  }

  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const version = process.env.npm_package_version || pkg.version;
  if (!version) {
    throw new Error("Unable to determine package version");
  }

  const date = new Date().toISOString().slice(0, 10);
  const repoUrl = resolveRepoWebUrl(pkg.repository);
  const current = readFileSync("CHANGELOG.md", "utf8");
  const fallbackSubjects = getCommitsSinceLastTag();
  const result = promoteChangelog(current, { version, date, repoUrl, fallbackSubjects });

  if (result.updated) {
    writeFileSync("CHANGELOG.md", result.content, "utf8");
    console.log(`Updated CHANGELOG.md for v${version} (${result.source})`);
  } else {
    console.log(`Skipped CHANGELOG.md update: ${result.reason}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
