import { spawn, ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, chmodSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeInfo, provisionRuntime } from "../runtime/provisioner.js";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";
import {
  assertSafeAudioDeviceName,
  assertSafeSclangCode,
  getAllowedScoreCommands,
  isUnsafeSclangAllowed,
  SecurityCapabilityFlags
} from "../utils/sclangSecurity.js";

const MAX_STDOUT_BUFFER_CHARS = 1024 * 1024;
const MAX_EVAL_OUTPUT_LINES = 5000;
const MAX_LOG_ENTRIES = 500;
export const MAX_REALTIME_RENDER_SECONDS = 300;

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
export function buildSafeChildEnv(synthDefDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  const mcpBaseDir = dirname(synthDefDir);
  env["SC_SYNTHDEF_DIR"] = synthDefDir;
  env["XDG_CONFIG_HOME"] = join(mcpBaseDir, "config");
  env["XDG_DATA_HOME"] = join(mcpBaseDir, "data");
  return env;
}

export interface SessionOptions {
  sclangPath: string;
  scsynthPath: string;
  supernovaPath?: string;
  scDir: string;
  sampleRate?: number;
  blockSize?: number;
  device?: string;
  outDevice?: string;
  inDevice?: string;
  numOutputBusChannels?: number;
  numInputBusChannels?: number;
  memSize?: number;
  numWireBufs?: number;
  numBuffers?: number;
  maxNodes?: number;
  useSupernova?: boolean;
  enableLimiter?: boolean;
  limiterThreshold?: number;
  headless?: boolean;
  startupTimeoutMs?: number;
}

export interface SynthInfo {
  defName: string;
  nodeId: number;
  controls: Record<string, number>;
}

export interface ServerStatus {
  booted: boolean;
  engine: string;
  sampleRate: number;
  blockSize: number;
  numSynths: number;
  cpuPercent: number;
  peakCpuPercent: number;
  avgCpuPercent: number;
  loadedSynthDefs: string[];
  audioDevice: string;
  outDevice: string;
  inDevice: string;
  outputBusChannels: number;
  inputBusChannels: number;
  memSize: number;
  numWireBufs: number;
  numBuffers: number;
  limiterEnabled: boolean;
  limiterThreshold: number;
}

export interface AudioDeviceInventory {
  outDevices: string[];
  inDevices: string[];
  currentDevice: string;
  currentOutDevice: string;
  currentInDevice: string;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  source: "stdout" | "stderr" | "internal";
  message: string;
}

export interface EvaluationResult {
  output: string;
  error: string | null;
  returnValue: unknown;
  marker: string;
}

export type AudioHeaderFormat = "wav" | "aiff" | "caf" | "flac";
export type AudioSampleFormat = "int16" | "int24" | "float";
export type RenderMode = "auto" | "nrt" | "realtime";

export interface RenderAudioOptions {
  code: string;
  outputPath: string;
  duration?: number;
  sampleRate?: number;
  headerFormat?: AudioHeaderFormat;
  sampleFormat?: AudioSampleFormat;
  channels?: number;
  renderMode?: RenderMode;
  securityContext?: string;
  securityOverrides?: SecurityCapabilityFlags;
}

export interface RenderAudioResult {
  outputPath: string;
  fileSizeBytes: number;
  duration: number;
  sampleRate: number;
  headerFormat: AudioHeaderFormat;
  sampleFormat: AudioSampleFormat;
  channels: number;
  usedMode: "nrt" | "realtime";
  sclangOutput: string;
  sclangError: string | null;
}

/** Escape a string for safe interpolation inside sclang double quotes and strip IPC control bytes. */
export function escapeSclangString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\v/g, "\\v")
    .replace(/\f/g, "\\f")
    .replace(/[\x00-\x08\x0e-\x1f\x7f]/g, "");
}

/** Normalize a filesystem path to forward slashes and escape for sclang strings. */
export function toSclangPath(filePath: string): string {
  return escapeSclangString(filePath.replace(/\\/g, "/"));
}

/**
 * Build a self-contained sclang evaluation block without exposing a global
 * `~mcpEval` or `~mcpToJson` function in the user environment.
 */
export function buildEvalWrapper(code: string, marker: string): string {
  const escapedCode = escapeSclangString(code);
  const safeMarker = escapeSclangString(marker);
  return `fork({
  var toJson, fn, result = nil, error = nil;
  toJson = { |val|
    var esc = { |str|
      var out = str.asString;
      out = out.replace("\\\\", "\\\\\\\\");
      out = out.replace("\\"", "\\\\\\"");
      out = out.replace("\\r", "\\\\r");
      out = out.replace("\\n", "\\\\n");
      out = out.replace("\\t", "\\\\t");
      out
    };
    case
      { val.isNil } { "null" }
      { val == true } { "true" }
      { val == false } { "false" }
      { val.isKindOf(SimpleNumber) } {
        if (val.isNaN or: { val == inf } or: { val == -inf }) {
          "\\"" ++ val.asString ++ "\\""
        } {
          val.asString
        }
      }
      { val.isKindOf(String) or: { val.isKindOf(Symbol) } } {
        "\\"" ++ esc.value(val) ++ "\\""
      }
      { val.isKindOf(Dictionary) } {
        var pairs = Array.new;
        val.keysValuesDo { |k, v|
          pairs = pairs.add("\\"" ++ esc.value(k) ++ "\\":" ++ toJson.value(v));
        };
        "{" ++ pairs.join(",") ++ "}"
      }
      { val.isKindOf(SequenceableCollection) } {
        "[" ++ val.asArray.collect({ |item| toJson.value(item) }).join(",") ++ "]"
      }
      { true } {
        "\\"" ++ esc.value(val.asString) ++ "\\""
      };
  };
  ~mcpEvalCount = ~mcpEvalCount + 1;
  ("MCP_START_${safeMarker}").postln;
  fn = "${escapedCode}".compile;
  if (fn.isNil) {
    error = "Syntax error in SuperCollider code";
  } {
    try {
      if (s.serverRunning) { s.sync; };
      result = fn.value;
      if (s.serverRunning) { s.sync; };
    } { |e|
      error = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
    };
  };
  ("MCP_RESULT_${safeMarker}:" ++ toJson.value(result)).postln;
  if (error.notNil) {
    ("MCP_ERROR_${safeMarker}:" ++ error.asString.replace("\\n", " ")).postln;
  };
  ("MCP_END_${safeMarker}").postln;
}, TempoClock.default);\n\x0c`;
}

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.min(Math.max(Math.trunc(val), min), max);
}

