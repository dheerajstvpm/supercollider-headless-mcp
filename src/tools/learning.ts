import { z } from "zod";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { getGlobalSession } from "../engine/scSession.js";
import { getHelpSourceDir } from "../runtime/provisioner.js";

export const LEARNING_TOPICS = [
  "overview",
  "fundamentals",
  "synthesis",
  "patterns",
  "effects_routing",
  "sampling",
  "spatial",
  "live_coding",
  "sound_recipes"
] as const;

export type LearningTopic = (typeof LEARNING_TOPICS)[number];

const LEARN_SUPERCOLLIDER_SCHEMA = z.object({
  topic: z
    .enum(LEARNING_TOPICS)
    .optional()
    .default("overview")
    .describe("Curriculum topic or 'sound_recipes' for ready-to-tweak synthesis & composition blueprints"),
  goal: z
    .string()
    .optional()
    .describe("Optional sound/music goal to search for (e.g., 'FM bell', 'acid bass', 'granular', 'reverb', 'polyrhythm', 'spatial')")
});

interface LessonModule {
  id: Exclude<LearningTopic, "overview">;
  title: string;
  level: "beginner" | "intermediate" | "advanced";
  summary: string;
  keyConcepts: string[];
  classesToInspect: string[];
  docsToLookup: string[];
  runnableExample: {
    filename: string;
    description: string;
    code: string;
  };
  tryNext: string[];
}

interface SoundRecipe {
  name: string;
  tags: string[];
  concept: string;
  code: string;
  tweakableParams: string[];
}

