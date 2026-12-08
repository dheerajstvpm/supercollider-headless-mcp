import { spawn, ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeInfo } from "../runtime/provisioner.js";
import { assertNotSymlink, resolveSafeWorkspacePath } from "../utils/pathSecurity.js";
import { assertSafeSclangCode } from "../utils/sclangSecurity.js";

const MAX_STDOUT_BUFFER_CHARS = 1024 * 1024;
const MAX_EVAL_OUTPUT_LINES = 5000;

export interface SessionOptions {
  sclangPath: string;
  scsynthPath: string;
  scDir: string;
  sampleRate?: number;
  blockSize?: number;
  device?: string;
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
  sampleRate: number;
  blockSize: number;
  numSynths: number;
  cpuPercent: number;
  peakCpuPercent: number;
  avgCpuPercent: number;
  loadedSynthDefs: string[];
  audioDevice: string;
  outputBusChannels: number;
}

export interface EvaluationResult {
  output: string;
  error: string | null;
  returnValue: unknown;
  marker: string;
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

function buildStartupCode(options: SessionOptions): string {
  const sampleRateLine =
    options.sampleRate !== undefined && Number.isFinite(options.sampleRate) && options.sampleRate > 0
      ? `s.options.sampleRate = ${Math.trunc(options.sampleRate)};`
      : "";
  const blockSizeLine =
    options.blockSize !== undefined && Number.isFinite(options.blockSize) && options.blockSize > 0
      ? `s.options.blockSize = ${Math.trunc(options.blockSize)};`
      : "";
  const deviceLine = options.device ? `s.options.device = "${escapeSclangString(options.device)}";` : "";

  return `
// MCP SuperCollider Session - Headless Mode
s = Server.default;
s.options.numOutputBusChannels = 2;
s.options.numInputBusChannels = 2;
s.options.numControlBusChannels = 4096;
s.options.numAudioBusChannels = 1024;
s.options.memSize = 8192;
s.options.maxNodes = 1024;
s.options.maxSynthDefs = 1024;
s.options.verbosity = 0;
${sampleRateLine}
${blockSizeLine}
${deviceLine}

~mcpSessionId = "${randomUUID()}";
~mcpBootTime = Main.elapsedTime;
~mcpEvalCount = 0;

~mcpToJson = { |val|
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
        pairs = pairs.add("\\"" ++ esc.value(k) ++ "\\":" ++ ~mcpToJson.value(v));
      };
      "{" ++ pairs.join(",") ++ "}"
    }
    { val.isKindOf(SequenceableCollection) } {
      "[" ++ val.asArray.collect({ |item| ~mcpToJson.value(item) }).join(",") ++ "]"
    }
    { true } {
      "\\"" ++ esc.value(val.asString) ++ "\\""
    };
};

~mcpEval = { |codeStr, marker|
  fork({
    var fn, result = nil, error = nil;
    ~mcpEvalCount = ~mcpEvalCount + 1;
    ("MCP_START_" ++ marker).postln;
    fn = codeStr.compile;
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
    ("MCP_RESULT_" ++ marker ++ ":" ++ ~mcpToJson.value(result)).postln;
    if (error.notNil) {
      ("MCP_ERROR_" ++ marker ++ ":" ++ error.asString.replace("\\n", " ")).postln;
    };
    ("MCP_END_" ++ marker).postln;
  }, AppClock);
};

s.waitForBoot({
  "SC Server booted at sample rate: ".post; s.sampleRate.postln;
  "Audio device: ".post; s.options.device.postln;
  "Block size: ".post; s.options.blockSize.postln;

  // Master limiter for safety
  SynthDef(\\mcpLimiter, { |out=0, inBus=0, threshold=0.95, dur=0.01|
    var sig = In.ar(inBus, 2);
    var env = Amplitude.ar(sig, dur, dur);
    var gain = (threshold / (env + 0.001)).min(1);
    var limited = sig * gain;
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
    ~mcpLimiter = Synth(\\mcpLimiter, [\\out, 0, \\inBus, 0], s, \\addToTail);
  };
  ServerTree.add(~mcpStartLimiter, s);
  ~mcpStartLimiter.value;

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

  constructor(runtime: RuntimeInfo, options: Partial<SessionOptions> = {}) {
    super();
    this.runtime = runtime;
    this.options = {
      sclangPath: runtime.sclangPath,
      scsynthPath: runtime.scsynthPath,
      scDir: runtime.scDir,
      sampleRate: options.sampleRate ?? 48000,
      blockSize: options.blockSize ?? 64,
      device: options.device,
      headless: options.headless ?? true,
      startupTimeoutMs: options.startupTimeoutMs ?? 30000
    };
  }

  getRuntime(): RuntimeInfo {
    return this.runtime;
  }

  async start(): Promise<void> {
    if (this.sclang) return;

    const synthDefDir = join(homedir(), ".supercollider-mcp", "synthdefs");
    if (!existsSync(synthDefDir)) {
      mkdirSync(synthDefDir, { recursive: true });
    }

    return new Promise((resolve, reject) => {
      const args = ["-i", "mcp"];
      if (existsSync(join(this.runtime.scDir, "SCClassLibrary"))) {
        args.push("-d", this.runtime.scDir);
      }

      const env = { ...process.env, SC_SYNTHDEF_DIR: synthDefDir };

      this.sclang = spawn(this.options.sclangPath, args, {
        env,
        cwd: this.runtime.scDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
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
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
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
        this.emit("log", trimmed);
      }
    }
  }

  private handleStderr(data: Buffer): void {
    const text = data.toString("utf-8");
    if (this.listenerCount("error") > 0) {
      this.emit("error", text);
    } else {
      this.emit("log", `[stderr] ${text.trimEnd()}`);
    }
  }

  private handleError(err: Error): void {
    if (this.listenerCount("error") > 0) {
      this.emit("error", err.message);
    } else {
      this.emit("log", `[error] ${err.message}`);
    }
  }

  private handleExit(code: number | null): void {
    this.sclang = null;
    this.booted = false;
    this.activeMarker = null;
    this.emit("exit", code);

    for (const [, pending] of this.pendingEvaluations) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`sclang exited with code ${code}`));
    }
    this.pendingEvaluations.clear();
  }

  evaluate(code: string, timeoutMs: number = 60000): Promise<EvaluationResult> {
    const run = this.evalQueue.then(() => this.runEvaluation(code, timeoutMs));
    this.evalQueue = run.catch(() => {});
    return run;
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

      const escapedCode = escapeSclangString(code);
      const command = `~mcpEval.value("${escapedCode}", "${marker}");\n\x0c`;
      this.sclang!.stdin!.write(command);
    });
  }

  async stopAll(): Promise<void> {
    await this.evaluate("CmdPeriod.run; Pdef.all.do(_.stop);");
  }

  async getStatus(): Promise<ServerStatus> {
    const result = await this.evaluate(`
      (
        booted: s.serverRunning,
        sampleRate: s.sampleRate,
        blockSize: s.options.blockSize,
        numSynths: s.numSynths,
        cpuPercent: s.avgCPU,
        peakCpuPercent: s.peakCPU,
        avgCpuPercent: s.avgCPU,
        loadedSynthDefs: SynthDescLib.global.synthDescs.keys.asArray.collect(_.asString).sort,
        audioDevice: (s.options.device ? "default").asString,
        outputBusChannels: s.options.numOutputBusChannels
      )
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as ServerStatus;
  }

