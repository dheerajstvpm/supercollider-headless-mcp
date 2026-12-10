import { z } from "zod";
import { existsSync } from "node:fs";
import {
  ensureGlobalSession,
  getGlobalSession,
  escapeSclangString,
  toSclangPath
} from "../engine/scSession.js";
import {
  assertNotSymlink,
  listWorkspaceFiles,
  resolveSafeWorkspacePath
} from "../utils/pathSecurity.js";

const GET_LOGS_SCHEMA = z.object({
  limit: z.number().int().min(1).max(500).optional().default(100).describe("Maximum number of log entries to return"),
  sinceId: z.number().int().min(0).optional().default(0).describe("Only return log entries with id > sinceId"),
  clear: z.boolean().optional().default(false).describe("Clear buffered logs after reading")
});

const ANALYZE_AUDIO_SCHEMA = z.object({
  filePath: z.string().optional().describe("Optional workspace audio file (.wav, .aiff, .caf, .flac) to analyze instead of the live output bus"),
  durationSeconds: z.number().finite().min(0.1).max(10).optional().default(1.0).describe("Measurement window in seconds for live bus analysis"),
  bus: z.number().int().min(0).max(1023).optional().default(0).describe("Starting audio bus index for live bus analysis"),
  channels: z.number().int().min(1).max(128).optional().describe("Number of channels to analyze (defaults to server outputBusChannels)")
});

const CONTROL_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const SET_CONTROL_SCHEMA = z.object({
  targetType: z.enum(["node", "group", "bus", "ndef", "tempo", "limiter"]).describe("Target type to update in real time"),
  target: z.union([z.string(), z.number()]).optional().describe("Node/Group ID, control Bus index, or Ndef symbol name"),
  controls: z.record(z.string(), z.union([z.number().finite(), z.array(z.number().finite()).min(1).max(64)])).optional().describe("Control name -> value map for node, group, or ndef"),
  value: z.union([z.number().finite(), z.array(z.number().finite()).min(1).max(64)]).optional().describe("Value(s) for control bus"),
  bpm: z.number().finite().min(1).max(999).optional().describe("Tempo in BPM when targetType is 'tempo'"),
  enabled: z.boolean().optional().describe("Enable/disable limiter when targetType is 'limiter'"),
  threshold: z.number().finite().min(0.01).max(1.0).optional().describe("Limiter peak threshold (0.01..1.0) when targetType is 'limiter'")
});

const LIST_AUDIO_FILES_SCHEMA = z.object({
  directory: z.string().optional().default(".").describe("Workspace directory to scan for audio samples (.wav, .aiff, .aif, .flac, .ogg)"),
  maxFiles: z.number().int().min(1).max(1000).optional().default(200).describe("Maximum number of files to return")
});

const LOAD_AUDIO_BUFFER_SCHEMA = z.object({
  filePath: z.string().describe("Workspace path to audio file (.wav, .aiff, .aif, .flac, .ogg)"),
  bufferKey: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).optional().describe("Key in ~mcpBuffers (defaults to sanitized filename)"),
  channels: z.array(z.number().int().min(0).max(127)).optional().describe("Optional 0-based channel indices to load via Buffer.readChannel")
});

const LIST_AND_CONFIGURE_MIDI_SCHEMA = z.object({
  connectAllInputs: z.boolean().optional().default(false).describe("Connect all available MIDI input sources via MIDIIn.connectAll"),
  connectInputIndex: z.number().int().min(0).optional().describe("Connect a specific MIDI input source by index"),
  openOutputIndex: z.number().int().min(0).optional().describe("Open a MIDI output destination by index into ~mcpMidiOut[outputKey]"),
  outputKey: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/).optional().default("default").describe("Key name in ~mcpMidiOut for opened MIDI output")
});

export async function getLogs(args: z.infer<typeof GET_LOGS_SCHEMA>) {
  const session = getGlobalSession();
  if (!session || !session.isRunning()) {
    return {
      success: true,
      running: false,
      count: 0,
      latestId: 0,
      entries: []
    };
  }
  const data = session.getLogs({
    limit: args.limit,
    sinceId: args.sinceId,
    clear: args.clear
  });
  return {
    success: true,
    running: true,
    count: data.entries.length,
    latestId: data.latestId,
    entries: data.entries
  };
}

