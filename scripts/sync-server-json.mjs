import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Synchronize top-level and npm package versions inside `server.json` with `package.json`.
 */
export function syncServerJsonVersion(rawContent, version, packageName) {
  const manifest = JSON.parse(rawContent);
  manifest.version = version;
  if (Array.isArray(manifest.packages)) {
    for (const pkg of manifest.packages) {
      if (pkg && typeof pkg === "object" && (!packageName || pkg.identifier === packageName)) {
        pkg.version = version;
      }
    }
  }
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function main() {
  if (!existsSync("server.json") || !existsSync("package.json")) {
    return;
  }

  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const version = process.env.npm_package_version || pkg.version;
  if (!version) {
    throw new Error("Unable to determine package version");
  }

  const current = readFileSync("server.json", "utf8");
  const updated = syncServerJsonVersion(current, version, pkg.name);
  if (updated !== current) {
    writeFileSync("server.json", updated, "utf8");
    console.log(`Updated server.json to v${version}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