  async listAudioDevices(): Promise<string[]> {
    const result = await this.evaluate(`
      ServerOptions.outDevices.collect(_.asString)
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as string[];
  }

  async setAudioDevice(deviceName: string): Promise<void> {
    const escaped = escapeSclangString(deviceName);
    const result = await this.evaluate(`
      var cond = Condition.new;
      s.options.device = "${escaped}";
      s.reboot({
        s.sync;
        cond.unhang;
      });
      cond.hang;
    `);
    if (result.error) throw new Error(result.error);
  }

  async exportWav(code: string, outputPath: string, duration: number = 30, sampleRate: number = 48000): Promise<string> {
    assertSafeSclangCode(code, "export_wav");
    if (!Number.isFinite(duration) || duration <= 0 || duration > 3600) {
      throw new Error("Invalid export duration: must be a finite number between 0 and 3600 seconds.");
    }
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
      throw new Error("Invalid sampleRate: must be between 8000 and 384000 Hz.");
    }

    const { fullPath: safeOutputPath } = resolveSafeWorkspacePath(outputPath, { ensureExtension: ".wav" });
    assertNotSymlink(safeOutputPath);
    const outDir = dirname(safeOutputPath);
    if (!existsSync(outDir)) {
      mkdirSync(outDir, { recursive: true });
    }

    const sclangPath = toSclangPath(safeOutputPath);
    const escapedCode = escapeSclangString(code);
    const renderCode = `
      var filePath = "${sclangPath}";
      var userFn;
      s.recHeaderFormat = "wav";
      s.recSampleFormat = "int24";
      s.prepareForRecord(filePath);
      s.sync;
      s.record;
      s.sync;
      userFn = "${escapedCode}".compile;
      if (userFn.isNil) { Error("Syntax error in export code").throw; };
      userFn.value;
      s.sync;
      ${duration}.wait;
      s.stopRecording;
      Pdef.all.do(_.stop);
      s.defaultGroup.freeAll;
      0.5.wait;
      s.sync;
      filePath;
    `;

    const timeoutMs = Math.min(Math.max(60000, Math.ceil((duration + 30) * 1000)), 2_147_483_647);
    const result = await this.evaluate(renderCode, timeoutMs);
    if (result.error) throw new Error(result.error);
    return safeOutputPath;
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
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      this.sclang = null;
      this.booted = false;
    }
  }
}

let globalSession: SCSession | null = null;

export async function getOrCreateSession(runtime: RuntimeInfo, options?: Partial<SessionOptions>): Promise<SCSession> {
  if (globalSession && globalSession.isRunning()) {
    return globalSession;
  }

  if (globalSession) {
    await globalSession.shutdown();
  }

  globalSession = new SCSession(runtime, options);
  await globalSession.start();
  return globalSession;
}

export function getGlobalSession(): SCSession | null {
  return globalSession;
}

export async function shutdownGlobalSession(): Promise<void> {
  if (globalSession) {
    await globalSession.shutdown();
    globalSession = null;
  }
}