export function buildStartupCode(options: SessionOptions): string {
  const numOutCh = clampInt(options.numOutputBusChannels, 2, 1, 128);
  const numInCh = clampInt(options.numInputBusChannels, 2, 0, 128);
  const memSize = clampInt(options.memSize, 65536, 8192, 2097152);
  const numWireBufs = clampInt(options.numWireBufs, 512, 64, 4096);
  const numBuffers = clampInt(options.numBuffers, 2048, 1024, 65536);
  const maxNodes = clampInt(options.maxNodes, 2048, 1024, 65536);
  const enableLimiter = options.enableLimiter !== false;
  const limiterThreshold =
    options.limiterThreshold !== undefined && Number.isFinite(options.limiterThreshold) && options.limiterThreshold > 0 && options.limiterThreshold <= 1
      ? options.limiterThreshold
      : 0.95;

  const sampleRateLine =
    options.sampleRate !== undefined && Number.isFinite(options.sampleRate) && options.sampleRate > 0
      ? `s.options.sampleRate = ${Math.trunc(options.sampleRate)};`
      : "";
  const blockSizeLine =
    options.blockSize !== undefined && Number.isFinite(options.blockSize) && options.blockSize > 0
      ? `s.options.blockSize = ${Math.trunc(options.blockSize)};`
      : "";
  const deviceLine = options.device
    ? `s.options.device = "${escapeSclangString(assertSafeAudioDeviceName(options.device, "device"))}";`
    : "";
  const outDeviceLine = options.outDevice
    ? `s.options.outDevice = "${escapeSclangString(assertSafeAudioDeviceName(options.outDevice, "outDevice"))}";`
    : "";
  const inDeviceLine = options.inDevice
    ? `s.options.inDevice = "${escapeSclangString(assertSafeAudioDeviceName(options.inDevice, "inDevice"))}";`
    : "";
  const engineLine = options.useSupernova
    ? `Server.supernova;\n${options.supernovaPath ? `Server.program = "${toSclangPath(options.supernovaPath)}";` : ""}`
    : `Server.scsynth;`;

  return `
// MCP SuperCollider Session - Headless Mode
${engineLine}
s = Server.default;
s.options.numOutputBusChannels = ${numOutCh};
s.options.numInputBusChannels = ${numInCh};
s.options.numControlBusChannels = 4096;
s.options.numAudioBusChannels = 1024;
s.options.memSize = ${memSize};
s.options.numWireBufs = ${numWireBufs};
s.options.numBuffers = ${numBuffers};
s.options.maxNodes = ${maxNodes};
s.options.maxSynthDefs = 1024;
s.options.verbosity = 0;
${sampleRateLine}
${blockSizeLine}
${deviceLine}
${outDeviceLine}
${inDeviceLine}

~mcpSessionId = "${randomUUID()}";
~mcpBootTime = Main.elapsedTime;
~mcpEvalCount = 0;
~mcpEngineName = ${options.useSupernova ? '"supernova"' : '"scsynth"'};
~mcpLimiterEnabled = ${enableLimiter ? "true" : "false"};
~mcpLimiterThreshold = ${limiterThreshold};
~mcpBuffers = IdentityDictionary.new;
~mcpAuthorizedBufferPaths = IdentityDictionary.new;
~mcpMidiOut = IdentityDictionary.new;

s.waitForBoot({
  "SC Server booted at sample rate: ".post; s.sampleRate.postln;
  "Audio device: ".post; s.options.device.postln;
  "Block size: ".post; s.options.blockSize.postln;

  // Multichannel lookahead safety limiter
  SynthDef(\\mcpLimiter, { |out=0, inBus=0, threshold=0.95, dur=0.01|
    var sig = In.ar(inBus, ${numOutCh});
    var limited = Limiter.ar(sig, threshold, dur);
    ReplaceOut.ar(out, limited);
  }).add;

  // Starter SynthDef Library
  SynthDef(\\warmStrings, { |out=0, freq=440, amp=0.3, gate=1, attack=0.5, decay=0.3, sustain=0.7, release=1.5, cutoff=2000, res=0.5, pan=0|
    var sig, env, filter;
    env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
    sig = Saw.ar([freq, freq * 1.005]) * 0.5;
    sig = sig + Pulse.ar([freq, freq * 1.005], 0.3) * 0.3;
    sig = sig + SinOsc.ar([freq * 2, freq * 2.01]) * 0.1;
    filter = RLPF.ar(sig, cutoff * (1 + env * 2), res);
    filter = LeakDC.ar(filter);
    Out.ar(out, Pan2.ar(filter, pan, amp * env));
  }).add;

  SynthDef(\\soloFlute, { |out=0, freq=440, amp=0.4, gate=1, attack=0.1, decay=0.2, sustain=0.8, release=0.5, vibratoRate=5, vibratoDepth=0.02, breathiness=0.1, pan=0|
    var sig, env, vibrato, breath;
    env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
    vibrato = SinOsc.kr(vibratoRate).range(1 - vibratoDepth, 1 + vibratoDepth);
    breath = PinkNoise.ar(breathiness) * env;
    sig = SinOsc.ar(freq * vibrato) * 0.7;
    sig = sig + SinOsc.ar(freq * 2 * vibrato) * 0.2;
    sig = sig + SinOsc.ar(freq * 3 * vibrato) * 0.1;
    sig = sig + breath;
    sig = LeakDC.ar(sig);
    Out.ar(out, Pan2.ar(sig, pan, amp * env));
  }).add;

  SynthDef(\\subBass, { |out=0, freq=60, amp=0.5, gate=1, attack=0.02, decay=0.3, sustain=0.6, release=1.0, drive=0.3, pan=0|
    var sig, env, filter;
    env = EnvGen.kr(Env.adsr(attack, decay, sustain, release), gate, doneAction: 2);
    sig = SinOsc.ar(freq) * 0.7;
    sig = sig + SinOsc.ar(freq * 2) * 0.2;
    sig = sig + SinOsc.ar(freq * 3) * 0.1;
    sig = (sig * (1 + drive * 2)).tanh;
    filter = RLPF.ar(sig, freq * 4, 0.5);
    filter = LeakDC.ar(filter);
    Out.ar(out, Pan2.ar(filter, pan, amp * env));
  }).add;

  SynthDef(\\pluckSynth, { |out=0, freq=440, amp=0.4, gate=1, attack=0.001, decay=1.5, coef=0.99, pan=0|
    var sig, env, burst;
    env = EnvGen.kr(Env.perc(attack, decay, 1, -4), gate, doneAction: 2);
    burst = PinkNoise.ar(1) * Decay.kr(Impulse.kr(0), 0.001);
    sig = CombL.ar(burst, 2, 1/freq, 2, coef, 1, 0);
    sig = LeakDC.ar(sig);
    Out.ar(out, Pan2.ar(sig, pan, amp * env));
  }).add;

  SynthDef(\\kick, { |out=0, freq=60, amp=1.0, gate=1, attack=0.001, decay=0.5, pitchDecay=0.1, drive=0.5, pan=0|
    var sig, env, pitchEnv, driveEnv;
    env = EnvGen.kr(Env.perc(attack, decay, 1, -4), gate, doneAction: 2);
    pitchEnv = EnvGen.kr(Env.perc(0.001, pitchDecay, 1, -4));
    driveEnv = EnvGen.kr(Env.perc(0.001, 0.1, 1, -4));
    sig = SinOsc.ar(freq * (1 + pitchEnv * 12));
    sig = sig + (WhiteNoise.ar * 0.1);
    sig = (sig * (1 + driveEnv * drive * 10)).tanh;
    sig = LeakDC.ar(sig);
    Out.ar(out, Pan2.ar(sig, pan, amp * env));
  }).add;

  SynthDef(\\snare, { |out=0, freq=200, amp=0.8, gate=1, attack=0.001, decay=0.15, tone=0.5, noiseMix=0.5, pan=0|
    var sig, env, pitchEnv, noise, toneSig;
    env = EnvGen.kr(Env.perc(attack, decay, 1, -4), gate, doneAction: 2);
    pitchEnv = EnvGen.kr(Env.perc(0.001, 0.05, 1, -4));
    toneSig = SinOsc.ar(freq * (1 + pitchEnv * 4));
    noise = WhiteNoise.ar;
    sig = (toneSig * (1 - noiseMix)) + (noise * noiseMix);
    sig = HPF.ar(sig, 100);
    sig = (sig * 3).tanh;
    sig = LeakDC.ar(sig);
    Out.ar(out, Pan2.ar(sig, pan, amp * env));
  }).add;

  SynthDef(\\hihat, { |out=0, freq=8000, amp=0.3, gate=1, attack=0.001, decay=0.05, open=0, pan=0|
    var sig, env, noise;
    env = EnvGen.kr(Env.perc(attack, decay * (1 + open * 10), 1, -4), gate, doneAction: 2);
    noise = WhiteNoise.ar;
    sig = HPF.ar(noise, freq * (1 + open * 5));
    sig = BPF.ar(sig, 8000, 0.5);
    sig = LeakDC.ar(sig);
    Out.ar(out, Pan2.ar(sig, pan, amp * env));
  }).add;

  s.sync;

  ~mcpStartLimiter = {
    if (~mcpLimiterEnabled == true) {
      ~mcpLimiter = Synth(\\mcpLimiter, [\\out, 0, \\inBus, 0, \\threshold, ~mcpLimiterThreshold], s, \\addToTail);
    };
  };
  ~mcpSetLimiter = { |enabled = true, threshold = 0.95|
    ~mcpLimiterEnabled = enabled;
    ~mcpLimiterThreshold = threshold;
    if (~mcpLimiter.notNil) {
      try { ~mcpLimiter.free; } {};
      ~mcpLimiter = nil;
    };
    if (enabled == true) {
      ~mcpLimiter = Synth(\\mcpLimiter, [\\out, 0, \\inBus, 0, \\threshold, threshold], s, \\addToTail);
    };
    (limiterEnabled: ~mcpLimiterEnabled, limiterThreshold: ~mcpLimiterThreshold);
  };
  ServerTree.add(~mcpStartLimiter, s);
  ~mcpStartLimiter.value;

  ${isUnsafeSclangAllowed() ? "" : `
  // Strip unsafe Event dispatch and buffer file-I/O event types in sandboxed mode
  [\\setProperties, \\allocWrite, \\allocRead, \\cue, \\load, \\read].do { |k|
    Event.removeEventType(k);
  };
  Event.addEventType(\\midi, { |server|
    var freqs, lag, dur, sustain, strum;
    var bndl, midiout, hasGate, midicmd;
    midiout = ~midiout.value;
    if (midiout.isKindOf(MIDIOut).not) {
      Error("Security policy blocked \\\\midi event: midiout must be a MIDIOut instance.").throw;
    };
    ~midiEventFunctions = Event.partialEvents.midiEvent[\\midiEventFunctions];
    freqs = ~freq = ~detunedFreq.value;
    ~amp = ~amp.value;
    ~midinote = (freqs.cpsmidi).round(1).asInteger;
    strum = ~strum;
    lag = ~lag;
    sustain = ~sustain = ~sustain.value;
    ~uid ?? { ~uid = midiout.uid };
    hasGate = ~hasGate ? true;
    midicmd = ~midicmd;
    if (~midiEventFunctions[midicmd].isNil) {
      Error("Security policy blocked \\\\midi event: unsupported midicmd.").throw;
    };
    bndl = ~midiEventFunctions[midicmd].valueEnvir.asCollection;
    bndl = bndl.asControlInput.flop;
    bndl.do { |msgArgs, i|
      var latency = i * strum + lag;
      if (latency == 0.0) {
        midiout.performList(midicmd, msgArgs)
      } {
        thisThread.clock.sched(latency, {
          midiout.performList(midicmd, msgArgs);
        })
      };
      if (hasGate and: { midicmd === \\noteOn }) {
        thisThread.clock.sched(sustain + latency, {
          midiout.noteOff(*msgArgs)
        });
      };
    };
  });`}

  s.sync;
  ~mcpReady = true;
  "MCP SynthDef library loaded".postln;
  "MCP_BOOT_COMPLETE".postln;
});
`;
}