export async function analyzeAudio(args: z.infer<typeof ANALYZE_AUDIO_SCHEMA>) {
  const session = await ensureGlobalSession();

  if (args.filePath) {
    const { fullPath, relativePath } = resolveSafeWorkspacePath(args.filePath, {
      allowedExtensions: [".wav", ".aiff", ".aif", ".caf", ".flac"]
    });
    if (!existsSync(fullPath)) {
      throw new Error(`Audio file not found: ${relativePath}`);
    }
    assertNotSymlink(fullPath);

    const scPath = toSclangPath(fullPath);
    const code = `
      var sf = SoundFile.openRead("${scPath}");
      var chunkFrames = 65536;
      var ch, peak, sumSq, sumVal, clipCount, framesRead, buf, sr, nFrames;
      if (sf.isNil) {
        Error("Failed to open audio file: ${scPath}").throw;
      };
      ch = sf.numChannels;
      sr = sf.sampleRate;
      nFrames = sf.numFrames;
      peak = Array.fill(ch, 0.0);
      sumSq = Array.fill(ch, 0.0);
      sumVal = Array.fill(ch, 0.0);
      clipCount = Array.fill(ch, 0);
      framesRead = 0;

      while { framesRead < nFrames } {
        var toRead = (nFrames - framesRead).min(chunkFrames);
        var arr = FloatArray.newClear(toRead * ch);
        sf.readData(arr);
        toRead.do { |f|
          var base = f * ch;
          ch.do { |c|
            var v = arr[base + c];
            var av = v.abs;
            if (av > peak[c]) { peak[c] = av; };
            if (av >= 0.999) { clipCount[c] = clipCount[c] + 1; };
            sumSq[c] = sumSq[c] + (v * v);
            sumVal[c] = sumVal[c] + v;
          };
        };
        framesRead = framesRead + toRead;
      };
      sf.close;

      (
        mode: "file",
        sampleRate: sr,
        numChannels: ch,
        numFrames: nFrames,
        durationSeconds: if (sr > 0) { nFrames / sr } { 0 },
        peakLinear: peak,
        peakDb: peak.collect({ |p| if (p > 1e-9) { p.ampdb } { -180.0 } }),
        rmsDb: sumSq.collect({ |sq| var r = if (nFrames > 0) { (sq / nFrames).sqrt } { 0.0 }; if (r > 1e-9) { r.ampdb } { -180.0 } }),
        dcOffset: sumVal.collect({ |sv| if (nFrames > 0) { sv / nFrames } { 0.0 } }),
        clippingSamples: clipCount,
        isSilent: peak.every({ |p| p < 1e-5 }),
        isClipping: clipCount.any({ |c| c > 0 })
      );
    `;
    const res = await session.evaluate(code, 120000);
    if (res.error) throw new Error(res.error);
    return {
      success: true,
      filePath: relativePath,
      metrics: res.returnValue
    };
  }

  const dur = args.durationSeconds;
  const bus = args.bus;
  const channels = args.channels ?? session.getOptions().numOutputBusChannels ?? 2;

  const code = `
    var numCh = ${channels};
    var busIdx = ${bus};
    var dur = ${dur};
    var defName = ("mcpAnalyze_" ++ ~mcpEvalCount).asSymbol;
    var peakVals = Array.fill(numCh, 0.0);
    var rmsSum = Array.fill(numCh, 0.0);
    var centSum = 0.0;
    var sampleCount = 0;
    var oscKey = ("mcpAnalyzeOsc_" ++ ~mcpEvalCount).asSymbol;
    var synth;

    SynthDef(defName, {
      var sig = In.ar(busIdx, numCh);
      var trig = Impulse.kr(20);
      var peaks = Peak.kr(sig, trig);
      var rms = RunningSum.rms(sig, (s.sampleRate * 0.05).max(1));
      var mix = Mix.ar(sig.asArray) / numCh.max(1);
      var chain = FFT(LocalBuf(1024), mix);
      var centroid = SpecCentroid.kr(chain);
      SendReply.kr(trig, '/mcp_analyze', peaks ++ rms ++ [centroid]);
    }).add;
    s.sync;

    OSCdef(oscKey, { |msg|
      var vals = msg[3..];
      if (vals.size >= (numCh * 2 + 1)) {
        numCh.do { |c|
          var p = vals[c].abs;
          var r = vals[numCh + c];
          if (p > peakVals[c]) { peakVals[c] = p; };
          rmsSum[c] = rmsSum[c] + (r * r);
        };
        centSum = centSum + vals[numCh * 2];
        sampleCount = sampleCount + 1;
      };
    }, '/mcp_analyze');

    synth = Synth(defName, nil, RootNode(s), \\addToTail);
    s.sync;
    dur.wait;
    try { synth.free; } {};
    OSCdef(oscKey).free;
    s.sendMsg(\\d_free, defName);
    SynthDescLib.global.removeAt(defName);
    s.sync;

    (
      mode: "live_bus",
      bus: busIdx,
      numChannels: numCh,
      durationSeconds: dur,
      framesSampled: sampleCount,
      peakLinear: peakVals,
      peakDb: peakVals.collect({ |p| if (p > 1e-9) { p.ampdb } { -180.0 } }),
      rmsDb: rmsSum.collect({ |sq| var r = if (sampleCount > 0) { (sq / sampleCount).sqrt } { 0.0 }; if (r > 1e-9) { r.ampdb } { -180.0 } }),
      spectralCentroidHz: if (sampleCount > 0) { centSum / sampleCount } { 0.0 },
      isSilent: peakVals.every({ |p| p < 1e-5 }),
      isClipping: peakVals.any({ |p| p >= 0.999 })
    );
  `;

  const timeoutMs = Math.max(30000, Math.ceil((dur + 15) * 1000));
  const res = await session.evaluate(code, timeoutMs);
  if (res.error) throw new Error(res.error);
  return {
    success: true,
    metrics: res.returnValue
  };
}

