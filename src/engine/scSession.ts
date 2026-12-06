import { spawn, ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { provisionRuntime, RuntimeInfo } from "../runtime/provisioner.js";

export interface SessionOptions {
  sclangPath: string;
  scsynthPath: string;
  scDir: string;
  sampleRate?: number;
  blockSize?: number;
  device?: string;
  headless?: boolean;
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

const STARTUP_CODE = `
// MCP SuperCollider Session - Headless Mode
// Boot scsynth and load SynthDef library

s = Server.default;
s.options.numOutputBusChannels = 2;
s.options.numInputBusChannels = 2;
s.options.numControlBusChannels = 4096;
s.options.numAudioBusChannels = 1024;
s.options.memSize = 8192;
s.options.maxNodes = 1024;
s.options.maxSynthDefs = 1024;
s.options.verbosity = 0;

~mcpSessionId = "${randomUUID()}";
~mcpBootTime = Date.now();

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
    Out.ar(out, limited);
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

  // Insert master limiter on output bus
  ~mcpLimiter = Synth(\\mcpLimiter, [\\out, 0, \\inBus, 0], s, \\addToTail);

  "MCP SynthDef library loaded".postln;
  ~mcpReady = true;
  s.sync;
});

~mcpEvalCount = 0;

~mcpEval = { |code, marker|
  ~mcpEvalCount = ~mcpEvalCount + 1;
  var result, error;
  var oldPost = { |...args| args.postln };
  try {
    result = interpret(code);
    error = nil;
  } catch { |e|
    error = e.message;
    result = nil;
  };
  marker.postln;
  result.asCompileString.postln;
  if (error.notNil) { ("ERROR: " ++ error).postln };
};

~mcpPlayCode = { |code, marker|
  s.sync;
  ~mcpEval.value(code, marker);
  s.sync;
};
`

const MARKER_PREFIX = "MCP_MARKER_";

export class SCSession extends EventEmitter {
  private sclang: ChildProcess | null = null;
  private runtime: RuntimeInfo;
  private options: SessionOptions;
  private pendingEvaluations = new Map<string, { resolve: (v: EvaluationResult) => void; reject: (e: Error) => void }>();
  private buffer = "";
  private booted = false;
  private synthDefsLoaded = false;
  private currentMarker = "";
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
      headless: options.headless ?? true
    };
  }

  async start(): Promise<void> {
    if (this.sclang) return;

    return new Promise((resolve, reject) => {
      const args = ["-i", "mcp"];
      if (this.options.headless) args.push("-D", "-b", "none");

      const env = { ...process.env, SC_SYNTHDEF_DIR: join(this.runtime.scDir, "SCClassLibrary") };

      this.sclang = spawn(this.options.sclangPath, args, {
        env,
        cwd: this.runtime.scDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });

      this.sclang.stdout?.on("data", (data: Buffer) => this.handleStdout(data));
      this.sclang.stderr?.on("data", (data: Buffer) => this.handleStderr(data));
      this.sclang.on("error", (err) => this.handleError(err));
      this.sclang.on("exit", (code) => this.handleExit(code));

      this.sendCode(STARTUP_CODE, "startup");

      const timeout = setTimeout(() => {
        reject(new Error("sclang startup timeout"));
      }, 30000);

      this.once("booted", () => {
        clearTimeout(timeout);
        this.booted = true;
        resolve();
      });
    });
  }

  private handleStdout(data: Buffer): void {
    const text = data.toString("utf-8");
    this.buffer += text;

    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();

      if (trimmed.startsWith(MARKER_PREFIX)) {
        const marker = trimmed;
        const pending = this.pendingEvaluations.get(marker);
        if (pending) {
          const outputLines = this.buffer.split("\n");
          const output = outputLines.slice(0, -1).join("\n");
          this.buffer = outputLines[outputLines.length - 1] || "";

          let returnValue: unknown = null;
          let error: string | null = null;

          const resultMatch = output.match(/^(.+)$/m);
          if (resultMatch?.[1]) {
            try {
              returnValue = JSON.parse(resultMatch[1]);
            } catch {
              returnValue = resultMatch[1];
            }
          }

          const errorMatch = output.match(/^ERROR: (.+)$/m);
          if (errorMatch?.[1]) {
            error = errorMatch[1];
          }

          pending.resolve({ output, error, returnValue, marker });
          this.pendingEvaluations.delete(marker);
        }
        continue;
      }

      if (trimmed.includes("MCP SynthDef library loaded") || trimmed.includes("~mcpReady = true")) {
        this.synthDefsLoaded = true;
      }

      if (trimmed.includes("SC Server booted") && !this.booted) {
        this.emit("booted");
      }

      if (trimmed && !trimmed.startsWith("MCP_MARKER_")) {
        this.emit("log", trimmed);
      }
    }
  }

  private handleStderr(data: Buffer): void {
    const text = data.toString("utf-8");
    this.emit("error", text);
  }

  private handleError(err: Error): void {
    this.emit("error", err.message);
  }

  private handleExit(code: number | null): void {
    this.sclang = null;
    this.booted = false;
    this.emit("exit", code);

    for (const [, pending] of this.pendingEvaluations) {
      pending.reject(new Error(`sclang exited with code ${code}`));
    }
    this.pendingEvaluations.clear();
  }

  private sendCode(code: string, markerSuffix: string): void {
    if (!this.sclang?.stdin?.writable) {
      throw new Error("sclang not running");
    }

    const marker = `${MARKER_PREFIX}${markerSuffix}_${Date.now()}_${++this.evalCount}`;
    this.currentMarker = marker;

    const wrappedCode = `
~mcpPlayCode.value({
${code.split("\n").map(l => "  " + l).join("\n")}
}, "${marker}");
`;

    this.sclang.stdin.write(wrappedCode);
  }

  async evaluate(code: string): Promise<EvaluationResult> {
    if (!this.booted) throw new Error("Session not booted");

    const marker = `${MARKER_PREFIX}eval_${Date.now()}_${++this.evalCount}`;

    return new Promise((resolve, reject) => {
      this.pendingEvaluations.set(marker, { resolve, reject });
      this.sendCode(code, `eval_${this.evalCount}`);

      setTimeout(() => {
        if (this.pendingEvaluations.has(marker)) {
          this.pendingEvaluations.delete(marker);
          reject(new Error("Evaluation timeout"));
        }
      }, 60000);
    });
  }

  async stopAll(): Promise<void> {
    await this.evaluate("CmdPeriod.run; ~mcpLimiter.set(\\gate, 0);");
  }

  async getStatus(): Promise<ServerStatus> {
    const result = await this.evaluate(`
      (
        var status = (
          booted: s.isRunning,
          sampleRate: s.sampleRate,
          blockSize: s.options.blockSize,
          numSynths: s.serverMeter?.peakCPU ?? 0,
          cpuPercent: s.serverMeter?.avgCPU ?? 0,
          peakCpuPercent: s.serverMeter?.peakCPU ?? 0,
          avgCpuPercent: s.serverMeter?.avgCPU ?? 0,
          loadedSynthDefs: SynthDescLib.global.keys.collect(_.asString).sort,
          audioDevice: s.options.device.asString,
          outputBusChannels: s.options.numOutputBusChannels
        );
        status.asJSON
      )
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as ServerStatus;
  }

  async listAudioDevices(): Promise<string[]> {
    const result = await this.evaluate(`
      ServerOptions.outDevices.collect(_.asString).asJSON
    `);

    if (result.error) throw new Error(result.error);
    return result.returnValue as string[];
  }

  async setAudioDevice(deviceName: string): Promise<void> {
    await this.evaluate(`
      s.options.device = "${deviceName}".deviceIndex;
      s.reboot;
      s.waitForBoot;
    `);
  }

  async exportWav(code: string, outputPath: string, duration: number = 30, sampleRate: number = 48000): Promise<string> {
    const nrtCode = `
      Score.recordNRT(
        outputFilePath: "${outputPath}",
        sampleRate: ${sampleRate},
        headerFormat: "wav",
        sampleFormat: "int24",
        duration: ${duration},
        action: {
${code.split("\n").map(l => "          " + l).join("\n")}
        }
      );
    `;

    const result = await this.evaluate(nrtCode);
    if (result.error) throw new Error(result.error);
    return outputPath;
  }

  isRunning(): boolean {
    return this.sclang !== null && this.booted;
  }

  async shutdown(): Promise<void> {
    if (this.sclang) {
      this.sclang.kill("SIGTERM");
      await new Promise(resolve => setTimeout(resolve, 500));
      if (this.sclang && !this.sclang.killed) {
        this.sclang.kill("SIGKILL");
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