/**
 * Runtime integrity guards for SuperCollider MCP provisioning and CLI options.
 *
 * NOTE: sclang code-content sandboxing is intentionally NOT performed here.
 * SuperCollider provides no language-level sandbox, so evaluated sclang code
 * runs with the host user's permissions by design (see SECURITY.md).
 */

const UNSAFE_AUDIO_DEVICE_CHARS = /[\x00-\x1f\x7f"'\\`$%;&|><!*?{}~^]/;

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