const LESSONS: LessonModule[] = [
  {
    id: "fundamentals",
    title: "1. SuperCollider Fundamentals (sclang vs scsynth, UGens, Envelopes & Safety)",
    level: "beginner",
    summary:
      "SuperCollider separates the language/sequencer (sclang) from the audio engine (scsynth/supernova). You compile reusable instrument blueprints called SynthDefs and trigger instances (Synths) or patterns (Pbind/Pdef).",
    keyConcepts: [
      "Audio rate (.ar) produces audio signals; control rate (.kr) modulates parameters efficiently.",
      "Always wrap SynthDefs with EnvGen(..., doneAction: 2) so finished notes free themselves instead of leaking CPU.",
      "Always call `s.sync;` after `.add` before playing patterns so scsynth finishes compiling the SynthDef.",
      "Use `LeakDC.ar` before `Out.ar` to remove DC offset, and `Pan2.ar(sig, pan, amp)` for stereo placement.",
      "Array expansion `[freq, freq * 1.005]` automatically creates stereo/multichannel detuned voices!"
    ],
    classesToInspect: ["SinOsc", "Env", "EnvGen", "RLPF", "Pan2", "SynthDef"],
    docsToLookup: [
      "Tutorials/Getting-Started/00-Getting-Started-With-SC",
      "Guides/Tour_of_UGens",
      "Classes/SynthDef"
    ],
    runnableExample: {
      filename: "learn/01_fundamentals.scd",
      description: "A simple detuned subtractive pluck with an ADSR envelope and resonant low-pass filter.",
      code: `s.sync;
SynthDef(\\firstSynth, { |out=0, freq=220, amp=0.3, gate=1, cutoff=1400, rq=0.35, pan=0|
  var osc = Saw.ar([freq, freq * 1.006]);
  var env = EnvGen.kr(Env.adsr(0.01, 0.25, 0.4, 0.6), gate, doneAction: 2);
  var filt = RLPF.ar(osc, cutoff * (0.5 + env), rq);
  Out.ar(out, Pan2.ar(LeakDC.ar(filt), pan, amp * env));
}).add;
s.sync;

Pdef(\\lesson1, Pbind(
  \\instrument, \\firstSynth,
  \\degree, Pseq([0, 2, 4, 7, 4, 2], inf),
  \\octave, 4,
  \\dur, 0.25,
  \\cutoff, Pwhite(800, 2600),
  \\amp, 0.25
)).play;`
    },
    tryNext: [
      "Change `Saw.ar` to `Pulse.ar([freq, freq * 1.006], 0.3)` using `update_scd_file` and listen to the hollower timbre.",
      "Call `set_control` with `targetType: 'tempo', bpm: 140` to speed up the pattern live.",
      "Call `analyze_audio` to inspect the live peak/RMS levels and spectral centroid."
    ]
  },
  {
    id: "synthesis",
    title: "2. Synthesis Techniques (Subtractive, FM, Additive, Physical & Granular)",
    level: "intermediate",
    summary:
      "Every classic and experimental timbre can be built by combining oscillators, modulators, delays, and grain triggers inside a SynthDef.",
    keyConcepts: [
      "Subtractive: rich waveform (Saw, Pulse, Blip) -> resonant filter (RLPF, RHPF, BPF, MoogFF).",
      "FM / Phase Modulation: modulator SinOsc scales carrier frequency: `SinOsc.ar(freq + (mod * index * freq))`.",
      "Additive: sum harmonic partials (`Mix.fill(8, { |i| SinOsc.ar(freq * (i + 1)) / (i + 1) })`).",
      "Physical modeling (Karplus-Strong): noise burst into `CombL` or `Pluck` with short delay `1 / freq`.",
      "Granular: `GrainSin.ar` / `GrainBuf.ar` triggered by `Impulse.kr` or `Dust.kr` for shimmering clouds."
    ],
    classesToInspect: ["MoogFF", "Pluck", "GrainSin", "Blip", "Dust", "PMOsc"],
    docsToLookup: ["Guides/Tour_of_UGens", "Classes/PMOsc", "Classes/GrainSin"],
    runnableExample: {
      filename: "learn/02_fm_synthesis.scd",
      description: "2-operator FM bell/marimba synth whose harmonicity (ratio) and brightness (index) evolve over each note.",
      code: `s.sync;
SynthDef(\\fmBell, { |out=0, freq=440, amp=0.3, ratio=2.0, index=4.0, decay=1.8, pan=0|
  var env = EnvGen.kr(Env.perc(0.003, decay, 1, -5), doneAction: 2);
  var modEnv = EnvGen.kr(Env.perc(0.001, decay * 0.6, 1, -6));
  var mod = SinOsc.ar(freq * ratio) * (freq * ratio * index * modEnv);
  var car = SinOsc.ar(freq + mod);
  Out.ar(out, Pan2.ar(LeakDC.ar(car), pan, amp * env));
}).add;
s.sync;

Pdef(\\fmLesson, Pbind(
  \\instrument, \\fmBell,
  \\scale, Scale.minorPentatonic,
  \\degree, Pseq([0, 2, 4, 5, 7, 4, 2, 1], inf),
  \\octave, Prand([4, 5, 6], inf),
  \\ratio, Pseq([2.0, 3.0, 1.414, 2.5], inf),
  \\index, Pwhite(1.5, 6.0),
  \\dur, Pseq([0.25, 0.25, 0.5, 0.25], inf),
  \\amp, 0.25
)).play;`
    },
    tryNext: [
      "Try non-integer `ratio` values like `1.414` or `2.73` for metallic/inharmonic bell timbres.",
      "Inspect `MoogFF` and `GrainSin` with `inspect_sc_class` and build a granular pad."
    ]
  },
  {
    id: "patterns",
    title: "3. Algorithmic Composition & Patterns (Pbind, Pdef, Scales, Polyrhythms)",
    level: "beginner",
    summary:
      "Patterns generate streams of musical events (pitch, rhythm, timbre, dynamics). Wrapping them in `Pdef(\\name, ...)` enables seamless hot-swapping without audio dropouts.",
    keyConcepts: [
      "Pitch hierarchy: `\\scale` (e.g. `Scale.dorian`), `\\degree`, `\\octave`, `\\ctranspose`, or `\\midinote` / `\\freq`.",
      "Generators: `Pseq` (loop sequence), `Prand` (random pick), `Pxrand` (no immediate repeat), `Pwrand` (weighted), `Pwhite` (uniform), `Pbrown` (smooth random walk).",
      "Use `\\degree, Rest()` or `Rest(0.5)` in `\\dur` for musical rests.",
      "`Pmono` keeps a single synth alive and slides parameters smoothly (great for 303 basslines/leads).",
      "`Ppar` runs multiple patterns simultaneously; `Pdef(\\x, ...)` hot-swaps live when re-evaluated."
    ],
    classesToInspect: ["Pbind", "Pdef", "Pmono", "Ppar", "Scale", "Pwrand"],
    docsToLookup: [
      "Tutorials/A-Practical-Guide/PG_01_Introduction",
      "Tutorials/A-Practical-Guide/PG_03_What_Is_Pbind",
      "Classes/Scale"
    ],
    runnableExample: {
      filename: "learn/03_patterns_polyrhythm.scd",
      description: "Layered polymetric groove using built-in SynthDefs (\\subBass, \\pluckSynth, \\kick, \\hihat) in Dorian mode.",
      code: `s.sync;
TempoClock.default.tempo = 115 / 60;

Pdef(\\grooveBass, Pbind(
  \\instrument, \\subBass,
  \\scale, Scale.dorian,
  \\degree, Pseq([0, 0, Rest(), 3, 5, Rest(), 4, 2], inf),
  \\octave, 3,
  \\dur, 0.25,
  \\drive, 0.5,
  \\amp, 0.4
));

Pdef(\\polyPluck, Pbind(
  \\instrument, \\pluckSynth,
  \\scale, Scale.dorian,
  \\degree, Pseq([0, 2, 4, 6, 7], inf),
  \\octave, 5,
  \\dur, Pseq([0.5, 0.25, 0.5], inf), // 3-step rhythm over 4/4 bass
  \\coef, 0.96,
  \\amp, 0.25
));

Pdef(\\grooveDrums, Ppar([
  Pbind(\\instrument, \\kick, \\dur, 1, \\amp, 0.7),
  Pbind(\\instrument, \\hihat, \\dur, 0.25, \\open, Pseq([0, 0, 0.15, 0], inf), \\amp, Pwhite(0.12, 0.28))
]));

Pdef(\\lessonPatterns, Ppar([Pdef(\\grooveBass), Pdef(\\polyPluck), Pdef(\\grooveDrums)])).play;`
    },
    tryNext: [
      "Run `inspect_sc_class('Scale')` or evaluate `Scale.names.postln` + `get_logs` to see all built-in scales.",
      "Hot-swap `Scale.dorian` to `Scale.hijaz` or `Scale.whole` via `update_scd_file` while it plays!"
    ]
  },
  {
    id: "effects_routing",
    title: "4. Audio Buses, Groups & FX Chains (Reverb, Delay, Sidechain/Send FX)",
    level: "intermediate",
    summary:
      "Route dry synths into private audio buses (`Bus.audio`) and process them through persistent FX synths placed at the tail of the node tree (`\\addToTail`).",
    keyConcepts: [
      "`Bus.audio(s, 2)` allocates an internal stereo FX bus separate from hardware outputs 0..1.",
      "Order of execution matters: source synths must run BEFORE FX synths, so put FX on `addAction: \\addToTail` (or a dedicated FX `Group`).",
      "Use `FreeVerb2.ar` for stereo reverb and `CombL.ar` / `AllpassC.ar` for dub delays.",
      "In `Pbind`, pass `\\out, ~fxBus` to route all notes into your FX processor."
    ],
    classesToInspect: ["Bus", "Group", "In", "FreeVerb2", "CombL", "ReplaceOut"],
    docsToLookup: ["Guides/Order-of-execution", "Classes/Bus", "Classes/FreeVerb2"],
    runnableExample: {
      filename: "learn/04_fx_routing.scd",
      description: "Send/insert stereo dub delay + reverb bus receiving a sparse pluck pattern.",
      code: `s.sync;
~fxBus = Bus.audio(s, 2);

SynthDef(\\dubVerb, { |out=0, inBus=0, delayTime=0.375, decay=3.5, room=0.75, mix=0.45|
  var dry = In.ar(inBus, 2);
  var delayed = CombL.ar(dry, 2.0, delayTime, decay);
  var wet = FreeVerb2.ar(delayed[0] + dry[0], delayed[1] + dry[1], mix, room, 0.4);
  Out.ar(out, LeakDC.ar(wet));
}).add;
s.sync;

~fxSynth = Synth(\\dubVerb, [\\out, 0, \\inBus, ~fxBus], s, \\addToTail);

Pdef(\\dubPlucks, Pbind(
  \\instrument, \\pluckSynth,
  \\out, ~fxBus,
  \\scale, Scale.minor,
  \\degree, Prand([0, 2, 4, 6, 7], inf),
  \\octave, 5,
  \\dur, Prand([0.5, 1.0, 1.5], inf),
  \\amp, 0.35
)).play;`
    },
    tryNext: [
      "Tweak the live FX synth directly without stopping the pattern using `set_control` on `~fxSynth.nodeID` (e.g., `controls: { mix: 0.8, room: 0.95 }`)."
    ]
  },
  {
    id: "sampling",
    title: "5. Audio Sampling & Buffer Manipulation (Workspace Samples, Chopping, Granular)",
    level: "intermediate",
    summary:
      "In this sandboxed MCP, instead of `PathName` or `File`, place `.wav`/`.aiff`/`.flac` files inside your workspace, discover them with `list_audio_files`, and load them via `load_audio_buffer` into `~mcpBuffers[\\key]`.",
    keyConcepts: [
      "Use `list_audio_files` -> `load_audio_buffer` to safely populate `~mcpBuffers[\\mySample]`.",
      "`PlayBuf.ar` plays samples at arbitrary `rate` (negative rate plays backwards!) and `startPos` (great for beat-slicing!).",
      "`GrainBuf.ar` turns any loaded mono buffer into a granular synthesizer with independent pitch (`rate`), position (`pos` 0..1), and grain density.",
      "Loaded buffers with file paths are automatically included when rendering offline via `export_scd_to_wav` NRT!"
    ],
    classesToInspect: ["Buffer", "PlayBuf", "BufRd", "GrainBuf", "BufFrames"],
    docsToLookup: ["Classes/PlayBuf", "Classes/GrainBuf", "Classes/Buffer"],
    runnableExample: {
      filename: "learn/05_buffer_synth.scd",
      description: "Self-contained wavetable/buffer synth (generates a harmonic buffer in-memory with Signal/Buffer.loadCollection so it runs even with zero sample files).",
      code: `s.sync;
~waveBuf = Buffer.alloc(s, 1024, 1);
~waveBuf.sine1([1, 0.5, 0.25, 0.15, 0.1], true, true, true);
s.sync;

SynthDef(\\waveOsc, { |out=0, buf=0, freq=110, amp=0.3, gate=1, pan=0|
  var env = EnvGen.kr(Env.adsr(0.1, 0.3, 0.7, 0.8), gate, doneAction: 2);
  var sig = Osc.ar(buf, [freq, freq * 1.004]);
  sig = RLPF.ar(sig, freq * 6 * (0.3 + env), 0.4);
  Out.ar(out, Pan2.ar(LeakDC.ar(sig), pan, amp * env));
}).add;
s.sync;

Pdef(\\waveLesson, Pbind(
  \\instrument, \\waveOsc,
  \\buf, ~waveBuf,
  \\degree, Pseq([0, 4, 7, 5], inf),
  \\octave, 3,
  \\dur, 1.0,
  \\amp, 0.3
)).play;`
    },
    tryNext: [
      "Drop a `.wav` file into your workspace, call `list_audio_files`, then `load_audio_buffer`, and swap `Osc.ar` for `PlayBuf.ar(1, ~mcpBuffers[\\yourKey], BufRateScale.kr(buf) * rate, loop: 1)`."
    ]
  },
  {
    id: "spatial",
    title: "6. Spatial & Multichannel Audio (PanAz, SplayAz, Quad/5.1/8-Ch)",
    level: "advanced",
    summary:
      "SuperCollider treats multichannel audio natively. Reconfigure the server for 4, 8, or more output channels via `setup_engine({ numOutputBusChannels: 8 })` and pan across speaker rings or export multichannel WAVs.",
    keyConcepts: [
      "Call `setup_engine` with `numOutputBusChannels: 4` (quad) or `8` (octophonic) and `memSize: 131072`.",
      "`PanAz.ar(numChans, sig, pos, level, width)` pans a mono source smoothly around a speaker ring (`pos` from `-1` to `+1`).",
      "`SplayAz.ar(numChans, sigArray)` spreads an array of voices evenly across N channels.",
      "`export_scd_to_wav` supports `channels: 4` / `8` and `headerFormat: 'wav' | 'aiff' | 'caf'`."
    ],
    classesToInspect: ["PanAz", "Splay", "SplayAz", "Mix"],
    docsToLookup: ["Guides/Multichannel-Expansion", "Classes/PanAz", "Classes/Splay"],
    runnableExample: {
      filename: "learn/06_spatial_splay.scd",
      description: "5-voice detuned chord spread across stereo with Splay (or change Pan2/Splay to SplayAz.ar(4, ...) after booting 4 channels).",
      code: `s.sync;
SynthDef(\\wideChord, { |out=0, freq=220, amp=0.25, gate=1, spread=0.8|
  var env = EnvGen.kr(Env.adsr(0.8, 0.4, 0.8, 2.0), gate, doneAction: 2);
  var freqs = freq * [1, 1.003, 1.5, 2.005, 0.5];
  var voices = Saw.ar(freqs) * [0.3, 0.25, 0.2, 0.15, 0.3];
  var filt = RLPF.ar(voices, LFNoise1.kr(0.4).exprange(500, 2800), 0.35);
  var sig = Splay.ar(filt, spread, amp * env);
  Out.ar(out, LeakDC.ar(sig));
}).add;
s.sync;

Pdef(\\spatialPad, Pbind(
  \\instrument, \\wideChord,
  \\degree, Pseq([[0, 2, 4, 6], [3, 5, 7, 9], [4, 6, 8, 11]], inf),
  \\octave, 4,
  \\dur, 4.0,
  \\amp, 0.22
)).play;`
    },
    tryNext: [
      "Call `setup_engine({ numOutputBusChannels: 4 })`, replace `Splay.ar` with `SplayAz.ar(4, filt, spread, amp * env)`, and export a 4-channel WAV with `export_scd_to_wav({ ..., channels: 4 })`."
    ]
  },
  {
    id: "live_coding",
    title: "7. Live Coding, Debugging & Real-Time Control (Ndef, Pdef, set_control, get_logs)",
    level: "intermediate",
    summary:
      "Iterate on music without stopping playback using `Pdef` hot-swapping, `Ndef` continuous proxies, `set_control` parameter tweaks, `Poll.kr` + `get_logs`, and `analyze_audio`.",
    keyConcepts: [
      "`Ndef(\\name, { ... }).play` creates a live-replaceable continuous synth/effect node (`Ndef(\\name).fadeTime = 2;` crossfades edits!).",
      "Use `set_control` to tweak an `Ndef`, `node`, `bus`, `TempoClock` BPM, or the master limiter without editing files.",
      "Use `Poll.kr(Impulse.kr(2), val, \"label\")` and call `get_logs` to inspect live synth values.",
      "Use `// @include \"01_synths.scd\"` to keep SynthDefs and patterns in separate modular files."
    ],
    classesToInspect: ["Ndef", "Tdef", "Poll", "Pdef", "TempoClock"],
    docsToLookup: ["Classes/Ndef", "Classes/Pdef", "Classes/Poll"],
    runnableExample: {
      filename: "learn/07_ndef_live.scd",
      description: "Crossfading Ndef texture whose filter cutoff and rate can be tweaked live via `set_control`.",
      code: `s.sync;
Ndef(\\ambientTex).fadeTime = 2.0;
Ndef(\\ambientTex, { |freq=110, cutoff=900, modRate=0.3, amp=0.25|
  var sig = Saw.ar([freq, freq * 1.004, freq * 1.5]) * 0.35;
  var lfo = SinOsc.kr(modRate).exprange(0.5, 2.2);
  sig = MoogFF.ar(sig, (cutoff * lfo).clip(80, 14000), 2.2);
  Splay.ar(LeakDC.ar(sig), 0.7, amp);
}).play;`
    },
    tryNext: [
      "Call `set_control({ targetType: 'ndef', target: 'ambientTex', controls: { cutoff: 2400, modRate: 1.5 } })` while it plays!",
      "Call `stop_all` when finished."
    ]
  }
];