interface PendingEvaluation {
  marker: string;
  started: boolean;
  outputLines: string[];
  returnValue: unknown;
  error: string | null;
  resolve: (v: EvaluationResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ManagedSessionDirs {
  synthDefDir: string;
  managedConfPath: string;
  tempFallbackDir: string | null;
}

/**
 * Prepare managed synthdef and sclang_conf.yaml paths, falling back to an
 * unpredictable, user-private temporary directory if the home config dir is unwritable.
 */
export function prepareManagedSessionDirs(
  mcpBaseDir: string = join(homedir(), ".supercollider-mcp"),
  fallbackTmpBase: string = tmpdir()
): ManagedSessionDirs {
  const synthDefDir = join(mcpBaseDir, "synthdefs");
  const managedConfPath = join(mcpBaseDir, "sclang_conf.yaml");
  const defaultConf = "includePaths: []\nexcludePaths: []\nexcludeDefaultPaths: false\n";

  try {
    if (!existsSync(synthDefDir)) {
      mkdirSync(synthDefDir, { recursive: true });
    }
    assertNotSymlink(managedConfPath);
    if (!existsSync(managedConfPath)) {
      writeFileSync(managedConfPath, defaultConf, { encoding: "utf-8", mode: 0o600 });
    }
    return { synthDefDir, managedConfPath, tempFallbackDir: null };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "EROFS" && code !== "ENOTDIR") {
      throw err;
    }
    const fallbackConfDir = mkdtempSync(join(fallbackTmpBase, "supercollider-mcp-"));
    try {
      chmodSync(fallbackConfDir, 0o700);
    } catch {
      // ignore on filesystems without POSIX mode support
    }
    const fallbackSynthDefDir = join(fallbackConfDir, "synthdefs");
    mkdirSync(fallbackSynthDefDir, { recursive: true });
    const fallbackConfPath = join(fallbackConfDir, "sclang_conf.yaml");
    writeFileSync(fallbackConfPath, defaultConf, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    return {
      synthDefDir: fallbackSynthDefDir,
      managedConfPath: fallbackConfPath,
      tempFallbackDir: fallbackConfDir
    };
  }
}

export interface BuildRenderScriptParams {
  sclangOutPath: string;
  sclangOscPath: string;
  sampleRate: number;
  headerFormat: AudioHeaderFormat;
  sampleFormat: AudioSampleFormat;
  channels: number;
  duration: number;
  renderMode: RenderMode;
  escapedCode: string;
  memSize: number;
  numWireBufs: number;
  enforceSafeScore: boolean;
  extraAllowedScoreCmds?: string[];
}

/** Build the NRT/realtime audio export script with strict OSC allowlist and completion-message validation. */
export function buildRenderScript(params: BuildRenderScriptParams): string {
  const {
    sclangOutPath,
    sclangOscPath,
    sampleRate,
    headerFormat,
    sampleFormat,
    channels,
    duration,
    renderMode,
    escapedCode,
    memSize,
    numWireBufs,
    enforceSafeScore,
    extraAllowedScoreCmds = []
  } = params;

  const extraScoreCmdEntries = extraAllowedScoreCmds
    .map(c => c.trim().replace(/^\/+/, ""))
    .filter(c => /^[A-Za-z_][A-Za-z0-9_]*$/.test(c))
    .map(c => `, \\${c}`)
    .join("");

  return `
var filePath = "${sclangOutPath}";
var oscPath = "${sclangOscPath}";
var sampleRate = ${sampleRate};
var headerFormat = "${headerFormat}";
var sampleFormat = "${sampleFormat}";
var channels = ${channels};
var dur = ${duration};
var renderMode = "${renderMode}";
var enforceSafeScore = ${enforceSafeScore ? "true" : "false"};
var allowedScoreCmds = IdentitySet[
  \\g_new, \\g_head, \\g_tail, \\g_freeAll, \\g_deepFree, \\g_dumpTree,
  \\n_free, \\n_run, \\n_set, \\n_setn, \\n_fill, \\n_map, \\n_mapn, \\n_mapa, \\n_mapan, \\n_before, \\n_after, \\n_order,
  \\s_new, \\d_recv, \\d_free, \\d_freeAll,
  \\b_alloc, \\b_free, \\b_zero, \\b_set, \\b_setn, \\b_fill, \\b_gen,
  \\c_set, \\c_setn, \\c_fill, \\p_new${extraScoreCmdEntries}
];
var isScalarOscArg = { |val|
  val.isNil or: { val == true } or: { val == false } or: { val.isKindOf(SimpleNumber) } or: { val.isString } or: { val.isKindOf(Symbol) } or: { val.isKindOf(Char) }
};
var validateScoreMsg;
validateScoreMsg = { |msg, depth = 0|
  var cmd, cmdSym;
  if (depth > 4) {
    Error("Security policy blocked NRT Score: nested OSC completion message depth exceeded limit (4).").throw;
  };
  if (msg.isKindOf(SequenceableCollection).not or: { msg.isString } or: { msg.isKindOf(RawArray) } or: { msg.isEmpty }) {
    Error("Security policy blocked NRT Score: malformed OSC message (expected non-empty Array starting with an OSC command).").throw;
  };
  if (msg[0].isKindOf(String).not and: { msg[0].isKindOf(Symbol).not }) {
    Error("Security policy blocked NRT Score: invalid OSC command type (" ++ msg[0].class.name ++ "). Expected String or Symbol.").throw;
  };
  cmd = msg[0].asString;
  if (cmd.beginsWith("/")) { cmd = cmd.drop(1); };
  cmdSym = cmd.asSymbol;
  if (allowedScoreCmds.includes(cmdSym).not) {
    Error("Security policy blocked NRT Score OSC command '" ++ msg[0].asString ++ "' (not in NRT allowlist). To allow it in trusted environments, add '" ++ cmd ++ "' to SUPERCOLLIDER_MCP_ALLOWED_SCORE_CMDS in your MCP server env or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true.").throw;
  };
  if (cmdSym == \\d_recv) {
    if (msg.size < 2 or: { msg.size > 3 }) {
      Error("Security policy blocked NRT Score: \\\\d_recv requires 1 or 2 arguments (SynthDef bytes and optional validated completion message).").throw;
    };
    if (msg[1].isKindOf(Int8Array).not) {
      Error("Security policy blocked NRT Score: \\\\d_recv first argument must be compiled SynthDef Int8Array bytes.").throw;
    };
    if (msg.size == 3 and: { msg[2].notNil }) {
      if (msg[2].isKindOf(RawArray)) {
        Error("Security policy blocked NRT Score: raw OSC completion-message blobs (" ++ msg[2].class.name ++ ") are disallowed in \\\\d_recv. Pass a nested command Array with an allowlisted OSC command or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true.").throw;
      };
      validateScoreMsg.value(msg[2], depth + 1);
    };
  } {
    if (msg.size > 1) {
      (1 .. (msg.size - 1)).do { |idx|
        var arg = msg[idx];
        if (isScalarOscArg.value(arg).not) {
          if (arg.isKindOf(RawArray)) {
            Error("Security policy blocked NRT Score: raw OSC blob (" ++ arg.class.name ++ ") in '" ++ msg[0].asString ++ "' is disallowed. Pass a nested command Array with an allowlisted OSC command or set SUPERCOLLIDER_MCP_ALLOW_UNSAFE=true.").throw;
          };
          if (arg.isKindOf(SequenceableCollection)) {
            validateScoreMsg.value(arg, depth + 1);
          } {
            Error("Security policy blocked NRT Score: unsupported OSC argument type '" ++ arg.class.name ++ "' in '" ++ msg[0].asString ++ "'.").throw;
          };
        };
      };
    };
  };
};
var validateScoreMsgs = { |scoreArray|
  if (enforceSafeScore) {
    if (scoreArray.isKindOf(SequenceableCollection).not or: { scoreArray.isString } or: { scoreArray.isKindOf(RawArray) }) {
      Error("Security policy blocked NRT Score: invalid score array").throw;
    };
    scoreArray.do { |bundle|
      if (bundle.isKindOf(SequenceableCollection).not or: { bundle.isString } or: { bundle.isKindOf(RawArray) } or: { bundle.size < 2 }) {
        Error("Security policy blocked NRT Score: malformed OSC bundle").throw;
      };
      (1 .. (bundle.size - 1)).do { |idx|
        validateScoreMsg.value(bundle[idx], 0);
      };
    };
  };
};
var cond = Condition.new;
var nrtDone = false;
var usedMode = "realtime";
var userFn, userResult = nil;
var exportError = nil;

s.waitForBoot({
  s.sync;
  userFn = "${escapedCode}".compile;
  if (userFn.isNil) {
    exportError = "Syntax error in export code";
    cond.unhang;
  } {
    if (renderMode != "realtime") {
      try {
        var peekCode = "${escapedCode}";
        var hasDynamicRt = peekCode.contains("Tdef(")
          or: { peekCode.contains("Ndef(") }
          or: { peekCode.contains("Routine(") }
          or: { peekCode.contains("Task(") }
          or: { peekCode.contains("SoundIn.") }
          or: { peekCode.contains(".play(") }
          or: { peekCode.contains("Synth(") };

        if (peekCode.contains("Score(") or: { peekCode.contains("Score.new") }) {
          userResult = userFn.value;
          if (userResult.isKindOf(Score)) {
            var nrtCond = Condition.new;
            var nrtOpts = ServerOptions.new
              .numOutputBusChannels_(channels)
              .sampleRate_(sampleRate)
              .memSize_(${memSize})
              .numWireBufs_(${numWireBufs});
            validateScoreMsgs.value(userResult.score);
            Score.recordNRT(
              userResult.score,
              oscPath,
              filePath,
              sampleRate: sampleRate,
              headerFormat: headerFormat,
              sampleFormat: sampleFormat,
              options: nrtOpts,
              duration: dur,
              action: { nrtCond.unhang; }
            );
            nrtCond.hang;
            if (File.exists(oscPath)) { File.delete(oscPath); };
            if (File.exists(filePath) and: { File.fileSize(filePath) > 44 }) {
              nrtDone = true;
              usedMode = "nrt";
              "NRT_RENDER_SUCCESS".postln;
            };
          };
        } {
          if ((renderMode == "nrt") or: { hasDynamicRt.not }) {
            var newPlaying, targetPat = nil;
            Pdef.all.do(_.stop);
            s.sync;
            userResult = userFn.value;
            s.sync;
            newPlaying = Pdef.all.select(_.isPlaying);
            if (newPlaying.notEmpty) {
              var pats = newPlaying.values.asArray;
              newPlaying.do(_.stop);
              targetPat = if (pats.size == 1) { pats[0] } { Ppar(pats) };
            } {
              if (userResult.isKindOf(Pattern)) {
                targetPat = userResult;
              };
            };

            if (targetPat.notNil) {
              var nrtCond = Condition.new;
              var proto = Event.default.copy.put(\\tempo, TempoClock.default.tempo);
              var patScore = targetPat.asScore(dur, 0.02, proto);
              var msgs = Array.new;
              var nrtOpts = ServerOptions.new
                .numOutputBusChannels_(channels)
                .sampleRate_(sampleRate)
                .memSize_(${memSize})
                .numWireBufs_(${numWireBufs});

              validateScoreMsgs.value(patScore.score);
              msgs = msgs.add([0.0, [\\g_new, 1, 0, 0]]);
              SynthDescLib.global.synthDescs.do { |desc|
                if (desc.def.notNil) {
                  msgs = msgs.add([0.0, [\\d_recv, desc.def.asBytes]]);
                };
              };
              s.cachedBuffersDo { |buf|
                if (buf.path.notNil and: {
                  enforceSafeScore.not or: {
                    ~mcpAuthorizedBufferPaths.notNil and: { ~mcpAuthorizedBufferPaths[buf.bufnum] == buf.path }
                  }
                }) {
                  msgs = msgs.add([0.0, [\\b_allocRead, buf.bufnum, buf.path]]);
                };
              };
              if (~mcpLimiterEnabled == true) {
                msgs = msgs.add([0.01, [\\s_new, \\mcpLimiter, 1000, 1, 0, \\out, 0, \\inBus, 0, \\threshold, ~mcpLimiterThreshold ? 0.95]]);
              };
              patScore.score.do { |ev|
                if (ev[1] != [\\c_set, 0, 0]) {
                  msgs = msgs.add(ev);
                };
              };
              msgs = msgs.sort({ |a, b| a[0] <= b[0] });
              msgs = msgs.add([dur + 0.02, [\\c_set, 0, 0]]);

              Score.recordNRT(
                msgs,
                oscPath,
                filePath,
                sampleRate: sampleRate,
                headerFormat: headerFormat,
                sampleFormat: sampleFormat,
                options: nrtOpts,
                duration: dur,
                action: { nrtCond.unhang; }
              );
              nrtCond.hang;
              if (File.exists(oscPath)) { File.delete(oscPath); };
              if (File.exists(filePath) and: { File.fileSize(filePath) > 44 }) {
                nrtDone = true;
                usedMode = "nrt";
                "NRT_PATTERN_RENDER_SUCCESS".postln;
              };
            };
          };
        };
      } { |e|
        var errMsg = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
        ("NRT_FAILED: " ++ errMsg).postln;
        if ((renderMode == "nrt") or: { errMsg.contains("Security policy blocked") }) {
          exportError = errMsg;
        };
      };
    };

    if (nrtDone.not and: { exportError.isNil }) {
      if (renderMode == "nrt") {
        exportError = "NRT mode requested, but code did not produce a Score or Pattern/Pdef.";
      } {
        if (dur > ${MAX_REALTIME_RENDER_SECONDS}) {
          exportError = "Realtime fallback recording exceeds maximum duration (${MAX_REALTIME_RENDER_SECONDS}s). Use an NRT Score or Pattern/Pdef for longer renders.";
        } {
          "FALLBACK_TO_SERVER_RECORDING".postln;
          Pdef.all.do(_.stop);
          Tdef.all.do(_.stop);
          s.defaultGroup.freeAll;
          s.sync;

          s.recHeaderFormat = headerFormat;
          s.recSampleFormat = sampleFormat;
          s.prepareForRecord(filePath, channels);
          s.sync;
          s.record(numChannels: channels);
          s.sync;

          try {
            userFn.value;
            s.sync;
          } { |e|
            exportError = if (e.respondsTo(\\errorString)) { e.errorString } { e.asString };
          };

          dur.wait;
          s.stopRecording;
          Pdef.all.do(_.stop);
          Tdef.all.do(_.stop);
          s.defaultGroup.freeAll;
          0.5.wait;
          s.sync;
          usedMode = "realtime";
          "SERVER_RECORDING_COMPLETE".postln;
        };
      };
    };

    if (File.exists(filePath)) {
      ("EXPORT_VERIFIED: " ++ filePath ++ " (" ++ File.fileSize(filePath) ++ " bytes)").postln;
    } {
      "EXPORT_FAILED: file not created".postln;
    };
    cond.unhang;
  };
});
cond.hang;
if (exportError.notNil) { Error(exportError).throw; };
usedMode;
`;
}

export class SCSession extends EventEmitter {
  private sclang: ChildProcess | null = null;
  private runtime: RuntimeInfo;
  private options: SessionOptions;
  private pendingEvaluations = new Map<string, PendingEvaluation>();
  private activeMarker: string | null = null;
  private evalQueue: Promise<unknown> = Promise.resolve();
  private buffer = "";
  private booted = false;
  private synthDefsLoaded = false;
  private evalCount = 0;
  private logBuffer: LogEntry[] = [];
  private nextLogId = 1;
  private tempFallbackDir: string | null = null;

  constructor(runtime: RuntimeInfo, options: Partial<SessionOptions> = {}) {
    super();
    this.runtime = runtime;
    this.options = {
      sclangPath: runtime.sclangPath,
      scsynthPath: runtime.scsynthPath,
      supernovaPath: runtime.supernovaPath,
      scDir: runtime.scDir,
      sampleRate: options.sampleRate ?? 48000,
      blockSize: options.blockSize ?? 64,
      device: options.device,
      outDevice: options.outDevice,
      inDevice: options.inDevice,
      numOutputBusChannels: options.numOutputBusChannels ?? 2,
      numInputBusChannels: options.numInputBusChannels ?? 2,
      memSize: options.memSize ?? 65536,
      numWireBufs: options.numWireBufs ?? 512,
      numBuffers: options.numBuffers ?? 2048,
      maxNodes: options.maxNodes ?? 2048,
      useSupernova: options.useSupernova ?? false,
      enableLimiter: options.enableLimiter ?? true,
      limiterThreshold: options.limiterThreshold ?? 0.95,
      headless: options.headless ?? true,
      startupTimeoutMs: options.startupTimeoutMs ?? 30000
    };
  }

  getOptions(): SessionOptions {
    return { ...this.options };
  }

  private pushLog(source: "stdout" | "stderr" | "internal", message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    this.logBuffer.push({
      id: this.nextLogId++,
      timestamp: new Date().toISOString(),
      source,
      message: trimmed
    });
    if (this.logBuffer.length > MAX_LOG_ENTRIES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_ENTRIES);
    }
    this.emit("log", trimmed);
  }

  getLogs(options: { limit?: number; sinceId?: number; clear?: boolean } = {}): {
    entries: LogEntry[];
    latestId: number;
  } {
    const sinceId = options.sinceId ?? 0;
    const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_LOG_ENTRIES);
    const filtered = this.logBuffer.filter(e => e.id > sinceId);
    const entries = filtered.slice(-limit);
    const latestId = this.nextLogId - 1;
    if (options.clear) {
      this.logBuffer = [];
    }
    return { entries, latestId };
  }