function formatScControlValue(val: number | number[]): string {
  if (Array.isArray(val)) {
    return `[${val.join(", ")}]`;
  }
  return String(val);
}

export async function setControl(args: z.infer<typeof SET_CONTROL_SCHEMA>) {
  const session = await ensureGlobalSession();

  if (args.targetType === "limiter") {
    const enabled = args.enabled ?? true;
    const threshold = args.threshold ?? 0.95;
    const res = await session.setLimiter(enabled, threshold);
    return { success: true, targetType: "limiter", ...res };
  }

  if (args.targetType === "tempo") {
    if (args.bpm === undefined) {
      throw new Error("'bpm' is required when targetType is 'tempo'.");
    }
    const bps = args.bpm / 60;
    const res = await session.evaluate(`TempoClock.default.tempo = ${bps}; (bpm: TempoClock.default.tempo * 60, bps: TempoClock.default.tempo);`);
    if (res.error) throw new Error(res.error);
    return { success: true, targetType: "tempo", result: res.returnValue };
  }

  if (args.targetType === "bus") {
    const busIdx = typeof args.target === "number" ? Math.trunc(args.target) : Number.parseInt(String(args.target ?? ""), 10);
    if (!Number.isFinite(busIdx) || busIdx < 0 || busIdx >= 4096) {
      throw new Error("Invalid control bus index (expected 0..4095).");
    }
    if (args.value === undefined) {
      throw new Error("'value' is required when targetType is 'bus'.");
    }
    const vals = Array.isArray(args.value) ? args.value : [args.value];
    const code = `s.sendMsg(\\c_setn, ${busIdx}, ${vals.length}, ${vals.join(", ")}); (bus: ${busIdx}, values: [${vals.join(", ")}]);`;
    const res = await session.evaluate(code);
    if (res.error) throw new Error(res.error);
    return { success: true, targetType: "bus", result: res.returnValue };
  }

  if (!args.controls || Object.keys(args.controls).length === 0) {
    throw new Error("'controls' map is required for node, group, and ndef targets.");
  }

  const pairs: string[] = [];
  for (const [key, value] of Object.entries(args.controls)) {
    if (!CONTROL_KEY_REGEX.test(key)) {
      throw new Error(`Invalid control parameter name '${key}'.`);
    }
    pairs.push(`\\${key}, ${formatScControlValue(value)}`);
  }

  if (args.targetType === "ndef") {
    const name = String(args.target ?? "").trim();
    if (!CONTROL_KEY_REGEX.test(name)) {
      throw new Error(`Invalid Ndef name '${name}'.`);
    }
    const code = `Ndef(\\${name}).set(${pairs.join(", ")}); (ndef: "${name}", updated: true);`;
    const res = await session.evaluate(code);
    if (res.error) throw new Error(res.error);
    return { success: true, targetType: "ndef", result: res.returnValue };
  }

  // node or group
  const id = typeof args.target === "number" ? Math.trunc(args.target) : Number.parseInt(String(args.target ?? ""), 10);
  if (!Number.isFinite(id) || id < 0) {
    throw new Error(`Invalid ${args.targetType} ID '${args.target}'.`);
  }
  const code = `s.sendMsg(\\n_set, ${id}, ${pairs.join(", ")}); (id: ${id}, updated: true);`;
  const res = await session.evaluate(code);
  if (res.error) throw new Error(res.error);
  return { success: true, targetType: args.targetType, result: res.returnValue };
}