const SOUND_RECIPES: SoundRecipe[] = [
  {
    name: "303 Resonant Acid Bass (Pmono)",
    tags: ["bass", "acid", "303", "techno", "subtractive", "pmono"],
    concept: "A monophonic Saw/Pulse oscillator through a snappy resonant MoogFF filter driven by Pmono.",
    tweakableParams: ["cutoff", "res", "envAmt", "dur"],
    code: `s.sync;
SynthDef(\\acid303, { |out=0, freq=55, amp=0.4, gate=1, cutoff=400, res=2.8, envAmt=2200, decay=0.22|
  var osc = Saw.ar(freq);
  var fEnv = EnvGen.kr(Env.perc(0.003, decay, 1, -4));
  var aEnv = EnvGen.kr(Env.adsr(0.005, 0.1, 0.7, 0.08), gate, doneAction: 2);
  var sig = MoogFF.ar(osc, (cutoff + (fEnv * envAmt)).clip(60, 16000), res);
  sig = (sig * 1.6).tanh;
  Out.ar(out, Pan2.ar(LeakDC.ar(sig), 0, amp * aEnv));
}).add;
s.sync;

Pdef(\\acidLine, Pmono(
  \\acid303,
  \\scale, Scale.minor,
  \\degree, Pseq([0, 0, 7, 0, 3, 5, 0, -1], inf),
  \\octave, 2,
  \\dur, 0.25,
  \\cutoff, Pseq([300, 500, 900, 350], inf),
  \\res, 2.9,
  \\amp, 0.4
)).play;`
  },
  {
    name: "Shimmering Granular Cloud",
    tags: ["granular", "pad", "ambient", "texture", "grainsin", "cloud"],
    concept: "GrainSin triggered stochastically by Dust.kr with randomized pitch ratios and stereo panning.",
    tweakableParams: ["density", "grainDur", "freq", "spread"],
    code: `s.sync;
SynthDef(\\grainCloud, { |out=0, freq=220, density=18, grainDur=0.25, amp=0.25, gate=1|
  var env = EnvGen.kr(Env.adsr(1.5, 0.5, 0.85, 2.5), gate, doneAction: 2);
  var trig = Dust.kr(density);
  var ratio = TChoose.kr(trig, [0.5, 1.0, 1.5, 2.0, 3.0]);
  var pan = TRand.kr(-0.85, 0.85, trig);
  var sig = GrainSin.ar(2, trig, grainDur, freq * ratio, pan, maxGrains: 64);
  sig = FreeVerb2.ar(sig[0], sig[1], 0.55, 0.85, 0.3);
  Out.ar(out, LeakDC.ar(sig) * amp * env);
}).add;
s.sync;

Pdef(\\cloudPad, Pbind(
  \\instrument, \\grainCloud,
  \\degree, Pseq([0, 2, 4, 5], inf),
  \\octave, 4,
  \\dur, 4.0,
  \\density, 22,
  \\amp, 0.3
)).play;`
  },
  {
    name: "Karplus-Strong Plucked String",
    tags: ["pluck", "guitar", "harp", "physical", "karplus", "string"],
    concept: "Exciting a tuned delay line (Pluck) with PinkNoise for realistic acoustic string decay.",
    tweakableParams: ["coef", "decaytime", "freq"],
    code: `s.sync;
SynthDef(\\acousticPluck, { |out=0, freq=330, amp=0.45, decay=3.0, coef=0.35, pan=0|
  var exciter = PinkNoise.ar(EnvGen.kr(Env.perc(0.001, 0.015)));
  var sig = Pluck.ar(exciter, Impulse.kr(0), 0.1, 1 / freq, decay, coef);
  DetectSilence.ar(sig, 0.0005, 0.1, doneAction: 2);
  Out.ar(out, Pan2.ar(LeakDC.ar(sig), pan, amp));
}).add;
s.sync;

Pdef(\\harpArp, Pbind(
  \\instrument, \\acousticPluck,
  \\scale, Scale.lydian,
  \\degree, Pseq([0, 2, 4, 6, 7, 6, 4, 2], inf),
  \\octave, 4,
  \\dur, 0.2,
  \\coef, Pwhite(0.15, 0.45),
  \\pan, Pwhite(-0.6, 0.6),
  \\amp, 0.4
)).play;`
  },
  {
    name: "Lush Supersaw Detuned Pad",
    tags: ["pad", "supersaw", "trance", "synthwave", "ambient", "chord"],
    concept: "7 detuned Saw oscillators spread across stereo through a slow resonant low-pass sweep.",
    tweakableParams: ["detune", "cutoff", "rq", "attack", "release"],
    code: `s.sync;
SynthDef(\\superPad, { |out=0, freq=220, amp=0.2, gate=1, detune=0.012, cutoff=1800, rq=0.5|
  var env = EnvGen.kr(Env.adsr(0.8, 0.4, 0.8, 2.0), gate, doneAction: 2);
  var ratios = Array.series(7, -3, 1) * detune + 1;
  var saws = Saw.ar(freq * ratios);
  var sig = Splay.ar(saws, 0.85);
  sig = RLPF.ar(sig, cutoff * (0.4 + env), rq);
  Out.ar(out, LeakDC.ar(sig) * amp * env);
}).add;
s.sync;

Pdef(\\chords, Pbind(
  \\instrument, \\superPad,
  \\degree, Pseq([[0, 2, 4, 6], [-2, 0, 2, 4], [-3, -1, 1, 3]], inf),
  \\octave, 4,
  \\dur, 4.0,
  \\amp, 0.25
)).play;`
  }
];