  getRuntime(): RuntimeInfo {
    return this.runtime;
  }

  async start(): Promise<void> {
    if (this.sclang) return;
    if (this.options.useSupernova && !this.runtime.supernovaPath) {
      throw new Error(
        "Supernova requested (useSupernova: true), but no supernova binary was found in the SuperCollider runtime."
      );
    }

    const prepared = prepareManagedSessionDirs();
    const synthDefDir = prepared.synthDefDir;
    const managedConfPath = prepared.managedConfPath;
    this.tempFallbackDir = prepared.tempFallbackDir;

    return new Promise((resolve, reject) => {
      const args = ["-i", "mcp", "-l", managedConfPath];
      if (existsSync(join(this.runtime.scDir, "SCClassLibrary"))) {
        args.push("-d", this.runtime.scDir);
      }

      const env = buildSafeChildEnv(synthDefDir);

      this.sclang = spawn(this.options.sclangPath, args, {
        env,
        cwd: this.runtime.scDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32"
      });

      let startupSettled = false;
      const startupTimeoutMs =
        this.options.startupTimeoutMs !== undefined && Number.isFinite(this.options.startupTimeoutMs)
          ? Math.max(50, Math.trunc(this.options.startupTimeoutMs))
          : 30000;
      const timeout = setTimeout(() => {
        if (!startupSettled) {
          startupSettled = true;
          const proc = this.sclang;
          this.sclang = null;
          this.booted = false;
          this.activeMarker = null;
          if (proc) {
            this.killProcessTree(proc);
          }
          reject(new Error("sclang startup timeout"));
        }
      }, startupTimeoutMs);

      this.sclang.stdout?.on("data", (data: Buffer) => this.handleStdout(data));
      this.sclang.stderr?.on("data", (data: Buffer) => this.handleStderr(data));
      this.sclang.on("error", (err) => {
        if (!startupSettled) {
          startupSettled = true;
          clearTimeout(timeout);
          reject(err);
        }
        this.handleError(err);
      });
      this.sclang.on("exit", (code) => {
        if (!startupSettled) {
          startupSettled = true;
          clearTimeout(timeout);
          reject(new Error(`sclang exited during startup with code ${code}`));
        }
        this.handleExit(code);
      });

      this.once("booted", () => {
        if (!startupSettled) {
          startupSettled = true;
          clearTimeout(timeout);
          this.booted = true;
          resolve();
        }
      });

      const startupCode = buildStartupCode(this.options);
      this.sclang.stdin?.write(startupCode + "\n\x0c");
    });
  }

