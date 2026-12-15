import { dirname, join } from "node:path";

/**
 * Runtime integrity guards for SuperCollider MCP provisioning and CLI options.
 *
 * NOTE: sclang code-content sandboxing is intentionally NOT performed here.
 * SuperCollider provides no language-level sandbox, so evaluated sclang code
 * runs with the host user's permissions by design (see SECURITY.md).
 */

const UNSAFE_AUDIO_DEVICE_CHARS = /[\x00-\x1f\x7f"'\\`$%;&|><!*?{}~^]/;
const TAG_OR_NAME_REGEX = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

const SAFE_CHILD_ENV_KEYS = [
  "PATH", "Path",
  "HOME", "USER", "LOGNAME",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ",
  "TMPDIR", "TMP", "TEMP",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS",
  "PULSE_SERVER", "PULSE_COOKIE", "PIPEWIRE_RUNTIME_DIR",
  "JACK_DEFAULT_SERVER", "JACK_NO_AUDIO_RESERVATION", "ALSA_CONFIG_PATH",
  "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH",
  "QT_QPA_PLATFORM",
  "SC_PLUGIN_PATH", "SC_JACK_DEFAULT_INPUTS", "SC_JACK_DEFAULT_OUTPUTS",
  "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT",
  "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "CommonProgramFiles", "CommonProgramFiles(x86)"
] as const;

/** Build a minimal, secret-free environment for sclang/scsynth child processes. */
export function buildSafeChildEnv(synthDefDir?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (synthDefDir) {
    const mcpBaseDir = dirname(synthDefDir);
    env["SC_SYNTHDEF_DIR"] = synthDefDir;
    env["XDG_CONFIG_HOME"] = join(mcpBaseDir, "config");
    env["XDG_DATA_HOME"] = join(mcpBaseDir, "data");
  }
  return env;
}

/**
 * Validate an audio device name or index passed to ServerOptions (-H) before
 * interpolating it into sclang startup/reboot code (ServerOptions.asOptionsString
 * wraps device names with String.quote and passes them to unixCmd).
 */
export function assertSafeAudioDeviceName(value: string, fieldName: string = "device"): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${fieldName}: audio device name cannot be empty.`);
  }
  if (value.length > 256) {
    throw new Error(`Invalid ${fieldName}: audio device name exceeds 256 characters.`);
  }
  if (UNSAFE_AUDIO_DEVICE_CHARS.test(value)) {
    throw new Error(
      `Security policy blocked ${fieldName}: audio device name contains disallowed quote, escape, or shell metacharacters.`
    );
  }
  return value;
}

export function isUnverifiedDownloadAuthorized(): boolean {
  const val = process.env["SUPERCOLLIDER_REQUIRE_CHECKSUM"]?.trim().toLowerCase();
  return val === "0" || val === "false";
}

export function resolvePinnedExpectedSha256(
  options: { expectedSha256?: string; expectedShaEnvVar?: string },
  contextLabel: string
): string | undefined {
  const envVarName = options.expectedShaEnvVar ?? "SUPERCOLLIDER_EXPECTED_SHA256";
  const envSha = envVarName ? process.env[envVarName]?.trim().toLowerCase() : undefined;
  const argSha = options.expectedSha256?.trim().toLowerCase();

  if (envSha && !/^[a-f0-9]{64}$/.test(envSha)) {
    throw new Error(`Invalid ${envVarName} checksum: must be 64 hexadecimal characters.`);
  }
  if (argSha && !/^[a-f0-9]{64}$/.test(argSha)) {
    throw new Error("Invalid expected SHA-256 checksum: must be 64 hexadecimal characters.");
  }
  if (envSha && argSha && envSha !== argSha) {
    throw new Error(
      `Security policy blocked ${contextLabel}: expectedSha256 argument conflicts with host-pinned ${envVarName}.`
    );
  }
  return envSha || argSha || undefined;
}

export function resolvePinnedReleaseTag(
  releaseTag: string | undefined,
  envVarName: string = "SUPERCOLLIDER_RELEASE_TAG",
  contextLabel: string = "provision_runtime"
): string | undefined {
  const envTag = envVarName ? process.env[envVarName]?.trim() : undefined;
  const argTag = releaseTag?.trim();

  if (envTag && !TAG_OR_NAME_REGEX.test(envTag)) {
    throw new Error(`Invalid ${envVarName} release tag '${envTag}'.`);
  }
  if (argTag && !TAG_OR_NAME_REGEX.test(argTag)) {
    throw new Error(`Invalid release tag '${argTag}'.`);
  }
  if (envTag && argTag && envTag !== argTag) {
    throw new Error(
      `Security policy blocked ${contextLabel}: releaseTag argument '${argTag}' conflicts with host-pinned ${envVarName}.`
    );
  }
  return envTag || argTag || undefined;
}

export function assertChecksumDownloadPolicy(
  options: { requireChecksum?: boolean; expectedSha256?: string; expectedShaEnvVar?: string },
  contextLabel: string
): void {
  const configuredSha = resolvePinnedExpectedSha256(options, contextLabel);
  if (configuredSha) {
    return;
  }
  const requireChecksum = options.requireChecksum ?? true;
  if (!requireChecksum && !isUnverifiedDownloadAuthorized()) {
    throw new Error(
      `Security policy blocked ${contextLabel}: 'requireChecksum: false' requires host environment authorization (set SUPERCOLLIDER_REQUIRE_CHECKSUM=false in your MCP server env, or provide expectedSha256).`
    );
  }
}
