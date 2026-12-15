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
 * Promote `## [Unreleased]` notes into `## [<version>] - <date>` in CHANGELOG.md.
 * Returns `{ updated: boolean, content: string, reason?: string }`.
 */
export function promoteChangelog(content, { version, date, repoUrl }) {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  const versionHeadingRegex = new RegExp(
    `^##\\s+(?:\\[v?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]|v?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?:\\s|$)`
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
  if (!unreleasedBody) {
    return { updated: false, content: normalized, reason: "## [Unreleased] is empty" };
  }

  const updatedLines = [
    ...lines.slice(0, unreleasedIdx + 1),
    "",
    `## [${version}] - ${date}`,
    "",
    unreleasedBody,
    ...(endIdx < lines.length ? ["", ...lines.slice(endIdx)] : [""])
  ];

  let updatedText = updatedLines.join("\n");

  if (repoUrl) {
    const unreleasedRefRegex = /^\[Unreleased\]:\s*(https?:\/\/\S+?)\/compare\/([^\s.]+)\.\.\.HEAD\s*$/m;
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

  return { updated: true, content: updatedText };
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
  const result = promoteChangelog(current, { version, date, repoUrl });

  if (result.updated) {
    writeFileSync("CHANGELOG.md", result.content, "utf8");
    console.log(`Updated CHANGELOG.md for v${version}`);
  } else {
    console.log(`Skipped CHANGELOG.md update: ${result.reason}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