function findOfficialGuidesAndTutorials(goal?: string): string[] {
  const session = getGlobalSession();
  const helpSourceDir = getHelpSourceDir(session?.isRunning() ? session.getRuntime().scDir : undefined);
  const subdirs = ["Tutorials", "Guides"];
  const collected: string[] = [];

  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".schelp")) {
          collected.push(relative(helpSourceDir, full).replace(/\\/g, "/").replace(/\.schelp$/, ""));
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  for (const sub of subdirs) {
    walk(join(helpSourceDir, sub));
  }

  if (collected.length === 0) {
    return [
      "Tutorials/Getting-Started/00-Getting-Started-With-SC",
      "Guides/Tour_of_UGens",
      "Guides/Multichannel-Expansion",
      "Guides/Order-of-execution",
      "Tutorials/A-Practical-Guide/PG_01_Introduction"
    ];
  }

  const terms = goal?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  if (terms.length > 0) {
    const matched = collected.filter(p => terms.some(t => p.toLowerCase().includes(t)));
    if (matched.length > 0) {
      return matched.slice(0, 12);
    }
  }

  return collected.slice(0, 15);
}

export async function learnSuperCollider(args: z.infer<typeof LEARN_SUPERCOLLIDER_SCHEMA>) {
  const topic = args.topic ?? "overview";
  const goalLower = args.goal?.trim().toLowerCase() ?? "";
  const officialGuides = findOfficialGuidesAndTutorials(args.goal);

  if (goalLower) {
    const terms = goalLower.split(/\s+/).filter(Boolean);
    const matchingLessons = LESSONS.filter(l => {
      const hay = `${l.title} ${l.summary} ${l.keyConcepts.join(" ")} ${l.classesToInspect.join(" ")}`.toLowerCase();
      return terms.some(t => hay.includes(t));
    });
    const matchingRecipes = SOUND_RECIPES.filter(r => {
      const hay = `${r.name} ${r.tags.join(" ")} ${r.concept}`.toLowerCase();
      return terms.some(t => hay.includes(t));
    });

    return {
      success: true,
      mode: "goal_search",
      goal: args.goal,
      matchingLessons,
      matchingRecipes,
      officialDocsToLookup: officialGuides,
      nextSteps: [
        "Pick a lesson or recipe, call inspect_sc_class on any UGen you want to customize, then create_scd_file(..., autoPlay: true) to hear it live.",
        "Use set_control to tweak parameters live and analyze_audio to inspect levels/spectrum."
      ]
    };
  }

  if (topic === "overview") {
    return {
      success: true,
      mode: "curriculum_overview",
      curriculum: LESSONS.map(l => ({
        topic: l.id,
        title: l.title,
        level: l.level,
        summary: l.summary
      })),
      availableRecipeCount: SOUND_RECIPES.length,
      officialDocsToLookup: officialGuides,
      howToLearn: [
        "Call learn_supercollider with any topic ('fundamentals', 'synthesis', 'patterns', 'effects_routing', 'sampling', 'spatial', 'live_coding', 'sound_recipes') or a freeform 'goal' (e.g., 'FM bell', 'granular', '303 bass').",
        "Run each lesson's runnableExample via create_scd_file(..., autoPlay: true), then experiment using set_control and update_scd_file.",
        "Use inspect_sc_class and lookup_sc_docs before inventing new UGens or parameters."
      ]
    };
  }

  if (topic === "sound_recipes") {
    return {
      success: true,
      mode: "sound_recipes",
      recipes: SOUND_RECIPES,
      officialDocsToLookup: officialGuides
    };
  }

  const lesson = LESSONS.find(l => l.id === topic);
  if (!lesson) {
    throw new Error(`Unknown learning topic '${topic}'.`);
  }

  return {
    success: true,
    mode: "lesson",
    lesson,
    officialDocsToLookup: officialGuides
  };
}

export const LEARNING_TOOLS = [
  {
    name: "learn_supercollider",
    description: "Interactive SuperCollider curriculum, sound-design recipes, runnable .scd starter lessons, and official HelpSource Tutorial/Guide index. Use when teaching a user SuperCollider or helping them find how to create a specific sound or musical style.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...LEARNING_TOPICS],
          description: "Curriculum module ('overview', 'fundamentals', 'synthesis', 'patterns', 'effects_routing', 'sampling', 'spatial', 'live_coding', or 'sound_recipes')",
          default: "overview"
        },
        goal: {
          type: "string",
          description: "Optional freeform sound or music goal (e.g., 'FM bell', 'acid bass', 'granular', 'reverb', 'polyrhythm')"
        }
      },
      required: []
    }
  }
];

export const LEARNING_SCHEMAS = {
  LEARN_SUPERCOLLIDER_SCHEMA
};