export async function listAudioFiles(args: z.infer<typeof LIST_AUDIO_FILES_SCHEMA>) {
  const files = listWorkspaceFiles(args.directory, undefined, args.maxFiles);
  return {
    success: true,
    directory: args.directory,
    count: files.length,
    files: files.map(f => ({
      relativePath: f.relativePath,
      sizeBytes: f.sizeBytes,
      extension: f.extension
    }))
  };
}

export async function loadAudioBuffer(args: z.infer<typeof LOAD_AUDIO_BUFFER_SCHEMA>) {
  const session = await ensureGlobalSession();
  const { fullPath, relativePath } = resolveSafeWorkspacePath(args.filePath, {
    allowedExtensions: [".wav", ".aiff", ".aif", ".flac", ".ogg"]
  });
  if (!existsSync(fullPath)) {
    throw new Error(`Audio file not found: ${relativePath}`);
  }
  assertNotSymlink(fullPath);

  const rawBase = relativePath.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");
  const key = args.bufferKey ?? (/^[a-zA-Z_]/.test(rawBase) ? rawBase : `buf_${rawBase}`);
  const scPath = toSclangPath(fullPath);

  const readExpr = args.channels && args.channels.length > 0
    ? `Buffer.readChannel(s, "${scPath}", channels: [${args.channels.join(", ")}], action: { |b| cond.unhang })`
    : `Buffer.read(s, "${scPath}", action: { |b| cond.unhang })`;

  const code = `
    var cond = Condition.new;
    var oldBuf = ~mcpBuffers[\\${key}];
    var buf;
    if (oldBuf.notNil) {
      if (~mcpAuthorizedBufferPaths.notNil) { ~mcpAuthorizedBufferPaths.removeAt(oldBuf.bufnum); };
      try { oldBuf.free; } {};
    };
    buf = ${readExpr};
    cond.hang;
    ~mcpBuffers[\\${key}] = buf;
    if (~mcpAuthorizedBufferPaths.isNil) { ~mcpAuthorizedBufferPaths = IdentityDictionary.new; };
    ~mcpAuthorizedBufferPaths[buf.bufnum] = "${scPath}";
    (
      key: "${key}",
      expr: "~mcpBuffers[\\\\${key}]",
      bufnum: buf.bufnum,
      numFrames: buf.numFrames,
      numChannels: buf.numChannels,
      sampleRate: buf.sampleRate,
      durationSeconds: if (buf.sampleRate > 0) { buf.numFrames / buf.sampleRate } { 0 }
    );
  `;

  const res = await session.evaluate(code);
  if (res.error) throw new Error(res.error);
  return {
    success: true,
    filePath: relativePath,
    buffer: res.returnValue
  };
}

export async function listAndConfigureMidi(args: z.infer<typeof LIST_AND_CONFIGURE_MIDI_SCHEMA>) {
  const session = await ensureGlobalSession();
  const lines: string[] = [
    `if (MIDIClient.initialized.not) { MIDIClient.init; };`
  ];

  if (args.connectAllInputs) {
    lines.push(`MIDIIn.connectAll;`);
  } else if (args.connectInputIndex !== undefined) {
    lines.push(`MIDIIn.connect(0, MIDIClient.sources[${args.connectInputIndex}]);`);
  }

  if (args.openOutputIndex !== undefined) {
    const key = escapeSclangString(args.outputKey);
    lines.push(`~mcpMidiOut[\\${key}] = MIDIOut(${args.openOutputIndex});`);
  }

  lines.push(`
    (
      initialized: MIDIClient.initialized,
      sources: MIDIClient.sources.collect({ |ep, i| (index: i, device: ep.device, name: ep.name, uid: ep.uid) }),
      destinations: MIDIClient.destinations.collect({ |ep, i| (index: i, device: ep.device, name: ep.name, uid: ep.uid) }),
      openedOutputs: ~mcpMidiOut.keys.asArray.collect(_.asString).sort
    );
  `);

  const res = await session.evaluate(lines.join("\n"));
  if (res.error) throw new Error(res.error);
  return {
    success: true,
    midi: res.returnValue
  };
}