  private handleStdout(data: Buffer): void {
    const text = data.toString("utf-8").replace(/\r\n/g, "\n");
    this.buffer += text;
    if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) {
      const overflow = this.buffer.length - MAX_STDOUT_BUFFER_CHARS;
      this.buffer = this.buffer.slice(overflow);
      this.emit("log", `[warning] sclang stdout buffer exceeded ${MAX_STDOUT_BUFFER_CHARS} chars; truncated ${overflow} chars.`);
    }

    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      const trimmed = line.trim();

      if (trimmed.startsWith("MCP_START_")) {
        const marker = trimmed.slice("MCP_START_".length);
        const pending = this.pendingEvaluations.get(marker);
        if (pending) {
          pending.started = true;
          this.activeMarker = marker;
        }
        continue;
      }

      if (trimmed.startsWith("MCP_RESULT_")) {
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx !== -1) {
          const marker = trimmed.slice("MCP_RESULT_".length, colonIdx);
          const jsonPart = trimmed.slice(colonIdx + 1);
          const pending = this.pendingEvaluations.get(marker);
          if (pending) {
            try {
              pending.returnValue = JSON.parse(jsonPart);
            } catch {
              pending.returnValue = jsonPart;
            }
            continue;
          }
        }
      }

      if (trimmed.startsWith("MCP_ERROR_")) {
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx !== -1) {
          const marker = trimmed.slice("MCP_ERROR_".length, colonIdx);
          const errPart = trimmed.slice(colonIdx + 1);
          const pending = this.pendingEvaluations.get(marker);
          if (pending) {
            pending.error = errPart;
            continue;
          }
        }
      }

      if (trimmed.startsWith("MCP_END_")) {
        const marker = trimmed.slice("MCP_END_".length);
        const pending = this.pendingEvaluations.get(marker);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingEvaluations.delete(marker);
          if (this.activeMarker === marker) {
            this.activeMarker = null;
          }
          pending.resolve({
            output: pending.outputLines.join("\n"),
            error: pending.error,
            returnValue: pending.returnValue,
            marker
          });
        }
        continue;
      }

      if (this.activeMarker) {
        const active = this.pendingEvaluations.get(this.activeMarker);
        if (active && active.started && active.outputLines.length < MAX_EVAL_OUTPUT_LINES) {
          active.outputLines.push(line);
        }
      }

      if (trimmed.includes("MCP SynthDef library loaded")) {
        this.synthDefsLoaded = true;
      }

      if (trimmed === "MCP_BOOT_COMPLETE" && !this.booted) {
        this.emit("booted");
      }

      if (trimmed && !trimmed.startsWith("MCP_")) {
        this.pushLog("stdout", trimmed);
      }
    }
  }

  private handleStderr(data: Buffer): void {
    const text = data.toString("utf-8");
    this.pushLog("stderr", text);
    if (this.listenerCount("error") > 0) {
      this.emit("error", text);
    }
  }

  private handleError(err: Error): void {
    this.pushLog("internal", `[error] ${err.message}`);
    if (this.listenerCount("error") > 0) {
      this.emit("error", err.message);
    }
  }

  private cleanupTempFallbackDir(): void {
    if (this.tempFallbackDir) {
      try {
        rmSync(this.tempFallbackDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
      this.tempFallbackDir = null;
    }
  }

  private handleExit(code: number | null): void {
    this.sclang = null;
    this.booted = false;
    this.activeMarker = null;
    this.cleanupTempFallbackDir();
    this.emit("exit", code);

    for (const [, pending] of this.pendingEvaluations) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`sclang exited with code ${code}`));
    }
    this.pendingEvaluations.clear();
  }

  evaluate(code: string, timeoutMs: number = 60000): Promise<EvaluationResult> {
    const run = this.evalQueue.then(() => this.runEvaluation(code, timeoutMs));
    this.evalQueue = run.catch(async (err) => {
      if (err instanceof Error && err.message === "Evaluation timeout") {
        await this.recoverFromTimeout();
      }
    });
    return run;
  }

  private killProcessTree(proc: ChildProcess): void {
    const pid = proc.pid;
    if (process.platform === "win32" && pid !== undefined) {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          detached: true
        });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // ignore fallback below
      }
    } else if (process.platform !== "win32" && pid !== undefined) {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
        // fall through to direct kill
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }

  /**
   * Probe sclang after an evaluation timeout; if a synchronous infinite loop
   * leaves it unresponsive to CmdPeriod.run, terminate it so future calls reboot cleanly.
   */
  private async recoverFromTimeout(): Promise<void> {
    if (!this.booted || !this.sclang?.stdin?.writable) return;
    try {
      await this.runEvaluation("true;", 2000);
    } catch {
      const proc = this.sclang;
      this.sclang = null;
      this.booted = false;
      this.activeMarker = null;
      this.pushLog("internal", "[recovery] Terminating unresponsive sclang process tree after evaluation timeout.");
      if (proc) {
        this.killProcessTree(proc);
      }
    }
  }

  private runEvaluation(code: string, timeoutMs: number): Promise<EvaluationResult> {
    if (!this.booted || !this.sclang?.stdin?.writable) {
      return Promise.reject(new Error("Session not booted"));
    }

    const safeTimeoutMs = Number.isFinite(timeoutMs)
      ? Math.min(Math.max(Math.trunc(timeoutMs), 1000), 2_147_483_647)
      : 60000;
    const marker = `eval_${++this.evalCount}_${randomUUID().replace(/-/g, "_")}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingEvaluations.has(marker)) {
          this.pendingEvaluations.delete(marker);
          if (this.activeMarker === marker) {
            this.activeMarker = null;
          }
          try {
            if (this.sclang?.stdin?.writable) {
              this.sclang.stdin.write("CmdPeriod.run;\n\x0c");
            }
          } catch {
            // ignore interrupt failure
          }
          reject(new Error("Evaluation timeout"));
        }
      }, safeTimeoutMs);

      this.pendingEvaluations.set(marker, {
        marker,
        started: false,
        outputLines: [],
        returnValue: null,
        error: null,
        resolve,
        reject,
        timer
      });

      const command = buildEvalWrapper(code, marker);
      this.sclang!.stdin!.write(command);
    });
  }

  async stopAll(): Promise<void> {
    await this.evaluate(`
      CmdPeriod.run;
      Pdef.all.do(_.stop);
      Tdef.all.do(_.stop);
      if (\\Ndef.asClass.notNil) { Ndef.all.do(_.clear); };
    `);
  }

  async setLimiter(enabled: boolean, threshold: number = 0.95): Promise<{ limiterEnabled: boolean; limiterThreshold: number }> {
    const clampedThreshold = Math.min(Math.max(threshold, 0.01), 1.0);
    const result = await this.evaluate(
      `~mcpSetLimiter.value(${enabled ? "true" : "false"}, ${clampedThreshold});`
    );
    if (result.error) throw new Error(result.error);
    return result.returnValue as { limiterEnabled: boolean; limiterThreshold: number };
  }

  async getStatus(): Promise<ServerStatus> {
    const result = await this.evaluate(`
      (
        booted: s.serverRunning,
        engine: ~mcpEngineName,
        sampleRate: s.sampleRate,
        blockSize: s.options.blockSize,
        numSynths: s.numSynths,
        cpuPercent: s.avgCPU,
        peakCpuPercent: s.peakCPU,
        avgCpuPercent: s.avgCPU,
        loadedSynthDefs: SynthDescLib.global.synthDescs.keys.asArray.collect(_.asString).sort,
        audioDevice: (s.options.device ? "default").asString,
        outDevice: (s.options.outDevice ? s.options.device ? "default").asString,
        inDevice: (s.options.inDevice ? s.options.device ? "default").asString,
        outputBusChannels: s.options.numOutputBusChannels,
        inputBusChannels: s.options.numInputBusChannels,
        memSize: s.options.memSize,
        numWireBufs: s.options.numWireBufs,
        numBuffers: s.options.numBuffers,
        limiterEnabled: ~mcpLimiterEnabled,
        limiterThreshold: ~mcpLimiterThreshold
      )
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as ServerStatus;
  }

  async listAudioDevices(): Promise<AudioDeviceInventory> {
    const result = await this.evaluate(`
      (
        outDevices: ServerOptions.outDevices.collect(_.asString),
        inDevices: ServerOptions.inDevices.collect(_.asString),
        currentDevice: (s.options.device ? "default").asString,
        currentOutDevice: (s.options.outDevice ? s.options.device ? "default").asString,
        currentInDevice: (s.options.inDevice ? s.options.device ? "default").asString
      )
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as AudioDeviceInventory;
  }

  async setAudioDevices(opts: { device?: string; outDevice?: string; inDevice?: string }): Promise<void> {
    const lines: string[] = ["var cond = Condition.new;"];
    if (opts.device !== undefined) {
      const safeDevice = assertSafeAudioDeviceName(opts.device, "setDevice");
      lines.push(`s.options.device = "${escapeSclangString(safeDevice)}";`);
    }
    if (opts.outDevice !== undefined) {
      const safeOut = assertSafeAudioDeviceName(opts.outDevice, "setOutDevice");
      lines.push(`s.options.outDevice = "${escapeSclangString(safeOut)}";`);
    }
    if (opts.inDevice !== undefined) {
      const safeIn = assertSafeAudioDeviceName(opts.inDevice, "setInDevice");
      lines.push(`s.options.inDevice = "${escapeSclangString(safeIn)}";`);
    }
    lines.push(`
      s.reboot({
        s.sync;
        cond.unhang;
      });
      cond.hang;
    `);
    const result = await this.evaluate(lines.join("\n"));
    if (result.error) throw new Error(result.error);
  }

  async setAudioDevice(deviceName: string): Promise<void> {
    await this.setAudioDevices({ device: deviceName });
  }

  async renderAudioFile(opts: RenderAudioOptions): Promise<RenderAudioResult> {
    const duration = opts.duration ?? 30;
    const sampleRate = opts.sampleRate ?? 48000;
    const headerFormat: AudioHeaderFormat = opts.headerFormat ?? "wav";
    const sampleFormat: AudioSampleFormat = opts.sampleFormat ?? "int24";
    const renderMode: RenderMode = opts.renderMode ?? "auto";
    const channels = clampInt(opts.channels ?? this.options.numOutputBusChannels, 2, 1, 128);

    assertSafeSclangCode(opts.code, opts.securityContext ?? "render_audio", opts.securityOverrides);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 3600) {
      throw new Error("Invalid export duration: must be a finite number between 0 and 3600 seconds.");
    }
    if (renderMode === "realtime" && duration > MAX_REALTIME_RENDER_SECONDS) {
      throw new Error(
        `Invalid realtime export duration (${duration}s): realtime recording is capped at ${MAX_REALTIME_RENDER_SECONDS} seconds. Use NRT mode for longer renders.`
      );
    }
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
      throw new Error("Invalid sampleRate: must be between 8000 and 384000 Hz.");
    }

    const allowedExts = [".wav", ".aiff", ".aif", ".caf", ".flac"];
    const defaultExt = headerFormat === "aiff" ? ".aiff" : headerFormat === "caf" ? ".caf" : headerFormat === "flac" ? ".flac" : ".wav";
    const { fullPath: safeOutputPath } = resolveSafeWorkspacePath(opts.outputPath, {
      ensureExtension: defaultExt,
      allowedExtensions: allowedExts
    });
    assertNotSymlink(safeOutputPath);
    const outDir = dirname(safeOutputPath);
    if (!existsSync(outDir)) {
      mkdirSync(outDir, { recursive: true });
    }

    const oscTempDir = join(homedir(), ".supercollider-mcp", "tmp");
    if (!existsSync(oscTempDir)) {
      mkdirSync(oscTempDir, { recursive: true });
    }
    assertNotSymlink(oscTempDir);
    const oscFilePath = join(oscTempDir, `nrt_${randomUUID()}.osc`);
    assertNotSymlink(oscFilePath);

    const sclangOutPath = toSclangPath(safeOutputPath);
    const sclangOscPath = toSclangPath(oscFilePath);
    const escapedCode = escapeSclangString(opts.code);
    const memSize = clampInt(this.options.memSize, 65536, 8192, 2097152);
    const numWireBufs = clampInt(this.options.numWireBufs, 512, 64, 4096);

    const renderScript = buildRenderScript({
      sclangOutPath,
      sclangOscPath,
      sampleRate,
      headerFormat,
      sampleFormat,
      channels,
      duration,
      renderMode,
      escapedCode,
      memSize,
      numWireBufs,
      enforceSafeScore: !isUnsafeSclangAllowed(),
      extraAllowedScoreCmds: getAllowedScoreCommands()
    });

    const timeoutMs = Math.min(Math.max(60000, Math.ceil((duration + 30) * 1000)), 2_147_483_647);
    let result: EvaluationResult;
    try {
      result = await this.evaluate(renderScript, timeoutMs);
    } finally {
      rmSync(oscFilePath, { force: true });
    }
    if (result.error) throw new Error(result.error);

    await new Promise(resolve => setTimeout(resolve, 300));

    let fileSizeBytes = 0;
    let verified = false;
    if (existsSync(safeOutputPath)) {
      const stats = statSync(safeOutputPath);
      fileSizeBytes = stats.size;
      verified = fileSizeBytes > 44;
    }

    if (!verified) {
      throw new Error(
        `Export failed: output file not created or empty at ${safeOutputPath}` +
        (result.error ? ` (${result.error})` : "")
      );
    }

    return {
      outputPath: safeOutputPath,
      fileSizeBytes,
      duration,
      sampleRate,
      headerFormat,
      sampleFormat,
      channels,
      usedMode: result.returnValue === "nrt" ? "nrt" : "realtime",
      sclangOutput: result.output,
      sclangError: result.error
    };
  }

  async exportWav(code: string, outputPath: string, duration: number = 30, sampleRate: number = 48000): Promise<string> {
    const res = await this.renderAudioFile({
      code,
      outputPath,
      duration,
      sampleRate,
      securityContext: "export_wav"
    });
    return res.outputPath;
  }

  isRunning(): boolean {
    return this.sclang !== null && this.booted;
  }

  async shutdown(): Promise<void> {
    if (this.sclang) {
      const proc = this.sclang;
      try {
        if (proc.stdin?.writable) {
          proc.stdin.write("s.quit; 0.exit;\n\x0c");
        }
      } catch {
        // ignore
      }
      await new Promise(resolve => setTimeout(resolve, 600));
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      if (!proc.killed) {
        this.killProcessTree(proc);
      }
      this.sclang = null;
      this.booted = false;
    }
    this.cleanupTempFallbackDir();
  }
}

let globalSession: SCSession | null = null;
let pendingSessionPromise: Promise<SCSession> | null = null;

function sessionOptionsDiffer(current: SessionOptions, next?: Partial<SessionOptions>): boolean {
  if (!next) return false;
  const keys: Array<keyof SessionOptions> = [
    "sampleRate",
    "blockSize",
    "device",
    "outDevice",
    "inDevice",
    "numOutputBusChannels",
    "numInputBusChannels",
    "memSize",
    "numWireBufs",
    "numBuffers",
    "maxNodes",
    "useSupernova",
    "enableLimiter",
    "limiterThreshold"
  ];
  return keys.some(k => next[k] !== undefined && next[k] !== current[k]);
}

async function createOrReuseSession(
  runtime: RuntimeInfo,
  options?: Partial<SessionOptions>,
  forceRestart: boolean = false
): Promise<SCSession> {
  if (globalSession && globalSession.isRunning() && !forceRestart && !sessionOptionsDiffer(globalSession.getOptions(), options)) {
    return globalSession;
  }

  if (globalSession) {
    await globalSession.shutdown();
  }

  globalSession = new SCSession(runtime, options);
  await globalSession.start();
  return globalSession;
}

export async function getOrCreateSession(
  runtime: RuntimeInfo,
  options?: Partial<SessionOptions>,
  forceRestart: boolean = false
): Promise<SCSession> {
  if (pendingSessionPromise) {
    try {
      await pendingSessionPromise;
    } catch {
      // Previous auto-boot failed; proceed with explicit session creation
    }
  }

  return await createOrReuseSession(runtime, options, forceRestart);
}

/**
 * Return the active SuperCollider session, automatically provisioning the runtime
 * and booting sclang/scsynth with default options if the engine is not running yet.
 */
export async function ensureGlobalSession(): Promise<SCSession> {
  if (globalSession && globalSession.isRunning()) {
    return globalSession;
  }

  if (pendingSessionPromise) {
    return await pendingSessionPromise;
  }

  pendingSessionPromise = (async () => {
    const runtime = await provisionRuntime(false);
    return await createOrReuseSession(runtime);
  })().finally(() => {
    pendingSessionPromise = null;
  });

  return await pendingSessionPromise;
}

export function getGlobalSession(): SCSession | null {
  return globalSession;
}

export async function shutdownGlobalSession(): Promise<boolean> {
  if (pendingSessionPromise) {
    try {
      await pendingSessionPromise;
    } catch {
      // Ignore boot errors during shutdown
    }
  }

  if (globalSession) {
    await globalSession.shutdown();
    globalSession = null;
    return true;
  }
  return false;
}