export const OBSERVABILITY_TOOLS = [
  {
    name: "get_logs",
    description: "Read buffered asynchronous sclang/scsynth stdout & stderr logs emitted between tool calls (e.g., Poll.kr output, late warnings, alloc failed errors, OSCdef prints).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max log entries to return", default: 100 },
        sinceId: { type: "number", description: "Return entries with id > sinceId", default: 0 },
        clear: { type: "boolean", description: "Clear buffered logs after reading", default: false }
      },
      required: []
    }
  },
  {
    name: "analyze_audio",
    description: "Measure audio levels and spectrum — either on a workspace audio file (.wav/.aiff/.caf/.flac) or live on an output bus (peak dBFS, RMS dBFS, DC offset, clipping, silence, spectral centroid).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Optional workspace audio file to analyze instead of live output bus" },
        durationSeconds: { type: "number", description: "Window duration in seconds for live bus measurement", default: 1.0 },
        bus: { type: "number", description: "Starting audio bus index for live bus analysis", default: 0 },
        channels: { type: "number", description: "Channel count to analyze (defaults to server outputBusChannels)" }
      },
      required: []
    }
  },
  {
    name: "set_control",
    description: "Update synthesis parameters in real time without rewriting .scd files — supports Synth nodes, Groups, Control Buses, Ndefs, TempoClock BPM, and the master limiter.",
    inputSchema: {
      type: "object",
      properties: {
        targetType: { type: "string", enum: ["node", "group", "bus", "ndef", "tempo", "limiter"], description: "Target type" },
        target: { type: ["string", "number"], description: "Node/Group ID, Bus index, or Ndef name" },
        controls: { type: "object", description: "Parameter name -> number or array map (for node, group, ndef)" },
        value: { type: ["number", "array"], description: "Value(s) for control bus" },
        bpm: { type: "number", description: "Tempo in BPM (for targetType='tempo')" },
        enabled: { type: "boolean", description: "Enable/disable limiter (for targetType='limiter')" },
        threshold: { type: "number", description: "Limiter threshold 0.01..1.0 (for targetType='limiter')" }
      },
      required: ["targetType"]
    }
  },
  {
    name: "list_audio_files",
    description: "Safely list audio sample files (.wav, .aiff, .aif, .flac, .ogg) inside a workspace directory without needing PathName.",
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Workspace subdirectory to scan", default: "." },
        maxFiles: { type: "number", description: "Maximum number of files to return", default: 200 }
      },
      required: []
    }
  },
  {
    name: "load_audio_buffer",
    description: "Safely load a workspace audio sample into a SuperCollider Buffer stored in ~mcpBuffers[\\key] (usable by SynthDefs/Pbinds and NRT export).",
    inputSchema: {
      type: "object",
      properties: {
        filePath: { type: "string", description: "Workspace audio file path" },
        bufferKey: { type: "string", description: "Key name in ~mcpBuffers (defaults to sanitized filename)" },
        channels: { type: "array", items: { type: "number" }, description: "Optional 0-based channel indices to read" }
      },
      required: ["filePath"]
    }
  },
  {
    name: "list_and_configure_midi",
    description: "Initialize MIDIClient, list MIDI input sources and output destinations, and optionally connect inputs or open a MIDIOut stored in ~mcpMidiOut.",
    inputSchema: {
      type: "object",
      properties: {
        connectAllInputs: { type: "boolean", description: "Connect all MIDI input sources", default: false },
        connectInputIndex: { type: "number", description: "Connect a specific MIDI source index" },
        openOutputIndex: { type: "number", description: "Open a MIDI output destination index into ~mcpMidiOut" },
        outputKey: { type: "string", description: "Key name in ~mcpMidiOut", default: "default" }
      },
      required: []
    }
  }
];

export const OBSERVABILITY_SCHEMAS = {
  GET_LOGS_SCHEMA,
  ANALYZE_AUDIO_SCHEMA,
  SET_CONTROL_SCHEMA,
  LIST_AUDIO_FILES_SCHEMA,
  LOAD_AUDIO_BUFFER_SCHEMA,
  LIST_AND_CONFIGURE_MIDI_SCHEMA
};
